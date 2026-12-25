/**
 * 内容脚本（隔离世界）：DOM 兜底层 + 按需标签查询 + 播放页拦截提示。
 * 依赖：core/rules.js、core/config.js、core/selectors.js（按 manifest 顺序先加载）
 */
(function () {
  'use strict';
  const BF = globalThis.BF;
  if (!BF || !BF.SELECTORS || typeof chrome === 'undefined' || !chrome.runtime) return;
  if (window.top !== window) return;
  // 同一页面可能先由 manifest 注入、之后弹窗又补注入一次（扩展安装/重载前打开的标签页），只启动一次
  if (globalThis.__bfContentLoaded) return;
  globalThis.__bfContentLoaded = true;

  const S = BF.SELECTORS;
  const HIDDEN_CLASS = 'bf-hidden';
  const TAG_API = 'https://api.bilibili.com/x/web-interface/view/detail/tag?bvid=';
  const RISK_CODES = new Set([-352, -412, -403, -799, -509]);
  const TAG_TTL = 7 * 24 * 3600 * 1000;
  const FAIL_COOLDOWN = 60 * 1000;
  const CACHE_MAX = 1500;

  let config = BF.normalizeConfig(null);
  let compiled = BF.compileConfig(config);
  let scanning = false;
  let scanTimer = 0;
  let scanCount = 0;
  let lastHref = location.href;
  const stats = { blocked: 0, total: 0 };

  // ---------------------------------------------------------------------------
  // 标签查询服务：缓存 + 并发 2 + 160ms 间隔 + 风控熔断
  // ---------------------------------------------------------------------------
  const tagService = (function () {
    const cache = new Map(); // bvid -> {ts, tags, topics}；topics = 蓝色「话题/活动」标签名
    const failedUntil = new Map(); // bvid -> timestamp
    const pending = new Map(); // bvid -> [cb]
    const queue = [];
    let active = 0;
    let nextStart = 0;
    let pauseUntil = 0;
    let riskCount = 0;
    let loaded = false;
    let persistTimer = 0;
    const MAX_ACTIVE = 2;
    const GAP_MS = 160;

    const strList = (value) => (Array.isArray(value) ? value.filter((t) => typeof t === 'string') : []);

    /** 兼容旧缓存 [ts, tags] 与新缓存 [ts, tags, topics] */
    function readEntry(value) {
      if (Array.isArray(value)) {
        return { ts: Number(value[0]) || 0, tags: strList(value[1]), topics: strList(value[2]) };
      }
      if (value && typeof value === 'object') {
        return { ts: Number(value.ts) || 0, tags: strList(value.tags), topics: strList(value.topics) };
      }
      return null;
    }

    async function init() {
      if (loaded) return;
      loaded = true;
      try {
        const result = await chrome.storage.local.get(BF.CACHE_KEY);
        const obj = result[BF.CACHE_KEY] || {};
        for (const [bvid, value] of Object.entries(obj)) {
          const entry = readEntry(value);
          if (!entry) continue;
          if (Date.now() - entry.ts < TAG_TTL) cache.set(bvid, entry);
        }
      } catch (err) {
        /* ignore */
      }
    }

    function persist() {
      if (persistTimer) return;
      persistTimer = setTimeout(async () => {
        persistTimer = 0;
        try {
          const entries = [...cache.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, CACHE_MAX);
          const obj = {};
          for (const [bvid, entry] of entries) obj[bvid] = [entry.ts, entry.tags, entry.topics];
          await chrome.storage.local.set({ [BF.CACHE_KEY]: obj });
        } catch (err) {
          /* ignore */
        }
      }, 1200);
    }

    function get(bvid) {
      if (!bvid) return null;
      const entry = cache.get(bvid);
      if (entry && Date.now() - entry.ts < TAG_TTL) return entry;
      return null;
    }

    function request(bvid, cb) {
      if (!bvid) return;
      const cached = get(bvid);
      if (cached) {
        try { cb(cached); } catch (err) { /* ignore */ }
        return;
      }
      if (pending.has(bvid)) {
        pending.get(bvid).push(cb);
        return;
      }
      if ((failedUntil.get(bvid) || 0) > Date.now()) return;
      pending.set(bvid, [cb]);
      queue.push(bvid);
      pump();
    }

    function pump() {
      while (active < MAX_ACTIVE && queue.length) {
        const now = Date.now();
        const wait = Math.max(nextStart, pauseUntil) - now;
        if (wait > 0) {
          setTimeout(pump, wait + 5);
          return;
        }
        const bvid = queue.shift();
        active += 1;
        nextStart = Date.now() + GAP_MS;
        run(bvid).finally(() => {
          active -= 1;
          pump();
        });
      }
    }

    async function run(bvid) {
      let entry = null;
      let ok = false;
      try {
        const res = await fetch(TAG_API + encodeURIComponent(bvid), {
          credentials: 'include',
          headers: { Accept: 'application/json' },
        });
        let json = null;
        try { json = await res.json(); } catch (err) { json = null; }
        if (json && json.code === 0 && Array.isArray(json.data)) {
          const tags = [];
          const topics = [];
          for (const item of json.data) {
            const name = String((item && item.tag_name) || '').trim();
            if (!name) continue;
            tags.push(name);
            // tag_type === 'topic'：播放页标签行最前面带蓝色 # 图标的「话题/活动」标签
            const isTopic = item.tag_type === 'topic' || /topic-detail/i.test(String(item.jump_url || ''));
            if (isTopic && !topics.includes(name)) topics.push(name);
          }
          entry = { ts: Date.now(), tags, topics };
          ok = true;
          riskCount = 0;
        } else {
          const code = json ? json.code : 0;
          if (RISK_CODES.has(code) || res.status === 412) {
            riskCount = Math.min(riskCount + 1, 6);
            const backoff = Math.min(120000, 5000 * Math.pow(2, riskCount - 1));
            pauseUntil = Date.now() + backoff;
            console.warn('[B站屏蔽] 标签接口触发风控（code=' + code + '），暂停查询 ' + Math.round(backoff / 1000) + 's');
          }
        }
      } catch (err) {
        /* 网络错误：静默失败，稍后重试 */
      }
      if (ok && entry) {
        cache.set(bvid, entry);
        failedUntil.delete(bvid);
        persist();
      } else {
        failedUntil.set(bvid, Date.now() + FAIL_COOLDOWN);
      }
      const callbacks = pending.get(bvid) || [];
      pending.delete(bvid);
      for (const cb of callbacks) {
        try { cb(ok ? entry : null); } catch (err) { /* ignore */ }
      }
    }

    return { init, get, request };
  })();

  // ---------------------------------------------------------------------------
  // DOM 工具
  // ---------------------------------------------------------------------------
  function cleanText(node) {
    return String((node && node.textContent) || '').replace(/\s+/g, ' ').trim();
  }

  function parseBvidFromHref(href) {
    if (!href) return '';
    const m = String(href).match(/\/video\/([Bb][Vv][0-9A-Za-z]+)/);
    return m ? 'BV' + m[1].slice(2) : '';
  }

  function parseUidFromHref(href) {
    if (!href) return '';
    const m = String(href).match(/space\.bilibili\.com\/(\d{1,20})/i);
    return m ? m[1] : '';
  }

  function collectRoots() {
    const set = new Set();
    for (const sel of S.cardRootSelectors) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch (err) { continue; }
      nodes.forEach((el) => set.add(el));
    }
    if (!set.size) {
      for (const sel of S.cardFallbackSelectors) {
        let nodes;
        try { nodes = document.querySelectorAll(sel); } catch (err) { continue; }
        nodes.forEach((el) => set.add(el));
      }
    }
    // 去掉加载中的分区引流骨架（还没有角标 / 链接，等真正渲染出来再算卡片），并去掉嵌套：只保留最外层单元
    return [...set].filter((el) => {
      if (el.matches && el.matches('.floor-single-card') && !el.querySelector(S.promoBadgeSelectors.join(','))) return false;
      let p = el.parentElement;
      while (p) {
        if (set.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });
  }

  function collectTopicTags(root) {
    const out = [];
    if (!root || !root.querySelectorAll) return out;
    for (const sel of S.cardTopicTextSelectors || []) {
      let nodes;
      try { nodes = root.querySelectorAll(sel); } catch (err) { continue; }
      nodes.forEach((node) => {
        const t = cleanText(node) || String(node.getAttribute('title') || '').trim();
        if (t && t.length <= 60 && !out.includes(t)) out.push(t);
      });
    }
    return out;
  }

  function mergeUnique(a, b) {
    const out = Array.isArray(a) ? a.slice() : [];
    for (const item of Array.isArray(b) ? b : []) {
      if (item && !out.includes(item)) out.push(item);
    }
    return out;
  }

  /**
   * 分区引流卡片的角标文字：「课堂」「电影」「综艺」「直播」等；普通卡片返回空串。
   *  - .floor-single-card：角标在 .cover-container .badge > .floor-title
   *  - 直播推荐卡：.bili-live-card 自身，或包着它的 .bili-feed-card，统一记作「直播」
   */
  function extractPromoBadge(root) {
    if (!root || !root.matches) return '';
    if (root.matches('.floor-single-card')) {
      for (const sel of S.promoBadgeSelectors || []) {
        let node = null;
        try { node = root.querySelector(sel); } catch (err) { node = null; }
        const text = cleanText(node);
        if (text) return text;
      }
      return '';
    }
    if (root.matches(S.liveCardSelector) || (root.matches('.bili-feed-card') && root.querySelector(S.liveCardSelector))) {
      return '直播';
    }
    return '';
  }

  let infoCache = new WeakMap();

  function extractCardInfo(root) {
    const cached = infoCache.get(root);
    if (cached && cached.bvid && cached.upName) return cached;

    let bvid = '';
    const link = root.matches && root.matches(S.bvidLink) ? root : root.querySelector(S.bvidLink);
    if (link) bvid = parseBvidFromHref(link.getAttribute('href'));
    if (!bvid) {
      const anyLink = root.querySelector('a[href*="/video/BV"], a[href*="/video/bv"]');
      if (anyLink) bvid = parseBvidFromHref(anyLink.getAttribute('href'));
    }

    let uid = '';
    let upName = '';
    const upLink = root.querySelector(S.upLink);
    if (upLink) uid = parseUidFromHref(upLink.getAttribute('href'));

    for (const sel of S.upNameSelectors) {
      let node = null;
      try { node = root.querySelector(sel); } catch (err) { node = null; }
      if (!node) continue;
      let text = cleanText(node) || String(node.getAttribute('title') || '').trim();
      // --owner 里是「UP名 · 昨天 20:28」，只取 UP 名
      if (text && sel === '.bili-video-card__info--owner') text = text.split('·')[0].trim();
      if (text) { upName = text; break; }
    }
    if (!upName && upLink) upName = cleanText(upLink);

    let title = '';
    for (const sel of S.titleSelectors) {
      let node = null;
      try { node = root.querySelector(sel); } catch (err) { node = null; }
      if (!node) continue;
      title = String(node.getAttribute('title') || cleanText(node) || '').trim();
      if (title) break;
    }

    const info = {
      bvid,
      uid,
      upName,
      title,
      topicTags: collectTopicTags(root),
      text: (root.textContent || '').slice(0, 4000),
    };
    if (bvid && upName) infoCache.set(root, info);
    return info;
  }

  function extractWatchInfo() {
    const m = location.pathname.match(/\/video\/([Bb][Vv][0-9A-Za-z]+)/);
    const bvid = m ? 'BV' + m[1].slice(2) : '';
    let uid = '';
    let upName = '';
    const upLink = document.querySelector(S.watchUpLinks);
    if (upLink) {
      uid = parseUidFromHref(upLink.getAttribute('href'));
      const nameNode = document.querySelector(S.watchUpName) || upLink;
      upName = cleanText(nameNode);
    }
    const tags = [];
    document.querySelectorAll(S.watchTagLinks).forEach((a) => {
      const t = cleanText(a);
      if (t && t.length <= 60 && !tags.includes(t)) tags.push(t);
    });
    const topicTags = [];
    document.querySelectorAll(S.watchTopicLinks).forEach((a) => {
      // 优先取 .tag-txt / title，避免把图标旁的空格、箭头算进来
      const inner = a.querySelector('.tag-txt');
      const t = (inner ? cleanText(inner) : '') || String(a.getAttribute('title') || '').trim() || cleanText(a);
      if (t && t.length <= 60 && !topicTags.includes(t)) topicTags.push(t);
    });
    return { bvid, uid, upName, tags, topicTags };
  }

  // ---------------------------------------------------------------------------
  // 隐藏 / 恢复
  // ---------------------------------------------------------------------------
  const infoByRoot = new WeakMap();

  function applyDecision(root, decision) {
    const owned = root.dataset && root.dataset.bfOwned === '1';
    if (decision) {
      // 只在真的变化时才写 DOM：同一个节点被反复扫描时不产生多余写入
      if (!root.classList.contains(HIDDEN_CLASS)) root.classList.add(HIDDEN_CLASS);
      if (root.dataset.bfOwned !== '1') root.dataset.bfOwned = '1';
      const by = String(decision.by || '');
      const reason = String(decision.label || '');
      if (root.dataset.bfBy !== by) root.dataset.bfBy = by;
      if (root.dataset.bfReason !== reason) root.dataset.bfReason = reason;
    } else if (owned) {
      root.classList.remove(HIDDEN_CLASS);
      delete root.dataset.bfOwned;
      delete root.dataset.bfBy;
      delete root.dataset.bfReason;
    }
  }

  const visibleRoots = new WeakSet();
  const observedRoots = new WeakSet();
  let io = null;
  let mo = null;

  function ensureObserved(root) {
    if (!io || observedRoots.has(root)) return;
    observedRoots.add(root);
    try { io.observe(root); } catch (err) { /* ignore */ }
  }

  function evaluateRoot(root, isVisible) {
    // 分区引流卡片（课堂 / 电影 / 综艺 / 直播……）：只看角标，不查标签接口
    const promoBadge = extractPromoBadge(root);
    if (promoBadge) {
      const promoDecision = BF.evaluateCard(compiled, { promoBadge });
      applyDecision(root, promoDecision);
      return Boolean(promoDecision);
    }

    const info = extractCardInfo(root);
    let decision = BF.evaluateCard(compiled, info);
    if (!decision && info.bvid) {
      const cached = tagService.get(info.bvid);
      if (cached) {
        decision = BF.evaluateCard(compiled, {
          uid: info.uid,
          upName: info.upName,
          tags: cached.tags,
          topicTags: mergeUnique(info.topicTags, cached.topics),
          text: info.text,
        });
      } else if (compiled.needsTags && isVisible) {
        tagService.request(info.bvid, () => scheduleScan(30));
      }
    }
    applyDecision(root, decision);
    return Boolean(decision);
  }

  let statsTimer = 0;
  function reportStats() {
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = 0;
      try {
        const p = chrome.runtime.sendMessage({ type: 'bf:pageStats', blocked: stats.blocked, total: stats.total });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) { /* ignore */ }
    }, 80);
  }

  const MIN_SCAN_GAP = 200; // 两次扫描的最小间隔：页面自己频繁变动时也不会一直重扫
  let lastScanAt = 0;

  function scan() {
    if (scanning) return;
    if (!document.body) return;
    scanning = true;
    scanCount += 1;
    lastScanAt = Date.now();
    try {
      const roots = collectRoots();
      let blocked = 0;
      for (const root of roots) {
        ensureObserved(root);
        const visible = visibleRoots.has(root);
        if (evaluateRoot(root, visible)) blocked += 1;
      }
      stats.total = roots.length;
      stats.blocked = blocked;
      reportStats();
      checkWatchPage();
    } finally {
      scanning = false;
    }
  }

  function scheduleScan(delay) {
    if (scanTimer) return;
    const base = typeof delay === 'number' ? delay : 140;
    const wait = Math.max(base, lastScanAt + MIN_SCAN_GAP - Date.now(), 0);
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scan();
    }, wait);
  }

  // ---------------------------------------------------------------------------
  // 播放页拦截提示
  // ---------------------------------------------------------------------------
  const NOTICE_ID = 'bf-watch-notice';

  /** 这条 mutation 是否只是本插件自己在新增 / 更新 / 移除提示条（不应触发重扫） */
  function isOwnMutation(record) {
    const target = record.target;
    if (target && target.nodeType === 1) {
      if (target.id === NOTICE_ID || (target.closest && target.closest('#' + NOTICE_ID))) return true;
    }
    const nodes = [];
    if (record.addedNodes) record.addedNodes.forEach((n) => nodes.push(n));
    if (record.removedNodes) record.removedNodes.forEach((n) => nodes.push(n));
    if (!nodes.length) return false;
    return nodes.every((n) => n.nodeType === 1 && n.id === NOTICE_ID);
  }

  function removeWatchNotice() {
    const el = document.getElementById(NOTICE_ID);
    if (el) el.remove();
  }

  function reasonText(decision) {
    if (decision.by === 'up') return 'UP 主「' + decision.label + '」';
    if (decision.by === 'tag') return '标签「' + decision.label + '」';
    if (decision.by === 'incentive') return decision.label === '创作激励' ? '创作激励类视频' : '创作激励标签「' + decision.label + '」';
    if (decision.by === 'topic') return '投稿活动话题「' + decision.label + '」';
    if (decision.by === 'promo') return '分区引流「' + decision.label + '」';
    return decision.label;
  }

  function showWatchNotice(bvid, decision) {
    if (!document.body) return;
    let el = document.getElementById(NOTICE_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = NOTICE_ID;
      el.setAttribute('role', 'status');
      const inner = document.createElement('div');
      inner.className = 'bf-wn-inner';
      const badge = document.createElement('span');
      badge.className = 'bf-wn-badge';
      badge.textContent = '已屏蔽';
      const textBox = document.createElement('div');
      textBox.className = 'bf-wn-text';
      const title = document.createElement('div');
      title.className = 'bf-wn-title';
      title.textContent = '该视频已被本插件屏蔽';
      const reason = document.createElement('div');
      reason.className = 'bf-wn-reason';
      const hint = document.createElement('div');
      hint.className = 'bf-wn-hint';
      hint.textContent = '修改规则：点击浏览器右上角的插件图标';
      textBox.appendChild(title);
      textBox.appendChild(reason);
      textBox.appendChild(hint);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bf-wn-btn';
      btn.textContent = '仍然观看';
      btn.addEventListener('click', () => {
        try { sessionStorage.setItem('bf_dismiss_' + bvid, '1'); } catch (err) { /* ignore */ }
        removeWatchNotice();
      });
      inner.appendChild(badge);
      inner.appendChild(textBox);
      inner.appendChild(btn);
      el.appendChild(inner);
      document.body.appendChild(el);
    }
    // 文字没变就不写：重复写 textContent 会替换文本节点，触发观察者 → 重扫 → 再写，变成死循环（页面一直闪）
    const reasonEl = el.querySelector('.bf-wn-reason');
    const reasonStr = '命中：' + reasonText(decision);
    if (reasonEl && reasonEl.textContent !== reasonStr) reasonEl.textContent = reasonStr;
  }

  let watchCheckKey = '';
  function checkWatchPage() {
    const m = location.pathname.match(/\/video\/([Bb][Vv][0-9A-Za-z]+)/);
    if (!m) {
      removeWatchNotice();
      watchCheckKey = '';
      return;
    }
    if (!document.body) return;
    const bvid = 'BV' + m[1].slice(2);
    const info = extractWatchInfo();

    let tags = info.tags.slice();
    let topicTags = info.topicTags.slice();
    const cached = tagService.get(bvid);
    if (cached) {
      tags = mergeUnique(tags, cached.tags);
      topicTags = mergeUnique(topicTags, cached.topics);
    } else if (compiled.needsTags) {
      tagService.request(bvid, () => scheduleScan(30));
    }

    const decision = BF.evaluateCard(compiled, { uid: info.uid, upName: info.upName, tags, topicTags, text: '' });
    let dismissed = false;
    try { dismissed = sessionStorage.getItem('bf_dismiss_' + bvid) === '1'; } catch (err) { /* ignore */ }

    if (!decision || dismissed) {
      removeWatchNotice();
      return;
    }
    showWatchNotice(bvid, decision);
  }

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------
  function onUrlChange() {
    lastHref = location.href;
    infoCache = new WeakMap(); // SPA 切换后清空卡片信息缓存
    scheduleScan(60);
  }

  function onStorageChanged(changes, area) {
    if (area !== 'local' || !changes[BF.CONFIG_KEY]) return;
    config = BF.normalizeConfig(changes[BF.CONFIG_KEY].newValue);
    compiled = BF.compileConfig(config);
    scheduleScan(30);
  }

  function boot() {
    tagService.init().then(() => scheduleScan(0));
    BF.loadConfig().then((cfg) => {
      config = cfg;
      compiled = BF.compileConfig(cfg);
      scheduleScan(0);
    });

    try {
      io = new IntersectionObserver((entries) => {
        let changed = false;
        for (const entry of entries) {
          if (entry.isIntersecting) {
            visibleRoots.add(entry.target);
            changed = true;
          }
        }
        if (changed) scheduleScan(40);
      }, { rootMargin: '400px 0px' });
    } catch (err) {
      io = null;
    }

    const attachObserver = () => {
      const target = document.documentElement || document;
      try {
        mo = new MutationObserver((records) => {
          for (const r of records) {
            // 只有「页面自己」的变动才重扫；提示条自身的增删改不算，避免自己触发自己
            if (!isOwnMutation(r)) {
              scheduleScan(140);
              return;
            }
          }
        });
        mo.observe(target, { childList: true, subtree: true });
      } catch (err) { mo = null; }
    };
    if (document.documentElement) attachObserver();
    else document.addEventListener('readystatechange', attachObserver, { once: true });

    // 滚动（下拉/翻页加载更多）时补扫一次，兜底虚拟列表等没有 DOM 变动的场景
    window.addEventListener('scroll', () => scheduleScan(300), { passive: true, capture: true });

    setInterval(() => {
      if (location.href !== lastHref) onUrlChange();
    }, 600);
    window.addEventListener('popstate', onUrlChange);

    try { chrome.storage.onChanged.addListener(onStorageChanged); } catch (err) { /* ignore */ }
    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (msg && msg.type === 'bf:getStats') {
          sendResponse({ blocked: stats.blocked, total: stats.total, href: location.href });
        }
      });
    } catch (err) { /* ignore */ }

    scheduleScan(0);
  }

  // 隔离世界内的只读诊断入口（页面脚本访问不到），供自动化测试与排障使用
  try {
    globalThis.__bfDebug = () => ({
      config,
      stats: { blocked: stats.blocked, total: stats.total },
      compiled: {
        tagRules: compiled.tagRules.length,
        upRules: compiled.upRules.map((r) => r.raw),
        upUids: [...compiled.upUids],
        upNames: [...compiled.upNames],
        blockIncentive: compiled.blockIncentive,
        blockAllTopics: compiled.blockAllTopics,
        blockPromo: compiled.blockPromo,
        needsTags: compiled.needsTags,
      },
      hasBody: !!document.body,
      scanning,
      scans: scanCount,
    });
  } catch (err) {
    /* ignore */
  }

  boot();
})();