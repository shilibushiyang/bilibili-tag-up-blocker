/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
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
  if (globalThis.__bfaContentLoaded) return;
  globalThis.__bfaContentLoaded = true;

  // 扩展被重新加载 / 停用再启用后，老页面里的旧内容脚本会变成「孤儿」：
  // chrome.runtime 对象还在，但 chrome.runtime.id 变成 undefined，storage 事件也不会再送来；
  // 可它的定时器 / 观察者还活着，仍按过期配置改 DOM —— 会把新注入实例隐藏的广告又还原掉
  // （表现为：重载插件后再开总开关，广告拦截失效，刷新标签页才好）。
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
  let lastHref = location.href;
  const stats = { blocked: 0, total: 0, ads: 0 };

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
    const owned = root.dataset && root.dataset.bfaOwned === '1';
    if (decision) {
      // 只在真的变化时才写 DOM：同一个节点被反复扫描时不产生多余写入
      if (!root.classList.contains(HIDDEN_CLASS)) root.classList.add(HIDDEN_CLASS);
      if (root.dataset.bfaOwned !== '1') root.dataset.bfaOwned = '1';
      const by = String(decision.by || '');
      const reason = String(decision.label || '');
      if (root.dataset.bfaBy !== by) root.dataset.bfaBy = by;
      if (root.dataset.bfaReason !== reason) root.dataset.bfaReason = reason;
    } else if (owned) {
      root.classList.remove(HIDDEN_CLASS);
      delete root.dataset.bfaOwned;
      delete root.dataset.bfaBy;
      delete root.dataset.bfaReason;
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
  // 广告拦截（仅去广告版；主版本的 content.js 没有这一段）
  // ---------------------------------------------------------------------------
  const adOwned = new Set(); // 由本插件隐藏的广告元素

  function queryAll(sel) {
    try { return Array.from(document.querySelectorAll(sel)); } catch (err) { return []; }
  }

  function isAdCatEnabled(cat) {
    if (config.enabled === false) return false;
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
  }

  function restoreAd(el) {
    adOwned.delete(el);
    if (!el || el.nodeType !== 1 || !el.classList) return;
    if (el.dataset.bfaAdOwned !== '1') return;
    // 同一元素若同时被规则（UP / 标签 / 分区引流）隐藏，保留隐藏状态
    if (el.dataset.bfaOwned !== '1') el.classList.remove(HIDDEN_CLASS);
    delete el.dataset.bfaAdOwned;
    delete el.dataset.bfaAdCat;
  }

  /** 信息流广告标记 → 要隐藏的卡片单元 */
  function resolveFeedUnit(mark) {
    if (!mark || !mark.closest) return mark;
    // 搜索页：广告卡是 .video-list 的直接子格（div.col_* 包着 .bili-video-card）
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

  /** 播放页广告位 → 要隐藏的元素（活动卡连同外层列表项一起隐藏，避免留白） */
  function resolveWatchTarget(el) {
    if (el.matches && el.matches('.activity-m-v1')) {
      const item = el.closest('.video-resource-list__item');
      if (item) return item;
    }
    return el;
  }

  /** 浮窗广告：.fixed-card 只在里面装着广告时才隐藏（它是右下角固定浮层的通用容器） */
  function isFloatTarget(el) {
    if (el.matches && el.matches('.fixed-card')) {
      return !!el.querySelector('.palette-button-adcard, .adcard, .pop-ad');
    }
    return true;
  }

  function collectAdTargets() {
    if (config.enabled === false) return [];
    const AD = BF.AD_SELECTORS || {};
    const targets = new Map(); // el -> 类别（先到先得）
    const add = (el, cat) => { if (el && el.nodeType === 1 && !targets.has(el)) targets.set(el, cat); };

    if (compiled.adsFeed) {
      for (const sel of AD.feedMarks || []) {
        for (const mark of queryAll(sel)) add(resolveFeedUnit(mark), 'feed');
      }
      for (const sel of AD.feedCmMarks || []) {
        for (const mark of queryAll(sel)) {
          // 只认卡片内的 cm 链接：首页存在挂在推荐流里的 0x0 追踪锚点（<a href="//cm.bilibili.com">），不在任何卡片内，不算广告
          if (!mark.closest('.video-list, .bili-feed-card, .feed-card, .bili-video-card, .video-list-item, .floor-single-card, .bili-live-card')) continue;
          const unit = resolveFeedUnit(mark);
          // 带 UP 主信息的是普通视频卡（只是被 cm 追踪链接包装），不算广告
          if (unit && unit.querySelector && AD.feedOrganicHint && unit.querySelector(AD.feedOrganicHint)) continue;
          add(unit, 'feed');
        }
      }
      for (const sel of AD.feedContainers || []) {
        for (const box of queryAll(sel)) add(box, 'feed');
      }
    }
    if (compiled.adsWatch) {
      for (const sel of AD.watch || []) {
        for (const el of queryAll(sel)) add(resolveWatchTarget(el), 'watch');
      }
    }
    if (compiled.adsFloat) {
      for (const sel of AD.float || []) {
        for (const el of queryAll(sel)) {
          if (isFloatTarget(el)) add(el, 'float');
        }
      }
    }
    const list = [...targets.keys()];
    // 只处理最外层：被其它候选包住的子元素不再重复隐藏 / 重复计数
    return list
      .filter((el) => !list.some((other) => other !== el && other.contains(el)))
      .map((el) => ({ el, cat: targets.get(el) }));
  }

  // ---- Adblock 风格外观过滤规则（core/adfilters.js + core/adblock-rules.js，v0.3.0 起） ----
  const AD_STYLE_ID = 'bfa-adblock-style';
  const PICKER_ID = 'bfa-picker';
  const TOAST_ID = 'bfa-picker-toast';
  let adCssSelectors = []; // 当前页面最终注入的选择器（内置分类规则 + 自定义规则）
  let customRuleStats = { total: 0, active: 0, errors: [] };
  let lastCssAds = 0;

  // 内置规则表在启动时编译一次（按分类分组）
  const builtinRules = (function () {
    const out = { feed: [], watch: [], float: [] };
    const R = BF.ADBLOCK_RULES || {};
    if (typeof BF.compileAdRules !== 'function') return out;
    for (const cat of Object.keys(out)) out[cat] = BF.compileAdRules(R[cat] || []).rules;
    return out;
  })();

  function currentHost() {
    return String(location.hostname || '').toLowerCase();
  }

  /** 计算当前域名下生效的选择器：内置规则按分类开关取用，再拼上自定义规则（总开关关了就是空） */
  function computeAdSelectors() {
    const out = [];
    const seen = new Set();
    const push = (sel) => { if (sel && !seen.has(sel)) { seen.add(sel); out.push(sel); } };
    if (config.enabled === false || !compiled.adblock || typeof BF.selectorsForHost !== 'function') {
      customRuleStats = { total: 0, active: 0, errors: [] };
      return out;
    }
    const host = currentHost();
    const cats = [['feed', compiled.adsFeed], ['watch', compiled.adsWatch], ['float', compiled.adsFloat]];
    for (const [cat, enabled] of cats) {
      if (!enabled) continue;
      for (const sel of BF.selectorsForHost(builtinRules[cat], host)) push(sel);
    }
    const custom = BF.compileAdRules(BF.splitRuleText(config.customAdRules));
    const activeCustom = BF.selectorsForHost(custom.rules, host);
    for (const sel of activeCustom) push(sel);
    customRuleStats = { total: custom.rules.length, active: activeCustom.length, errors: custom.errors.map((e) => ({ line: e.line, error: e.error })) };
    return out;
  }

  /** 把选择器拼成一条 <style> 注入页面；关掉广告拦截或没有规则时移除 */
  function applyAdCss() {
    const next = computeAdSelectors();
    const same = next.length === adCssSelectors.length && next.every((s, i) => s === adCssSelectors[i]);
    const styleEl = document.getElementById(AD_STYLE_ID);
    if (!next.length) {
      if (styleEl) styleEl.remove();
      if (!same) adCssSelectors = next;
      return;
    }
    const css = BF.buildAdCss(next);
    if (!styleEl) {
      const parent = document.head || document.documentElement;
      if (!parent) return; // document_start 时 <head> 还没出来，下一轮 scan 再注入
      const el = document.createElement('style');
      el.id = AD_STYLE_ID;
      el.textContent = css;
      parent.appendChild(el);
      if (!same) adCssSelectors = next;
      return;
    }
    if (styleEl.textContent !== css) styleEl.textContent = css;
    if (!same) adCssSelectors = next;
  }

  /** 统计当前被 CSS 规则隐藏的广告个数：不含已被 DOM 逻辑标 .bfa-hidden 的（避免重复计数），只数最外层 */
  function countCssAdMatches() {
    if (config.enabled === false || !compiled.adblock || !adCssSelectors.length) return 0;
    const matched = new Set();
    for (const sel of adCssSelectors) {
      for (const el of queryAll(sel)) {
        if (!el || el.nodeType !== 1) continue;
        if (el.id === AD_STYLE_ID || el.id === PICKER_ID || el.id === TOAST_ID) continue;
        if (el.closest && el.closest('.bfa-hidden, #' + PICKER_ID)) continue;
        matched.add(el);
      }
    }
    let outer = 0;
    for (const el of matched) {
      let p = el.parentElement;
      let nested = false;
      while (p) {
        if (matched.has(p)) { nested = true; break; }
        p = p.parentElement;
      }
      if (!nested) outer += 1;
    }
    return outer;
  }

  /** 按当前开关隐藏 / 还原广告，返回当前隐藏的广告处数（DOM 逻辑 + CSS 规则） */
  function evaluateAds() {
    // 0) 先按当前开关 / 自定义规则更新注入的 CSS 规则表
    applyAdCss();
    // 1) 先还原：已不在页面上的、或对应分类被关掉的
    for (const el of [...adOwned]) {
      if (!el.isConnected || !isAdCatEnabled(el.dataset.bfaAdCat)) restoreAd(el);
    }
    lastCssAds = 0;
    if (!compiled.adblock) return 0;
    // 2) 再按已开启的分类收集并隐藏
    for (const { el, cat } of collectAdTargets()) {
      if (!isAdCatEnabled(cat)) continue;
      hideAd(el, cat);
    }
    // 3) 统计当前仍处于隐藏状态的广告（含之前已隐藏、这轮没被重新收集到的，避免 SPA 局部刷新时数字忽多忽少）
    let count = 0;
    for (const el of adOwned) if (el.isConnected && isAdCatEnabled(el.dataset.bfaAdCat)) count += 1;
    // 4) 加上 CSS 规则隐藏的广告
    lastCssAds = countCssAdMatches();
    return count + lastCssAds;
  }

  // ---------------------------------------------------------------------------
  // 元素拾取器（参考 Adblock / AdGuard 的「拦截此元素」）：在页面上点一下元素，
  // 生成 bilibili.com##选择器 写进「自定义规则」，保存后立刻生效。
  // ---------------------------------------------------------------------------
  let picker = null; // { onMove, onClick, onKey }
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
    if (/^(bf|bfa)-/.test(name)) return false; // 本插件自己的类
    if (/^(is-|has-|active$|hover$|focus$|selected$|on$)/.test(name)) return false; // 状态类
    return true;
  }

  /** 从元素往上拼选择器：tag + 最多 2 个稳定 class（useNth 时再补 :nth-of-type），拼到唯一为止 */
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

  /** 给点选的元素生成唯一的选择器：先短后长（#id → class 链 → 带 nth-of-type 的链） */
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
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = TOAST_ID;
      el.setAttribute('role', 'status');
      (document.body || document.documentElement).appendChild(el);
    }
    if (el.textContent !== text) el.textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      const node = document.getElementById(TOAST_ID);
      if (node) node.remove();
    }, 3200);
  }

  function pickerRuleDomain() {
    const host = currentHost();
    return host === 'bilibili.com' || host.endsWith('.bilibili.com') ? 'bilibili.com' : host;
  }

  /** 把拾取到的选择器写成一条自定义规则（domain##selector）并保存；已存在则不重复添加 */
  async function savePickedRule(selector) {
    const line = pickerRuleDomain() + '##' + selector;
    try {
      const cfg = await BF.loadConfig();
      const exists = BF.splitRuleText(cfg.customAdRules).some((item) => item.trim() === line);
      if (exists) return { added: false, line };
      cfg.customAdRules = (cfg.customAdRules ? cfg.customAdRules + '\n' : '') + line;
      await BF.saveConfig(cfg); // 保存后 storage 变化 → 重扫并重新注入 CSS，规则立即生效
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
      // 鼠标移到本插件自己的选取条上时保持上一次高亮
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

  function evaluateRoot(root, isVisible) {
    if (config.enabled === false) {
      applyDecision(root, null);
      return false;
    }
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
      if (retired) return;
      if (!isContextAlive()) { retire(); return; }
      try {
        const p = chrome.runtime.sendMessage({ type: 'bf:pageStats', blocked: stats.blocked, ads: stats.ads, total: stats.total });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) { /* ignore */ }
    }, 80);
  }

  const MIN_SCAN_GAP = 200; // 两次扫描的最小间隔：页面自己频繁变动时也不会一直重扫
  let lastScanAt = 0;

  /** 总开关关闭（config.enabled === false）：撤掉本插件对页面做过的全部改动，让页面回到「没装插件」的样子 */
  function restoreEverything() {
    if (picker) stopPicker();
    removeWatchNotice();
    watchCheckKey = '';
    // 广告拦截（DOM 逻辑）：只还原本插件标过的
    for (const el of [...adOwned]) restoreAd(el);
    for (const el of queryAll('.' + HIDDEN_CLASS + '[data-bfa-ad-owned="1"]')) restoreAd(el);
    // 视频规则（标签 / UP 主 / 创作激励 / 蓝色话题 / 分区引流）
    for (const root of queryAll('.' + HIDDEN_CLASS + '[data-bfa-owned="1"]')) applyDecision(root, null);
    // 注入的广告 CSS 规则表（内置规则 + 自定义规则）
    adCssSelectors = [];
    lastCssAds = 0;
    customRuleStats = { total: 0, active: 0, errors: [] };
    const styleEl = document.getElementById(AD_STYLE_ID);
    if (styleEl) styleEl.remove();
    stats.blocked = 0;
    stats.ads = 0;
  }

  let urlTimer = 0;
  let onScrollHandler = null;

  /** 扩展上下文已失效（插件被重新加载 / 停用）：把自己停干净——不再定时、不再观察 DOM，也不动页面 */
  function retire() {
    if (retired) return;
    retired = true;
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = 0; }
    if (statsTimer) { clearTimeout(statsTimer); statsTimer = 0; }
    if (urlTimer) { clearInterval(urlTimer); urlTimer = 0; }
    if (mo) { try { mo.disconnect(); } catch (err) { /* ignore */ } mo = null; }
    if (io) { try { io.disconnect(); } catch (err) { /* ignore */ } io = null; }
    if (onScrollHandler) {
      try { window.removeEventListener('scroll', onScrollHandler, true); } catch (err) { /* ignore */ }
      onScrollHandler = null;
    }
    try { window.removeEventListener('popstate', onUrlChange); } catch (err) { /* ignore */ }
    if (picker) stopPicker();
  }

  function scan() {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    if (scanning) return;
    if (!document.body) return;
    scanning = true;
    scanCount += 1;
    lastScanAt = Date.now();
    try {
      if (config.enabled === false) {
        restoreEverything();
        stats.total = 0;
        reportStats();
        return;
      }
      const roots = collectRoots();
      let blocked = 0;
      for (const root of roots) {
        ensureObserved(root);
        const visible = visibleRoots.has(root);
        if (evaluateRoot(root, visible)) blocked += 1;
      }
      stats.total = roots.length;
      stats.blocked = blocked;
      stats.ads = evaluateAds();
      reportStats();
      checkWatchPage();
    } finally {
      scanning = false;
    }
  }

  function scheduleScan(delay) {
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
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
  const NOTICE_ID = 'bfa-watch-notice';

  /** 这条 mutation 是否只是本插件自己在动（提示条 / 注入的广告样式 / 元素拾取器 / 提示气泡），不应触发重扫 */
  function isOwnMutation(record) {
    const OWN = '#bfa-watch-notice, #bfa-adblock-style, #bfa-picker, #bfa-picker-toast';
    const target = record.target;
    if (target && target.nodeType === 1) {
      if (target.closest && target.closest(OWN)) return true;
    }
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
    }
    // 主版（无广告拦截）若同时在跑且也弹了提示条（#bf-watch-notice），
    // 本版的提示条下移一行，避免两条横幅重叠在一起。
    const stacked = !!document.getElementById('bf-watch-notice');
    if (el.classList.contains('bfa-wn-below') !== stacked) el.classList.toggle('bfa-wn-below', stacked);
    // 文字没变就不写：重复写 textContent 会替换文本节点，触发观察者 → 重扫 → 再写，变成死循环（页面一直闪）
    const reasonEl = el.querySelector('.bfa-wn-reason');
    const reasonStr = '命中：' + reasonText(decision);
    if (reasonEl && reasonEl.textContent !== reasonStr) reasonEl.textContent = reasonStr;
  }

  let watchCheckKey = '';
  function checkWatchPage() {
    if (config.enabled === false) {
      removeWatchNotice();
      watchCheckKey = '';
      return;
    }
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
    try { dismissed = sessionStorage.getItem('bfa_dismiss_' + bvid) === '1'; } catch (err) { /* ignore */ }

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
    if (retired) return;
    if (!isContextAlive()) { retire(); return; }
    lastHref = location.href;
    infoCache = new WeakMap(); // SPA 切换后清空卡片信息缓存
    scheduleScan(60);
  }

  function onStorageChanged(changes, area) {
    if (retired || !isContextAlive()) { retire(); return; }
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
        if (retired) return;
        if (!isContextAlive()) { retire(); return; }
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
          if (retired) return;
          if (!isContextAlive()) { retire(); return; }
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
    onScrollHandler = () => scheduleScan(300);
    window.addEventListener('scroll', onScrollHandler, { passive: true, capture: true });

    urlTimer = setInterval(() => {
      if (retired) return;
      if (!isContextAlive()) { retire(); return; }
      if (location.href !== lastHref) onUrlChange();
    }, 600);
    window.addEventListener('popstate', onUrlChange);

    try { chrome.storage.onChanged.addListener(onStorageChanged); } catch (err) { /* ignore */ }
    try {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (retired || !isContextAlive()) { retire(); return; }
        if (msg && msg.type === 'bf:getStats') {
          sendResponse({ blocked: stats.blocked, total: stats.total, ads: stats.ads, href: location.href });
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
    });
  } catch (err) {
    /* ignore */
  }

  boot();
})();