/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker) —— 内容脚本（本地优化构建）
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
/**
 * 内容脚本（隔离世界）：启动即注入广告外观规则 + DOM 兜底层 + 按需标签查询 + 播放页拦截提示 + 开关可见反馈。
 * 依赖：core/rules.js、core/adfilters.js、core/adblock-rules.js、core/config.js、core/selectors.js（按 manifest 顺序先加载）
 */
(function () {
  'use strict';
  const BF = globalThis.BF;
  if (!BF || !BF.SELECTORS || typeof chrome === 'undefined' || !chrome.runtime) return;
  if (window.top !== window) return;
  // 同一页面可能先由 manifest 注入、之后弹窗又补注入一次（扩展安装/重载前打开的标签页），只启动一次
  if (globalThis.__bfaContentLoaded) return;
  globalThis.__bfaContentLoaded = true;

  // 扩展被重新加载 / 停用再启用后，老页面里的旧内容脚本会变成「孤儿」：
  // chrome.runtime 对象还在，但 chrome.runtime.id 变成 undefined，storage 事件也不会再送来；
  // 可它的定时器 / 观察者还活着，仍按过期配置改 DOM —— 会把新注入实例隐藏的广告又还原掉。
  // 所以每个入口先确认「我还在不在」：不在了就立刻停手，不再碰页面。
  let retired = false;
  function isContextAlive() {
    try { return !!(chrome.runtime && chrome.runtime.id); } catch (err) { return false; }
  }

  const S = BF.SELECTORS;
  const HIDDEN_CLASS = 'bfa-hidden';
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
  let lastScanAt = 0;
  let lastHref = location.href;
  let configEpoch = 1;
  let currentRulesSig = '';
  let lastSentStatsKey = '';
  let domDirty = false; // 页面当前是否存在本插件做过的隐藏 / 注入（关闭状态下已还原则无需反复查询 DOM）
  let needsFullRestore = false; // 配置切换或补注入接管后需要做一次完整兜底还原
  let hasScannedOnce = false;
  const stats = { blocked: 0, total: 0, ads: 0 };
  const PERF = { qsaCalls: 0, scanMsTotal: 0, lastScanMs: 0, scanMsMax: 0, lastCssCountMs: 0 };

  function qsaAll(sel, root) {
    PERF.qsaCalls += 1;
    try { return Array.from((root || document).querySelectorAll(sel)); } catch (err) { return []; }
  }

  function rulesSignature(cfg) {
    return JSON.stringify([
      cfg.enabled !== false,
      cfg.tags, cfg.ups,
      !!cfg.blockIncentive, !!cfg.blockAllTopics, !!cfg.blockPromo,
      !!cfg.adblock, !!cfg.adsFeed, !!cfg.adsWatch, !!cfg.adsFloat,
      String(cfg.customAdRules || ''),
    ]);
  }

  function hasVideoRules() {
    return compiled.tagRules.length > 0 || compiled.upRules.length > 0 || compiled.blockIncentive || compiled.blockAllTopics || compiled.blockPromo;
  }

  function hasAdWork() {
    if (!compiled.adblock) return false;
    return !!(compiled.adsFeed || compiled.adsWatch || compiled.adsFloat || String(config.customAdRules || '').trim());
  }

  function hasAnyWork() {
    return config.enabled !== false && (hasVideoRules() || hasAdWork());
  }

  // ---------------------------------------------------------------------------
  // 标签查询服务：懒加载缓存（无标签规则时不读标签缓存）+ 防并发重复 + 单定时器队列 + 160ms 间隔防风控 + 熔断
  // ---------------------------------------------------------------------------
  const tagService = (function () {
    const cache = new Map(); // bvid -> {ts, tags, topics}
    const failedUntil = new Map();
    const pending = new Map(); // bvid -> [cb]
    const queue = [];
    let active = 0;
    let nextStart = 0;
    let pauseUntil = 0;
    let riskCount = 0;
    let loaded = false;
    let initPromise = null;
    let persistTimer = 0;
    let pumpTimer = 0;
    let stopped = false;
    let cacheDirty = false;
    let cacheVersion = 0;
    const MAX_ACTIVE = 2;
    const GAP_MS = 160; // 保持对 B 站接口友好的请求间隔，不为了速度牺牲账号安全

    const strList = (value) => (Array.isArray(value) ? value.filter((t) => typeof t === 'string') : []);

    function readEntry(value) {
      if (Array.isArray(value)) {
        return { ts: Number(value[0]) || 0, tags: strList(value[1]), topics: strList(value[2]) };
      }
      if (value && typeof value === 'object') {
        return { ts: Number(value.ts) || 0, tags: strList(value.tags), topics: strList(value.topics) };
      }
      return null;
    }

    /** 首次真正需要标签时才读缓存，且全页面只读一次；request 会等它完成再查缓存，避免热缓存未读完就发接口 */
    function init() {
      if (loaded) return Promise.resolve();
      if (initPromise) return initPromise;
      initPromise = (async () => {
        try {
          const result = await chrome.storage.local.get(BF.CACHE_KEY);
          if (stopped) return;
          const obj = result[BF.CACHE_KEY] || {};
          const now = Date.now();
          for (const [bvid, value] of Object.entries(obj)) {
            const entry = readEntry(value);
            if (!entry || now - entry.ts >= TAG_TTL) continue;
            cache.set(bvid, entry);
          }
          cacheVersion += 1;
        } catch (err) {
          /* ignore */
        } finally {
          loaded = true;
        }
      })();
      return initPromise;
    }

    /** 把缓存立即写入本地存储（页面隐藏/跳转/关闭前也会调用，避免最后一批刚查到的标签丢失） */
    function flushPersist() {
      if (!cacheDirty) return;
      cacheDirty = false;
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
        const entries = [...cache.entries()].sort((a, b) => b[1].ts - a[1].ts).slice(0, CACHE_MAX);
        const obj = {};
        for (const [bvid, entry] of entries) obj[bvid] = [entry.ts, entry.tags, entry.topics];
        const p = chrome.storage.local.set({ [BF.CACHE_KEY]: obj });
        if (p && typeof p.catch === 'function') p.catch(() => { cacheDirty = true; });
      } catch (err) { /* ignore */ }
    }

    function persist() {
      cacheDirty = true;
      if (persistTimer || stopped) return;
      persistTimer = setTimeout(() => {
        persistTimer = 0;
        if (stopped) return;
        flushPersist();
      }, 600);
    }

    function onVisibilityOrHide() {
      if (stopped) return;
      if (document.visibilityState === 'hidden' || !document.visibilityState) {
        if (persistTimer) { clearTimeout(persistTimer); persistTimer = 0; }
        flushPersist();
      }
    }

    function onPageHide() {
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = 0; }
      flushPersist();
    }

    try {
      document.addEventListener('visibilitychange', onVisibilityOrHide);
      window.addEventListener('pagehide', onPageHide, { capture: true });
    } catch (err) { /* ignore */ }

    function get(bvid) {
      if (!bvid || !loaded) return null;
      const entry = cache.get(bvid);
      if (entry && Date.now() - entry.ts < TAG_TTL) return entry;
      return null;
    }

    function request(bvid, cb) {
      if (!bvid || stopped || retired) return;
      // 缓存尚未读入内存时先等 init 完成再查缓存，杜绝启动瞬间对缓存内视频重复发 API 请求
      if (!loaded) {
        init().then(() => { if (!stopped && !retired) request(bvid, cb); });
        return;
      }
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

    function schedulePump(delay) {
      if (stopped || pumpTimer) return; // 全局最多一个 pump 定时器，杜绝多个定时器链互相堆积
      pumpTimer = setTimeout(() => {
        pumpTimer = 0;
        pump();
      }, Math.max(0, delay));
    }

    function pump() {
      if (stopped) return;
      while (active < MAX_ACTIVE && queue.length) {
        const now = Date.now();
        const readyAt = Math.max(nextStart, pauseUntil);
        if (readyAt > now) {
          schedulePump(readyAt - now + 4);
          return;
        }
        const bvid = queue.shift();
        const callbacks = pending.get(bvid);
        if (!callbacks || !callbacks.length) continue; // 已无等待者的过期队列项直接丢弃
        if (get(bvid)) {
          pending.delete(bvid);
          for (const cb of callbacks) { try { cb(cache.get(bvid)); } catch (err) { /* ignore */ } }
          continue;
        }
        active += 1;
        nextStart = now + GAP_MS;
        run(bvid).finally(() => {
          active -= 1;
          pump();
        });
      }
      if (queue.length && active < MAX_ACTIVE) {
        schedulePump(Math.max(20, Math.max(nextStart, pauseUntil) - Date.now() + 4));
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
        cacheVersion += 1;
        failedUntil.delete(bvid);
        persist();
      } else {
        failedUntil.set(bvid, Date.now() + FAIL_COOLDOWN);
      }
      const callbacks = pending.get(bvid) || [];
      pending.delete(bvid);
      if (!stopped) {
        for (const cb of callbacks) {
          try { cb(ok ? entry : null); } catch (err) { /* ignore */ }
        }
      }
    }

    function stop() {
      try {
        document.removeEventListener('visibilitychange', onVisibilityOrHide);
        window.removeEventListener('pagehide', onPageHide, { capture: true });
      } catch (err) { /* ignore */ }
      if (persistTimer) { clearTimeout(persistTimer); persistTimer = 0; }
      flushPersist();
      stopped = true;
      if (pumpTimer) { clearTimeout(pumpTimer); pumpTimer = 0; }
      queue.length = 0;
      pending.clear();
    }

    return { init, get, request, stop, getVersion: () => cacheVersion };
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
      for (const el of qsaAll(sel)) set.add(el);
    }
    if (!set.size) {
      for (const sel of S.cardFallbackSelectors) {
        for (const el of qsaAll(sel)) set.add(el);
      }
    }
    const promoBadgeSel = S.promoBadgeSelectors.join(',');
    return [...set].filter((el) => {
      if (el.matches && el.matches('.floor-single-card') && !el.querySelector(promoBadgeSel)) return false;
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
      for (const node of qsaAll(sel, root)) {
        const t = cleanText(node) || String(node.getAttribute('title') || '').trim();
        if (t && t.length <= 60 && !out.includes(t)) out.push(t);
      }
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

  function extractPromoBadge(root) {
    if (!root || !root.matches) return '';
    if (root.matches('.floor-single-card')) {
      for (const sel of S.promoBadgeSelectors || []) {
        const node = root.querySelector(sel);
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

  /** 卡片信息缓存必须校验当前视频链接：瀑布流 / 虚拟列表复用卡片节点时，避免拿旧 BV 号误判新视频 */
  function extractCardInfo(root) {
    const cached = infoCache.get(root);
    if (cached && cached.bvid && cached.upName) {
      const linkNow = root.querySelector(S.bvidLink);
      if (linkNow && parseBvidFromHref(linkNow.getAttribute('href')) === cached.bvid) return cached;
    }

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
      const node = root.querySelector(sel);
      if (!node) continue;
      let text = cleanText(node) || String(node.getAttribute('title') || '').trim();
      if (text && sel === '.bili-video-card__info--owner') text = text.split('·')[0].trim();
      if (text) { upName = text; break; }
    }
    if (!upName && upLink) upName = cleanText(upLink);

    let title = '';
    if (compiled.tagRules.length || compiled.blockIncentive) {
      for (const sel of S.titleSelectors) {
        const node = root.querySelector(sel);
        if (!node) continue;
        title = String(node.getAttribute('title') || cleanText(node) || '').trim();
        if (title) break;
      }
    }

    const info = {
      bvid,
      uid,
      upName,
      title,
      topicTags: compiled.blockAllTopics || compiled.tagRules.length ? collectTopicTags(root) : [],
      // 卡片全文只有「创作激励」兜底判断会用到；未开启激励规则时不读整块 textContent，减少字符串分配
      text: compiled.blockIncentive ? String(root.textContent || '').slice(0, 4000) : '',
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
    for (const a of qsaAll(S.watchTagLinks)) {
      const t = cleanText(a);
      if (t && t.length <= 60 && !tags.includes(t)) tags.push(t);
    }
    const topicTags = [];
    for (const a of qsaAll(S.watchTopicLinks)) {
      const inner = a.querySelector('.tag-txt');
      const t = (inner ? cleanText(inner) : '') || String(a.getAttribute('title') || '').trim() || cleanText(a);
      if (t && t.length <= 60 && !topicTags.includes(t)) topicTags.push(t);
    }
    return { bvid, uid, upName, tags, topicTags };
  }

  // ---------------------------------------------------------------------------
  // 隐藏 / 恢复（标签视频规则与广告 DOM 规则各自独立记账，互不拆台）
  // ---------------------------------------------------------------------------
  const videoOwned = new Set();

  function applyDecision(root, decision) {
    const owned = root.dataset && root.dataset.bfaOwned === '1';
    if (decision) {
      if (!root.classList.contains(HIDDEN_CLASS)) root.classList.add(HIDDEN_CLASS);
      if (!owned) {
        root.dataset.bfaOwned = '1';
        videoOwned.add(root);
        domDirty = true;
      } else if (!videoOwned.has(root)) {
        videoOwned.add(root);
      }
      const by = String(decision.by || '');
      const reason = String(decision.label || '');
      if (root.dataset.bfaBy !== by) root.dataset.bfaBy = by;
      if (root.dataset.bfaReason !== reason) root.dataset.bfaReason = reason;
    } else {
      if (owned || root.dataset.bfaOwned === '1') {
        delete root.dataset.bfaOwned;
        delete root.dataset.bfaBy;
        delete root.dataset.bfaReason;
      }
      videoOwned.delete(root);
      if (root.dataset.bfaAdOwned !== '1' && root.classList.contains(HIDDEN_CLASS)) root.classList.remove(HIDDEN_CLASS);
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

  // ---------------------------------------------------------------------------
  // 广告拦截：DOM 逻辑 + 外观过滤规则（CSS 即时注入）
  // ---------------------------------------------------------------------------
  const adOwned = new Set();
  let adoptedLegacyAds = false;

  function queryAll(sel) {
    return qsaAll(sel, document);
  }

  function isAdCatEnabled(cat) {
    if (config.enabled === false || !compiled.adblock) return false;
    if (cat === 'feed') return !!compiled.adsFeed;
    if (cat === 'watch') return !!compiled.adsWatch;
    if (cat === 'float') return !!compiled.adsFloat;
    return false;
  }

  function hideAd(el, cat) {
    if (!el || el.nodeType !== 1 || !el.classList) return;
    if (!el.classList.contains(HIDDEN_CLASS)) el.classList.add(HIDDEN_CLASS);
    if (el.dataset.bfaAdOwned !== '1') el.dataset.bfaAdOwned = '1';
    if (el.dataset.bfaAdCat !== cat) el.dataset.bfaAdCat = cat;
    adOwned.add(el);
    domDirty = true;
  }

  function restoreAd(el) {
    adOwned.delete(el);
    if (!el || el.nodeType !== 1 || !el.classList) return;
    if (el.dataset.bfaAdOwned === '1') {
      delete el.dataset.bfaAdOwned;
      delete el.dataset.bfaAdCat;
    }
    // 若同时被 UP / 标签 / 分区引流规则隐藏（bfaOwned=1），保留隐藏状态
    if (el.dataset.bfaOwned !== '1' && el.classList.contains(HIDDEN_CLASS)) el.classList.remove(HIDDEN_CLASS);
  }

  function resolveFeedUnit(mark) {
    if (!mark || !mark.closest) return mark;
    const list = mark.closest('.video-list');
    if (list) {
      let node = mark;
      while (node.parentElement && node.parentElement !== list) node = node.parentElement;
      if (node.parentElement === list) return node;
    }
    const unit = mark.closest('.bili-feed-card, .feed-card');
    if (unit) return unit;
    return mark.closest('.bili-video-card, .video-list-item, .floor-single-card, .bili-live-card') || mark;
  }

  function resolveWatchTarget(el) {
    if (el.matches && el.matches('.activity-m-v1')) {
      const item = el.closest('.video-resource-list__item');
      if (item) return item;
    }
    return el;
  }

  function isFloatTarget(el) {
    if (el.matches && el.matches('.fixed-card')) {
      return !!el.querySelector('.palette-button-adcard, .adcard, .pop-ad');
    }
    return true;
  }

  function joinSels(list) {
    return Array.isArray(list) && list.length ? list.join(',') : '';
  }

  /** 只处理最外层：先按文档顺序排序，再用「已接受祖先集合」向上检查，替代 O(N²) 两两 contains */
  function outerOnlyInDocOrder(elements) {
    const list = elements.slice().sort((a, b) => {
      if (a === b) return 0;
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      return 0;
    });
    const accepted = [];
    const acceptedSet = new Set();
    for (const el of list) {
      let p = el.parentElement;
      let nested = false;
      while (p) {
        if (acceptedSet.has(p)) { nested = true; break; }
        p = p.parentElement;
      }
      if (!nested) { accepted.push(el); acceptedSet.add(el); }
    }
    return accepted;
  }

  let adDomSelsCache = null;
  function getAdDomSelectors() {
    const AD = BF.AD_SELECTORS || {};
    if (!adDomSelsCache) {
      adDomSelsCache = {
        feedMarks: joinSels(AD.feedMarks),
        feedCmMarks: joinSels(AD.feedCmMarks),
        feedContainers: joinSels(AD.feedContainers),
        watch: joinSels(AD.watch),
        float: joinSels(AD.float),
        adCardScope: '.video-list, .bili-feed-card, .feed-card, .bili-video-card, .video-list-item, .floor-single-card, .bili-live-card',
        organicHint: AD.feedOrganicHint || '.bili-video-card__info--owner',
      };
    }
    return adDomSelsCache;
  }

  function collectAdTargets() {
    if (config.enabled === false || !compiled.adblock) return [];
    const S_AD = getAdDomSelectors();
    const targets = new Map(); // el -> 类别（先到先得：feed > watch > float，与基线完全一致）
    const add = (el, cat) => { if (el && el.nodeType === 1 && !targets.has(el)) targets.set(el, cat); };

    if (compiled.adsFeed) {
      if (S_AD.feedMarks) {
        for (const mark of queryAll(S_AD.feedMarks)) add(resolveFeedUnit(mark), 'feed');
      }
      if (S_AD.feedCmMarks) {
        for (const mark of queryAll(S_AD.feedCmMarks)) {
          // 只认卡片内的 cm 链接，排除推荐流里的 0x0 追踪锚点
          if (!mark.closest(S_AD.adCardScope)) continue;
          const unit = resolveFeedUnit(mark);
          // 带 UP 主信息的是普通视频卡（只是被 cm 追踪链接包装），不算广告
          if (unit && unit.querySelector && S_AD.organicHint && unit.querySelector(S_AD.organicHint)) continue;
          add(unit, 'feed');
        }
      }
      if (S_AD.feedContainers) {
        for (const box of queryAll(S_AD.feedContainers)) add(box, 'feed');
      }
    }
    if (compiled.adsWatch && S_AD.watch) {
      for (const el of queryAll(S_AD.watch)) add(resolveWatchTarget(el), 'watch');
    }
    if (compiled.adsFloat && S_AD.float) {
      for (const el of queryAll(S_AD.float)) {
        if (isFloatTarget(el)) add(el, 'float');
      }
    }

    // 只保留最外层：沿祖先 parentElement 链查候选 Map（O(深度)，与两两 contains 判定完全等价）
    const out = [];
    for (const [el, cat] of targets) {
      let nested = false;
      for (let p = el.parentElement; p; p = p.parentElement) {
        if (targets.has(p)) { nested = true; break; }
      }
      if (!nested) out.push({ el, cat });
    }
    return out;
  }

  // ---- Adblock 风格外观过滤规则（core/adfilters.js + core/adblock-rules.js） ----
  const AD_STYLE_ID = 'bfa-adblock-style';
  const PICKER_ID = 'bfa-picker';
  const TOAST_ID = 'bfa-picker-toast';
  let adCssSelectors = [];
  let adCssCombined = '';
  let customRuleStats = { total: 0, active: 0, errors: [] };
  let lastCssAds = 0;
  let lastCssCountAt = 0;

  const builtinRules = (function () {
    const out = { feed: [], watch: [], float: [] };
    const R = BF.ADBLOCK_RULES || {};
    if (typeof BF.compileAdRules !== 'function') return out;
    for (const cat of Object.keys(out)) out[cat] = BF.compileAdRules(R[cat] || []).rules;
    return out;
  })();
  const builtinHostSelCache = new Map(); // cat|host -> string[]
  let customCompileCache = { raw: null, compiled: null };
  const syntaxOkCache = new Map();
  let syntaxFrag = null;

  function isSelectorSyntaxValid(sel) {
    if (syntaxOkCache.has(sel)) return syntaxOkCache.get(sel);
    let ok = false;
    try {
      if (!syntaxFrag && document.createDocumentFragment) syntaxFrag = document.createDocumentFragment();
      if (syntaxFrag) syntaxFrag.querySelector(sel);
      ok = !!syntaxFrag;
    } catch (err) {
      ok = false;
    }
    if (syntaxOkCache.size > 600) syntaxOkCache.clear();
    syntaxOkCache.set(sel, ok);
    return ok;
  }

  function currentHost() {
    return String(location.hostname || '').toLowerCase();
  }

  function computeAdSelectors() {
    const out = [];
    const seen = new Set();
    const syntaxErrors = [];
    const push = (sel) => {
      if (!sel || seen.has(sel)) return;
      if (!isSelectorSyntaxValid(sel)) { syntaxErrors.push(sel); return; }
      seen.add(sel);
      out.push(sel);
    };
    if (config.enabled === false || !compiled.adblock || typeof BF.selectorsForHost !== 'function') {
      customRuleStats = { total: 0, active: 0, errors: [] };
      return out;
    }
    const host = currentHost();
    const cats = [['feed', compiled.adsFeed], ['watch', compiled.adsWatch], ['float', compiled.adsFloat]];
    for (const [cat, enabled] of cats) {
      if (!enabled) continue;
      const key = cat + '|' + host;
      let sels = builtinHostSelCache.get(key);
      if (!sels) {
        sels = BF.selectorsForHost(builtinRules[cat], host).filter(isSelectorSyntaxValid);
        builtinHostSelCache.set(key, sels);
      }
      for (const sel of sels) push(sel);
    }
    // 播放页中「自身即完整广告容器」的纯 DOM 补充规则（不在内置 50 条 CSS 表里的独立广告位，加入 CSS 防解析期闪烁）
    if (compiled.adsWatch) push('#slide_ad');
    const rawCustom = String(config.customAdRules || '');
    if (customCompileCache.raw !== rawCustom) {
      customCompileCache = { raw: rawCustom, compiled: BF.compileAdRules(BF.splitRuleText(rawCustom)) };
    }
    const custom = customCompileCache.compiled;
    const activeCustom = BF.selectorsForHost(custom.rules, host);
    for (const sel of activeCustom) push(sel);
    customRuleStats = {
      total: custom.rules.length,
      active: activeCustom.length - syntaxErrors.length,
      errors: custom.errors.map((e) => ({ line: e.line, error: e.error })).concat(syntaxErrors.map((s) => ({ line: -1, error: '选择器语法无效：' + s }))),
    };
    return out;
  }

  /** 同步更新注入的 <style>：在 document_start 阶段直接挂到 documentElement 上，无需等待 <head> / <body> */
  function applyAdCss() {
    const next = computeAdSelectors();
    const same = next.length === adCssSelectors.length && next.every((s, i) => s === adCssSelectors[i]);
    const styleEl = document.getElementById(AD_STYLE_ID);
    if (!next.length) {
      if (styleEl) { styleEl.remove(); domDirty = true; }
      if (!same) {
        adCssSelectors = next;
        adCssCombined = '';
      }
      return;
    }
    adCssCombined = same && adCssCombined ? adCssCombined : next.join(',');
    if (!styleEl) {
      const parent = document.head || document.documentElement;
      if (!parent) return;
      const el = document.createElement('style');
      el.id = AD_STYLE_ID;
      el.textContent = BF.buildAdCss(next);
      parent.appendChild(el);
      domDirty = true;
    } else {
      const css = BF.buildAdCss(next);
      if (styleEl.textContent !== css) { styleEl.textContent = css; domDirty = true; }
    }
    if (!same) {
      adCssSelectors = next;
      adCssCombined = next.join(',');
      lastCssCountAt = 0; // 选择器集合变了，下一轮立即重算 CSS 命中数
    }
  }

  /** 一次合并 querySelectorAll 统计被 CSS 隐藏的广告数（替代几十次单独查询 + O(N²) 嵌套检查） */
  function countCssAdMatches() {
    if (config.enabled === false || !compiled.adblock || !adCssSelectors.length || !adCssCombined) return 0;
    const matched = new Set();
    for (const el of queryAll(adCssCombined)) {
      if (!el || el.nodeType !== 1) continue;
      if (el.id === AD_STYLE_ID || el.id === PICKER_ID || el.id === TOAST_ID) continue;
      if (el.classList.contains(HIDDEN_CLASS) || (el.closest && el.closest('.bfa-hidden, #' + PICKER_ID + ', #' + TOAST_ID))) continue;
      matched.add(el);
    }
    return outerOnlyInDocOrder([...matched]).length;
  }

  function evaluateAds(forceCount) {
    applyAdCss();
    // 补注入接管：第一次评估时把页面里残留的 data-bfa-ad-owned 节点也纳入管理，保证关开关能还原
    if (!adoptedLegacyAds) {
      adoptedLegacyAds = true;
      for (const el of queryAll('.' + HIDDEN_CLASS + '[data-bfa-ad-owned="1"]')) adOwned.add(el);
      for (const el of queryAll('.' + HIDDEN_CLASS + '[data-bfa-owned="1"]')) videoOwned.add(el);
      if (adOwned.size || videoOwned.size) needsFullRestore = true;
    }

    const current = new Map(); // el -> cat
    if (compiled.adblock && config.enabled !== false) {
      for (const { el, cat } of collectAdTargets()) current.set(el, cat);
    }

    for (const el of [...adOwned]) {
      const cat = el.dataset.bfaAdCat;
      // 节点移除、分类关闭，或本轮已不再满足广告特征（如水合完成后出现 UP 主信息）时立即恢复，避免误隐藏固化
      if (!el.isConnected || !isAdCatEnabled(cat) || !current.has(el)) {
        restoreAd(el);
      }
    }

    for (const [el, cat] of current) {
      if (isAdCatEnabled(cat)) hideAd(el, cat);
    }

    let count = 0;
    for (const el of adOwned) {
      if (!el.isConnected) { adOwned.delete(el); continue; }
      if (isAdCatEnabled(el.dataset.bfaAdCat)) count += 1;
    }
    // CSS 命中的数量统计只用于角标/弹窗展示，按 800ms 节流 + 配置变化立即统计，不必每轮扫描都跑
    const now = Date.now();
    if (forceCount || now - lastCssCountAt >= 800) {
      lastCssAds = countCssAdMatches();
      lastCssCountAt = now;
      PERF.lastCssCountMs = now;
    } else if (!adCssSelectors.length) {
      lastCssAds = 0;
    }
    return count + lastCssAds;
  }

  // ---------------------------------------------------------------------------
  // 元素拾取器与轻提示气泡（复用 #bfa-picker-toast，对页面变动观察器完全透明）
  // ---------------------------------------------------------------------------
  let picker = null;
  let toastTimer = 0;

  function cssEscape(value) {
    if (globalThis.CSS && typeof globalThis.CSS.escape === 'function') return globalThis.CSS.escape(String(value));
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch);
  }

  function isUniqueSelector(sel) {
    try { return !!sel && document.querySelectorAll(sel).length === 1; } catch (err) { return false; }
  }

  function isStableClass(name) {
    if (!name || name.length > 60) return false;
    if (/^(bf|bfa)-/.test(name)) return false;
    if (/^(is-|has-|active$|hover$|focus$|selected$|on$)/.test(name)) return false;
    return true;
  }

  function chainSelector(el, useNth) {
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && node !== document.documentElement && depth < 7; depth += 1) {
      if (node !== el && node.id && !/^(bf|bfa)-/.test(node.id)) {
        parts.unshift('#' + cssEscape(node.id));
        break;
      }
      let part = node.tagName.toLowerCase();
      const classes = [...node.classList].filter(isStableClass).slice(0, 2);
      for (const c of classes) part += '.' + cssEscape(c);
      if (useNth) {
        const parent = node.parentElement;
        if (parent) {
          const sameTag = [...parent.children].filter((sib) => sib.tagName === node.tagName);
          if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
        }
      }
      parts.unshift(part);
      const sel = parts.join(' > ');
      if (isUniqueSelector(sel)) return sel;
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  function buildElementSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el === document.body || el === document.documentElement) return '';
    if (el.id && !/^(bf|bfa)-/.test(el.id)) {
      const byId = '#' + cssEscape(el.id);
      if (isUniqueSelector(byId)) return byId;
    }
    const simple = chainSelector(el, false);
    if (isUniqueSelector(simple)) return simple;
    const withNth = chainSelector(el, true);
    return isUniqueSelector(withNth) ? withNth : simple;
  }

  function showToast(text) {
    const parent = document.body || document.documentElement;
    if (!parent) return;
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = TOAST_ID;
      el.setAttribute('role', 'status');
      parent.appendChild(el);
    } else if (el.parentElement !== parent) {
      parent.appendChild(el);
    }
    if (el.textContent !== text) el.textContent = text;
    el.classList.remove('bfa-toast-anim');
    // 重新触发动画（仅在新增/文案变化时）
    if (el.dataset.bfaLastText !== text) {
      el.dataset.bfaLastText = text;
      void el.offsetWidth;
    }
    el.classList.add('bfa-toast-anim');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      const node = document.getElementById(TOAST_ID);
      if (node) node.remove();
      toastTimer = 0;
    }, 3000);
  }

  function pickerRuleDomain() {
    const host = currentHost();
    return host === 'bilibili.com' || host.endsWith('.bilibili.com') ? 'bilibili.com' : host;
  }

  async function savePickedRule(selector) {
    const line = pickerRuleDomain() + '##' + selector;
    try {
      const cfg = await BF.loadConfig();
      const exists = BF.splitRuleText(cfg.customAdRules).some((item) => item.trim() === line);
      if (exists) return { added: false, line };
      cfg.customAdRules = (cfg.customAdRules ? cfg.customAdRules + '\n' : '') + line;
      await BF.saveConfig(cfg);
      return { added: true, line };
    } catch (err) {
      return { added: false, line, error: true };
    }
  }

  function stopPicker() {
    if (!picker) return;
    const p = picker;
    picker = null;
    window.removeEventListener('mousemove', p.onMove, true);
    window.removeEventListener('click', p.onClick, true);
    window.removeEventListener('keydown', p.onKey, true);
    const root = document.getElementById(PICKER_ID);
    if (root) root.remove();
  }

  function startPicker() {
    if (picker) return;
    if (!document.documentElement) return;
    const root = document.createElement('div');
    root.id = PICKER_ID;
    const bar = document.createElement('div');
    bar.className = 'bfa-pk-bar';
    bar.textContent = '点击要隐藏的元素　·　Esc 取消';
    const box = document.createElement('div');
    box.className = 'bfa-pk-box';
    box.hidden = true;
    const tip = document.createElement('div');
    tip.className = 'bfa-pk-tip';
    tip.hidden = true;
    root.appendChild(bar);
    root.appendChild(box);
    root.appendChild(tip);
    document.documentElement.appendChild(root);

    let target = null;
    let selector = '';

    const onMove = (e) => {
      if (retired || !isContextAlive()) { retire(); return; }
      let el = null;
      try { el = document.elementFromPoint(e.clientX, e.clientY); } catch (err) { el = null; }
      if (el && el.closest && el.closest('#' + PICKER_ID)) return;
      if (!el || el === document.body || el === document.documentElement) {
        target = null;
        selector = '';
        box.hidden = true;
        tip.hidden = true;
        return;
      }
      target = el;
      selector = buildElementSelector(el);
      const rect = el.getBoundingClientRect();
      box.hidden = false;
      box.style.left = Math.max(0, rect.left) + 'px';
      box.style.top = Math.max(0, rect.top) + 'px';
      box.style.width = Math.max(2, rect.width) + 'px';
      box.style.height = Math.max(2, rect.height) + 'px';
      tip.hidden = false;
      const label = '隐藏：' + (selector || el.tagName.toLowerCase());
      const clipped = label.length > 90 ? label.slice(0, 88) + '…' : label;
      if (tip.textContent !== clipped) tip.textContent = clipped;
      const tipTop = rect.top > 40 ? rect.top - 26 : Math.min(window.innerHeight - 30, rect.bottom + 6);
      tip.style.left = Math.max(6, Math.min(window.innerWidth - 240, rect.left)) + 'px';
      tip.style.top = Math.max(6, tipTop) + 'px';
    };

    const onClick = (e) => {
      if (retired || !isContextAlive()) { retire(); return; }
      if (!target || !selector) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      const chosen = selector;
      stopPicker();
      savePickedRule(chosen).then((res) => {
        if (res.error) showToast('保存失败，请重试');
        else if (res.added) showToast('已隐藏该元素，规则已加入「自定义规则」：' + res.line);
        else showToast('这条规则已在「自定义规则」里：' + res.line);
      });
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        stopPicker();
      }
    };

    picker = { onMove, onClick, onKey };
    window.addEventListener('mousemove', onMove, true);
    window.addEventListener('click', onClick, true);
    window.addEventListener('keydown', onKey, true);
  }

  function isNearViewport(el) {
    try {
      if (!el || !el.getBoundingClientRect) return false;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return false;
      const vh = window.innerHeight || document.documentElement.clientHeight || 800;
      return r.bottom > -400 && r.top < vh + 400;
    } catch (err) { return false; }
  }

  function evaluateRoot(root, isVisible) {
    if (config.enabled === false) {
      applyDecision(root, null);
      return false;
    }
    const promoBadge = extractPromoBadge(root);
    if (promoBadge) {
      const promoDecision = BF.evaluateCard(compiled, { promoBadge });
      applyDecision(root, promoDecision);
      return Boolean(promoDecision);
    }

    const info = extractCardInfo(root);
    let decision = BF.evaluateCard(compiled, info);
    // 已经被广告层隐藏的卡片不再消耗珍贵的标签接口配额（160ms 间隔），优先查普通视频
    const hiddenAsAd = root.classList.contains(HIDDEN_CLASS) && (root.dataset.bfaAdOwned === '1' || root.dataset.bfaAdCat);
    if (!decision && info.bvid && compiled.needsTags && !hiddenAsAd) {
      const cached = tagService.get(info.bvid);
      if (cached) {
        decision = BF.evaluateCard(compiled, {
          uid: info.uid,
          upName: info.upName,
          tags: cached.tags,
          topicTags: mergeUnique(info.topicTags, cached.topics),
          text: info.text,
        });
      } else {
        // 首轮 IO 尚未回调时，用视口外扩 400px 的几何位置兜底（仅对未命中缓存的卡片读取一次），不空等一轮扫描
        const near = isVisible || (visibleRoots.size === 0 && isNearViewport(root));
        if (near) tagService.request(info.bvid, () => scheduleScan(40));
      }
    }
    applyDecision(root, decision);
    return Boolean(decision);
  }

  // ---------------------------------------------------------------------------
  // 统计上报与还原
  // ---------------------------------------------------------------------------
  let statsTimer = 0;
  function sendStatsNow() {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    const key = stats.blocked + '|' + stats.ads + '|' + stats.total + '|' + (config.enabled !== false);
    if (key === lastSentStatsKey) return; // 数字没变就不唤醒后台 Service Worker
    lastSentStatsKey = key;
    try {
      const p = chrome.runtime.sendMessage({ type: 'bf:pageStats', blocked: stats.blocked, ads: stats.ads, total: stats.total, enabled: config.enabled !== false });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (err) { /* ignore */ }
  }

  function reportStats() {
    if (retired) return;
    if (statsTimer) return;
    statsTimer = setTimeout(() => {
      statsTimer = 0;
      sendStatsNow();
    }, 40);
  }

  /** 总开关关闭（或所有规则都关闭）时把页面恢复干净；已干净时零 DOM 查询，杜绝关闭态空转 */
  function restoreEverything(forceQuery) {
    if (picker) stopPicker();
    if (document.getElementById(NOTICE_ID)) { removeWatchNotice(); watchCheckKey = ''; }
    if (domDirty || needsFullRestore || forceQuery) {
      for (const el of [...adOwned]) restoreAd(el);
      for (const el of queryAll('.' + HIDDEN_CLASS + '[data-bfa-ad-owned="1"]')) restoreAd(el);
      for (const root of [...videoOwned]) applyDecision(root, null);
      for (const root of queryAll('.' + HIDDEN_CLASS + '[data-bfa-owned="1"]')) applyDecision(root, null);
    }
    for (const el of [...adOwned]) adOwned.delete(el);
    videoOwned.clear();
    adCssSelectors = [];
    adCssCombined = '';
    lastCssAds = 0;
    customRuleStats = { total: 0, active: 0, errors: [] };
    const styleEl = document.getElementById(AD_STYLE_ID);
    if (styleEl) styleEl.remove();
    stats.blocked = 0;
    stats.ads = 0;
    domDirty = false;
    needsFullRestore = false;
  }

  let urlTimer = 0;
  let onScrollHandler = null;
  let onDomReadyHandler = null;
  let feedbackTimer = 0;

  function retire() {
    if (retired) return;
    retired = true;
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = 0; }
    if (statsTimer) { clearTimeout(statsTimer); statsTimer = 0; }
    if (urlTimer) { clearInterval(urlTimer); urlTimer = 0; }
    if (toastTimer) { clearTimeout(toastTimer); toastTimer = 0; }
    if (feedbackTimer) { clearTimeout(feedbackTimer); feedbackTimer = 0; }
    if (mo) { try { mo.disconnect(); } catch (err) { /* ignore */ } mo = null; }
    if (io) { try { io.disconnect(); } catch (err) { /* ignore */ } io = null; }
    if (onScrollHandler) {
      try { window.removeEventListener('scroll', onScrollHandler, true); } catch (err) { /* ignore */ }
      onScrollHandler = null;
    }
    if (onDomReadyHandler) {
      try { document.removeEventListener('DOMContentLoaded', onDomReadyHandler); } catch (err) { /* ignore */ }
      onDomReadyHandler = null;
    }
    try { window.removeEventListener('popstate', onUrlChange); } catch (err) { /* ignore */ }
    try { window.removeEventListener('hashchange', onUrlChange); } catch (err) { /* ignore */ }
    try { tagService.stop(); } catch (err) { /* ignore */ }
    if (picker) stopPicker();
    try { const t = document.getElementById(TOAST_ID); if (t) t.remove(); } catch (err) { /* ignore */ }
  }

  function scan(forceFull) {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    if (scanning) return;
    const t0 = performance.now();
    scanning = true;
    try {
      if (config.enabled === false || !hasAnyWork()) {
        restoreEverything(false);
        stats.total = 0;
        stats.blocked = 0;
        stats.ads = 0;
        reportStats();
        hasScannedOnce = true;
        return;
      }
      if (!document.body) return;
      lastScanAt = Date.now();
      scanCount += 1;

      const roots = collectRoots();
      const rootSet = new Set(roots);
      let blocked = 0;
      for (const root of roots) {
        ensureObserved(root);
        const visible = visibleRoots.has(root);
        if (evaluateRoot(root, visible)) blocked += 1;
      }
      // 兜底：之前隐藏过、但已不再匹配当前卡片选择器的节点也要正确恢复或重判，不能残留隐藏
      for (const el of [...videoOwned]) {
        if (!el.isConnected) { videoOwned.delete(el); continue; }
        if (!rootSet.has(el) && el.dataset.bfaOwned === '1') {
          evaluateRoot(el, false);
        }
      }
      stats.total = roots.length;
      stats.blocked = blocked;
      stats.ads = evaluateAds(!!forceFull);
      reportStats();
      checkWatchPage();
      hasScannedOnce = true;
    } finally {
      const dt = performance.now() - t0;
      PERF.scanMsTotal += dt;
      PERF.lastScanMs = Math.round(dt * 100) / 100;
      if (dt > PERF.scanMsMax) PERF.scanMsMax = Math.round(dt * 100) / 100;
      scanning = false;
    }
  }

  const MIN_SCAN_GAP = 280; // 普通页面变动驱动的全量扫描最小间隔（配置变更/手动刷新走 force 立即扫描）
  function scheduleScan(delay, force) {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    if (scanTimer) {
      if (!force) return;
      clearTimeout(scanTimer);
      scanTimer = 0;
    }
    const base = typeof delay === 'number' ? delay : 160;
    const wait = force ? base : Math.max(base, lastScanAt + MIN_SCAN_GAP - Date.now(), 0);
    scanTimer = setTimeout(() => {
      scanTimer = 0;
      scan(!!force);
    }, wait);
  }

  // ---------------------------------------------------------------------------
  // 播放页拦截提示
  // ---------------------------------------------------------------------------
  const NOTICE_ID = 'bfa-watch-notice';

  function isOwnMutation(record) {
    const OWN = '#bfa-watch-notice, #bfa-adblock-style, #bfa-picker, #bfa-picker-toast';
    const target = record.target;
    if (target && target.nodeType === 1 && target.closest && target.closest(OWN)) return true;
    const nodes = [];
    if (record.addedNodes) record.addedNodes.forEach((n) => nodes.push(n));
    if (record.removedNodes) record.removedNodes.forEach((n) => nodes.push(n));
    if (!nodes.length) return false;
    return nodes.every((n) => n.nodeType === 1 && n.matches && n.matches(OWN));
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
      inner.className = 'bfa-wn-inner';
      const badge = document.createElement('span');
      badge.className = 'bfa-wn-badge';
      badge.textContent = '已屏蔽';
      const textBox = document.createElement('div');
      textBox.className = 'bfa-wn-text';
      const title = document.createElement('div');
      title.className = 'bfa-wn-title';
      title.textContent = '该视频已被本插件屏蔽';
      const reason = document.createElement('div');
      reason.className = 'bfa-wn-reason';
      const hint = document.createElement('div');
      hint.className = 'bfa-wn-hint';
      hint.textContent = '修改规则：点击浏览器右上角的插件图标';
      textBox.appendChild(title);
      textBox.appendChild(reason);
      textBox.appendChild(hint);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bfa-wn-btn';
      btn.textContent = '仍然观看';
      btn.addEventListener('click', () => {
        try { sessionStorage.setItem('bfa_dismiss_' + bvid, '1'); } catch (err) { /* ignore */ }
        removeWatchNotice();
      });
      inner.appendChild(badge);
      inner.appendChild(textBox);
      inner.appendChild(btn);
      el.appendChild(inner);
      document.body.appendChild(el);
      domDirty = true;
    }
    const stacked = !!document.getElementById('bf-watch-notice');
    if (el.classList.contains('bfa-wn-below') !== stacked) el.classList.toggle('bfa-wn-below', stacked);
    const reasonEl = el.querySelector('.bfa-wn-reason');
    const reasonStr = '命中：' + reasonText(decision);
    if (reasonEl && reasonEl.textContent !== reasonStr) reasonEl.textContent = reasonStr;
  }

  let watchCheckKey = '';
  function checkWatchPage() {
    if (config.enabled === false) {
      if (document.getElementById(NOTICE_ID)) removeWatchNotice();
      watchCheckKey = '';
      return;
    }
    const m = location.pathname.match(/\/video\/([Bb][Vv][0-9A-Za-z]+)/);
    if (!m) {
      if (document.getElementById(NOTICE_ID)) removeWatchNotice();
      watchCheckKey = '';
      return;
    }
    if (!document.body) return;
    if (!hasVideoRules()) {
      removeWatchNotice();
      watchCheckKey = '';
      return;
    }
    const bvid = 'BV' + m[1].slice(2);
    const info = extractWatchInfo();

    let tags = info.tags.slice();
    let topicTags = info.topicTags.slice();
    const cached = tagService.get(bvid);
    if (cached) {
      tags = mergeUnique(tags, cached.tags);
      topicTags = mergeUnique(topicTags, cached.topics);
    } else if (compiled.needsTags) {
      tagService.request(bvid, () => scheduleScan(40));
    }

    const decision = BF.evaluateCard(compiled, { uid: info.uid, upName: info.upName, tags, topicTags, text: '' });
    let dismissed = false;
    try { dismissed = sessionStorage.getItem('bfa_dismiss_' + bvid) === '1'; } catch (err) { /* ignore */ }

    if (!decision || dismissed) {
      if (document.getElementById(NOTICE_ID)) removeWatchNotice();
      watchCheckKey = '';
      return;
    }
    const key = bvid + '|' + decision.by + '|' + decision.label;
    if (key !== watchCheckKey || !document.getElementById(NOTICE_ID)) {
      watchCheckKey = key;
      showWatchNotice(bvid, decision);
    }
  }

  // ---------------------------------------------------------------------------
  // 开关变化的页面可见反馈（用户操作开关后轻提示 3 秒；首次加载页面不弹，不打扰正常浏览）
  // ---------------------------------------------------------------------------
  function showRuleFeedback() {
    if (retired || !document.body || !isContextAlive()) return;
    if (config.enabled === false) {
      showToast('屏蔽已暂停 · 本页内容已恢复原样');
      return;
    }
    const parts = [];
    if (stats.blocked > 0) parts.push(stats.blocked + ' 个视频');
    if (stats.ads > 0) parts.push(stats.ads + ' 处广告');
    showToast(parts.length ? '已生效 · 本页隐藏 ' + parts.join('、') : '已生效 · 本页暂无命中内容');
  }

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------
  function onUrlChange() {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    lastHref = location.href;
    configEpoch += 1;
    infoCache = new WeakMap();
    watchCheckKey = '';
    lastSentStatsKey = '';
    if (videoOwned.size || adOwned.size) needsFullRestore = true;
    applyAdCss();
    if (document.body) scan(true);
    else scheduleScan(0, true);
  }

  function onStorageChanged(changes, area) {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    if (area !== 'local' || !changes[BF.CONFIG_KEY]) return;
    const prevSig = currentRulesSig;
    const next = BF.normalizeConfig(changes[BF.CONFIG_KEY].newValue);
    const nextSig = rulesSignature(next);
    if (nextSig === prevSig) return; // 内容没变（例如保存其它字段触发的回写）不做无用重扫
    const wasEnabled = config.enabled !== false;
    config = next;
    compiled = BF.compileConfig(config);
    currentRulesSig = nextSig;
    configEpoch += 1;
    infoCache = new WeakMap();
    lastSentStatsKey = '';
    if (!config.enabled && wasEnabled) needsFullRestore = true;
    applyAdCss(); // CSS 规则立即生效/移除，不等下一轮定时器
    if (compiled.needsTags) tagService.init();
    if (document.body) scan(true);
    else scheduleScan(0, true);

    // 页面变动带来的首次配置同步不算用户手动切换；用户主动改开关时给一次轻提示
    if (document.body && prevSig && prevSig !== nextSig) {
      if (feedbackTimer) clearTimeout(feedbackTimer);
      feedbackTimer = setTimeout(() => {
        feedbackTimer = 0;
        showRuleFeedback();
      }, 380);
    }
  }

  function boot() {
    currentRulesSig = rulesSignature(config);
    // 1) 立即按默认开启状态注入内置广告 CSS（document_start，<body> 尚未解析时就已经生效，避免首屏广告闪一下）
    applyAdCss();

    // 2) 立刻挂上 DOM 观察者，尽早捕获 <body> 与首批卡片
    const attachObserver = () => {
      if (mo || retired) return;
      const target = document.documentElement || document;
      try {
        mo = new MutationObserver((records) => {
          if (retired) return;
          if (!isContextAlive()) { retire(); return; }
          let hasPageChange = false;
          for (const r of records) {
            if (!isOwnMutation(r)) { hasPageChange = true; break; }
          }
          if (!hasPageChange) return;
          if (config.enabled === false || !hasAnyWork()) {
            // 关闭态/无生效规则时页面怎么变都不重扫；仅在还残留隐藏内容时触发一次还原
            if (domDirty || needsFullRestore) scheduleScan(40, true);
            return;
          }
          scheduleScan(150);
        });
        mo.observe(target, { childList: true, subtree: true });
      } catch (err) { mo = null; }
    };
    if (document.documentElement) attachObserver();
    else document.addEventListener('readystatechange', attachObserver, { once: true });

    try {
      io = new IntersectionObserver((entries) => {
        if (retired) return;
        if (!isContextAlive()) { retire(); return; }
        let changed = false;
        for (const entry of entries) {
          if (entry.isIntersecting && !visibleRoots.has(entry.target)) {
            visibleRoots.add(entry.target);
            changed = true;
          }
        }
        if (changed && config.enabled !== false && compiled.needsTags) scheduleScan(40);
      }, { rootMargin: '400px 0px' });
    } catch (err) {
      io = null;
    }

    // 3) 并行读取用户配置；读到后立刻同步精确规则与标签缓存
    BF.loadConfig().then((cfg) => {
      if (retired) return;
      if (!isContextAlive()) { retire(); return; }
      const prevSig = currentRulesSig;
      config = cfg;
      compiled = BF.compileConfig(config);
      currentRulesSig = rulesSignature(cfg);
      configEpoch += 1;
      infoCache = new WeakMap();
      applyAdCss();
      const runFirstScan = () => {
        if (retired || !isContextAlive()) return;
        if (document.body) scan(true);
        else scheduleScan(0, true);
      };
      // 有标签规则时先等标签缓存入内存再首轮扫描，让热缓存视频在首轮扫描就命中隐藏，不必多等一轮重扫
      if (compiled.needsTags) tagService.init().then(runFirstScan);
      else runFirstScan();
      // 若用户在配置加载极快时就改了设置，不在这里弹提示；保持 prevSig 引用仅为可读性
      void prevSig;
    }).catch(() => { /* 读取失败时沿用默认配置 */ });

    onDomReadyHandler = () => {
      onDomReadyHandler = null;
      if (retired || !isContextAlive()) return;
      scan(true);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', onDomReadyHandler, { once: true });
    }

    // 滚动兜底（仅在确实有需要时；虚拟列表主要靠 DOM 变动 + IntersectionObserver）
    onScrollHandler = () => {
      if (retired || config.enabled === false || !hasAnyWork()) return;
      scheduleScan(450);
    };
    window.addEventListener('scroll', onScrollHandler, { passive: true, capture: true });

    urlTimer = setInterval(() => {
      if (retired) return;
      if (!isContextAlive()) { retire(); return; }
      if (location.href !== lastHref) onUrlChange();
    }, 700);
    window.addEventListener('popstate', onUrlChange);
    window.addEventListener('hashchange', onUrlChange);

    try { chrome.storage.onChanged.addListener(onStorageChanged); } catch (err) { /* ignore */ }
    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (retired || !isContextAlive()) { retire(); return; }
        if (msg && (msg.type === 'bf:getStats' || msg.type === 'bf:rescan')) {
          // 返回前先同步跑一次（已是最新也很快），确保弹窗拿到的是扫描后的真实数字，而不是未扫描的 0
          if (document.body) scan(true);
          sendResponse({ ok: true, blocked: stats.blocked, total: stats.total, ads: stats.ads, href: location.href, enabled: config.enabled !== false });
        } else if (msg && msg.type === 'bf:pickerStart') {
          if (config.enabled === false) {
            sendResponse({ ok: false, disabled: true });
            return;
          }
          startPicker();
          sendResponse({ ok: !!picker });
        }
      });
    } catch (err) { /* ignore */ }

    scheduleScan(0);
  }

  // 隔离世界内的只读诊断入口（页面脚本访问不到），供自动化测试与排障使用
  try {
    globalThis.__bfDebug = () => ({
      config,
      enabled: config.enabled !== false,
      stats: { blocked: stats.blocked, total: stats.total, ads: stats.ads },
      compiled: {
        tagRules: compiled.tagRules.length,
        upRules: compiled.upRules.map((r) => r.raw),
        upUids: [...compiled.upUids],
        upNames: [...compiled.upNames],
        blockIncentive: compiled.blockIncentive,
        blockAllTopics: compiled.blockAllTopics,
        blockPromo: compiled.blockPromo,
        adblock: compiled.adblock,
        adsFeed: compiled.adsFeed,
        adsWatch: compiled.adsWatch,
        adsFloat: compiled.adsFloat,
        needsTags: compiled.needsTags,
      },
      adsHidden: adOwned.size,
      cssAds: lastCssAds,
      adCss: { selectors: adCssSelectors.length, customTotal: customRuleStats.total, customActive: customRuleStats.active, customErrors: customRuleStats.errors.length },
      picking: !!picker,
      hasBody: !!document.body,
      scanning,
      retired,
      scans: scanCount,
      perf: {
        qsaCalls: PERF.qsaCalls,
        scanMsAvg: scanCount ? Math.round((PERF.scanMsTotal / scanCount) * 100) / 100 : 0,
        scanMsMax: PERF.scanMsMax,
        scanMsLast: PERF.lastScanMs,
      },
    });
  } catch (err) {
    /* ignore */
  }

  boot();
})();
