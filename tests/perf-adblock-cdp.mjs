// 去广告版本地离线启动/性能/弹窗体验基准脚本（无需外网；通过 CDP Fetch 拦截返回合成页面与标签数据）。
// 运行（建议用本机正式 Node）：
//   set BF_PERF_EXT=E:\path\to\ext&& set BF_PERF_LABEL=baseline&& node tests/perf-adblock-cdp.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = process.env.BF_PERF_EXT ? path.resolve(process.env.BF_PERF_EXT) : path.join(ROOT, 'extension-adblock');
const LABEL = process.env.BF_PERF_LABEL || 'run';
const OUT_DIR = process.env.BF_PERF_OUT ? path.resolve(process.env.BF_PERF_OUT) : path.join(__dirname, 'artifacts', 'perf');
fs.mkdirSync(OUT_DIR, { recursive: true });
const EDGE = process.env.BF_E2E_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.BF_PERF_PORT || (9400 + Math.floor(Math.random() * 400)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cardHtml(i) {
  const bv = 'BV1perf' + String(i).padStart(5, '0');
  const uid = String(900000 + i);
  const name = 'UP_' + i;
  if (i >= 20 && i < 26) {
    return `<div class="bili-feed-card" data-i="${i}"><div class="bili-video-card"><a class="bili-video-card__image--link" href="/video/${bv}"><div class="bili-video-card__stats"><span class="bili-video-card__stats--text">广告</span></div></a><div class="bili-video-card__info"><h3 class="bili-video-card__info--tit"><a href="https://cm.bilibili.com/ad/${i}">推广${i}</a></h3><span class="bili-video-card__info--rcmd-text">广告主${i}</span></div></div></div>`;
  }
  if (i >= 26 && i < 30) {
    return `<div class="bili-feed-card" data-i="${i}"><div class="bili-video-card"><div class="bili-video-card__stats"><svg class="bili-video-card__stats--icon"></svg></div><a class="bili-video-card__info--tit" href="/video/${bv}">小火箭${i}</a></div></div>`;
  }
  if (i >= 30 && i < 34) {
    return `<div class="bili-feed-card" data-i="${i}"><a href="https://cm.bilibili.com/cm/api/${i}" class="bili-video-card__wrap">外包广告${i}</a><div class="bili-video-card"><h3 class="bili-video-card__info--tit">CM推广${i}</h3></div></div>`;
  }
  if (i >= 70 && i < 75) {
    return `<div class="bili-feed-card" data-i="${i}"><a href="https://cm.bilibili.com/track/org/${i}"><div class="bili-video-card"><a href="/video/${bv}" class="bili-video-card__info--tit">被cm包装的正常视频${i}</a><a class="bili-video-card__info--owner" href="//space.bilibili.com/${uid}"><span class="bili-video-card__info--author">${name}</span></a><span class="bili-video-card__stats__duration">03:20</span></div></a></div>`;
  }
  return `<div class="bili-feed-card" data-i="${i}"><div class="bili-video-card"><a class="bili-video-card__image--link" href="/video/${bv}"><div class="bili-video-card__cover">封面</div><div class="bili-video-card__stats"><div class="bili-video-card__stats--left"><span class="bili-video-card__stats--item"><span class="bili-video-card__stats--text">1.2万</span></span></div><span class="bili-video-card__stats__duration">04:15</span></div></a><div class="bili-video-card__info"><h3 class="bili-video-card__info--tit" title="普通视频标题${i}">普通视频标题${i}</h3><a class="bili-video-card__info--owner" href="//space.bilibili.com/${uid}"><span class="bili-video-card__info--author">${name}</span></a></div></div></div>`;
}

function buildFeedHtml() {
  let cards = '';
  for (let i = 0; i < 120; i++) cards += cardHtml(i);
  let promos = '';
  for (const [k, badge] of ['课堂', '综艺', '直播', '番剧', '电影', '课堂'].entries()) {
    promos += `<div class="floor-single-card"><div class="cover-container"><div class="badge"><span class="floor-title">${badge}</span></div></div><a href="/video/BV1promo${k}">分区卡${badge}</a></div>`;
  }
  return `<!doctype html><html><head><meta charset="utf-8"><title>Perf Feed Fixture</title>
<style>
body{margin:0;font:13px/1.4 sans-serif;background:#f6f7f8}.feed2{display:grid;grid-template-columns:repeat(4,220px);gap:14px;padding:12px}
.bili-feed-card,.floor-single-card{background:#fff;border-radius:8px;padding:8px;height:130px}.recommended-swipe{height:120px;background:#abc}
</style></head><body>
<div id="ticker">ticker:0</div>
<div class="recommended-swipe" id="probe-swipe">轮播推广</div>
<div class="brand-ad-list" id="probe-brand">品牌广告</div>
<div class="fixed-card" id="probe-float"><div class="palette-button-adcard">查看详情浮窗</div></div>
<script>
window.__parseProbes = ['probe-swipe','probe-brand','probe-float'].map(function(id){
  var el = document.getElementById(id);
  return { id: id, display: getComputedStyle(el).display, t: performance.now() };
});
</script>
<div class="container feed2 is-version8" id="feed">${cards}${promos}</div>
<div class="fixed-card" id="organic-fixed"><button>普通工具箱（非广告，不应隐藏）</button></div>
<div class="adcard" id="probe-adcard">浮窗adcard</div>
<script>
window.__allAdsProbeIds = ['probe-swipe','probe-brand','probe-float','probe-adcard'];
window.__allEarlyAdsHiddenAt = null;
window.__stormStart = 0;
window.__startStorm = function(ms) {
  window.__stormStart = performance.now();
  var tick = 0, batch = 0;
  var feed = document.getElementById('feed');
  var ticker = document.getElementById('ticker');
  var iv = setInterval(function() {
    tick++;
    var s = document.createElement('span');
    s.textContent = '弹幕' + tick;
    ticker.appendChild(s);
    if (ticker.childNodes.length > 30) ticker.removeChild(ticker.firstChild);
    if (tick % 7 === 0) {
      batch++;
      for (var k = 0; k < 3; k++) {
        var idx = 1000 + batch * 10 + k;
        var wrap = document.createElement('div');
        var html = '<div class="bili-feed-card" data-i="' + idx + '"><div class="bili-video-card"><a href="/video/BV1perf' + String(idx).padStart(5, '0') + '" class="bili-video-card__info--tit">新视频' + idx + '</a><a class="bili-video-card__info--owner" href="//space.bilibili.com/9' + idx + '"><span class="bili-video-card__info--author">UP_' + idx + '</span></a>';
        if (k === 2) html += '<span class="bili-video-card__info--rcmd-text">新增广告</span>';
        html += '</div></div>';
        wrap.innerHTML = html;
        feed.appendChild(wrap.firstElementChild);
      }
    }
    if (performance.now() - window.__stormStart >= ms) clearInterval(iv);
  }, 50);
};
</script>
</body></html>`;
}

function buildWatchHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Perf Watch Fixture</title></head><body>
<div class="up-info--right"><a class="up-name" href="//space.bilibili.com/777777">测试UP</a></div>
<div class="video-tag-container"><a class="tag-link">日常</a><span class="topic-tag"><a class="topic-link" href="https://m.bilibili.com/topic-detail?topic_id=1"><span class="tag-txt">夏季创作活动</span></a></span></div>
<div id="slide_ad">滑块广告</div><div class="ad-report">右下广告</div><div class="strip-ad-stock">下方广告占位</div>
<div class="video-resource-list" id="probe-promo-wrap"><div class="video-resource-list__item"><a class="promo-banner" id="probe-promo" href="https://example.com/ad">推广横幅</a></div></div>
<div class="video-resource-list"><div class="video-resource-list__item" id="watch-ctrl">普通资源</div></div>
<script>
window.__parseProbes = [
  { id: 'probe-promo-wrap', display: getComputedStyle(document.getElementById('probe-promo-wrap')).display, t: performance.now() },
  { id: 'slide_ad', display: getComputedStyle(document.getElementById('slide_ad')).display, t: performance.now() }
];
</script>
${Array.from({ length: 20 }, (_, i) => `<div class="video-page-card-small"><a href="/video/BV1side${i}"><h3 class="bili-video-card__info--tit">右侧推荐${i}</h3></a></div>`).join('')}
</body></html>`;
}

const FEED_HTML = (() => {
  const template = buildFeedHtml();
  return template;
})();

class CDP {
  constructor(wsUrl, label) {
    this.ws = new WebSocket(wsUrl);
    this.label = label;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.contexts = new Map();
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = () => reject(new Error('ws error ' + this.label));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method) {
        if (msg.method === 'Runtime.executionContextCreated' && msg.params && msg.params.context) {
          this.contexts.set(msg.params.context.id, msg.params.context);
        } else if (msg.method === 'Runtime.executionContextDestroyed' && msg.params) {
          this.contexts.delete(msg.params.executionContextId);
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          this.contexts.clear();
        }
        const fns = this.listeners.get(msg.method) || [];
        for (const fn of fns) Promise.resolve(fn(msg.params)).catch(() => {});
      }
    };
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, contextId) {
    const params = { expression, awaitPromise: true, returnByValue: true };
    if (contextId) params.contextId = contextId;
    const r = await this.send('Runtime.evaluate', params);
    if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async evalIsolated(expression) {
    for (const ctx of [...this.contexts.values()].reverse()) {
      if (!ctx.auxData || ctx.auxData.type !== 'isolated') continue;
      try {
        const ok = await this.evaluate(`typeof globalThis.__bfDebug === 'function'`, ctx.id);
        if (ok) return await this.evaluate(expression, ctx.id);
      } catch {}
    }
    return null;
  }
  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
  }
  close() { try { this.ws.close(); } catch {} }
}

async function httpJson(url, method = 'GET') {
  const res = await fetch(url, { method });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

async function waitFor(fn, timeoutMs = 15000, interval = 100) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch {}
    await sleep(interval);
  }
  return null;
}

function tagJsonForUrl(url) {
  const bvid = decodeURIComponent((url.split('bvid=')[1] || '').split('&')[0]);
  let tags = ['日常'];
  let topics = [];
  const m = bvid.match(/^BV1perf(\d{5})$/);
  if (m) {
    const i = Number(m[1]);
    if (i >= 0 && i < 6) tags = ['原神', '游戏'];
    else if (i >= 6 && i < 10) tags = ['原神UP主激励计划', '日常'];
    if (i >= 10 && i < 14) topics = ['夏日创作活动'];
  }
  const data = tags.map((t) => ({ tag_name: t, tag_type: 'tag', jump_url: '' }));
  for (const t of topics) data.unshift({ tag_name: t, tag_type: 'topic', jump_url: 'https://m.bilibili.com/topic-detail?topic_id=1' });
  return JSON.stringify({ code: 0, message: '0', data });
}

function attachFetchMock(cdp, counters) {
  cdp.on('Fetch.requestPaused', async (p) => {
    const url = p.request.url;
    try {
      if (url.startsWith('https://api.bilibili.com/x/web-interface/view/detail/tag')) {
        counters.tagApiCalls += 1;
        const bvid = decodeURIComponent((url.split('bvid=')[1] || '').split('&')[0]);
        counters.tagApiBvids.push(bvid);
        if (counters.tagApiTrace) counters.tagApiTrace.push({ bvid, t: Date.now() });
        await sleep(30);
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json; charset=utf-8' },
            { name: 'Access-Control-Allow-Origin', value: 'https://www.bilibili.com' },
            { name: 'Access-Control-Allow-Credentials', value: 'true' },
          ],
          body: Buffer.from(tagJsonForUrl(url)).toString('base64'),
        });
        return;
      }
      if (url === 'https://www.bilibili.com/' || url.startsWith('https://www.bilibili.com/?')) {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(FEED_HTML).toString('base64'),
        });
        return;
      }
      if (url.startsWith('https://www.bilibili.com/video/BV1perfwatch')) {
        await cdp.send('Fetch.fulfillRequest', {
          requestId: p.requestId, responseCode: 200,
          responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
          body: Buffer.from(buildWatchHtml()).toString('base64'),
        });
        return;
      }
      await cdp.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' });
    } catch {}
  });
}

function metricsMap(res) {
  const out = {};
  for (const m of (res && res.metrics) || []) out[m.name] = m.value;
  return out;
}

async function main() {
  const prodManifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const TEST_EXT = path.join(os.tmpdir(), 'bf_perf_ext_' + Date.now());
  fs.cpSync(EXT, TEST_EXT, { recursive: true });
  fs.writeFileSync(path.join(TEST_EXT, 'manifest.json'), JSON.stringify({
    ...prodManifest,
    host_permissions: [...(prodManifest.host_permissions || []), ...prodManifest.content_scripts[0].matches],
  }, null, 2));
  const profile = path.join(os.tmpdir(), 'bf_perf_profile_' + Date.now());
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--user-data-dir=${profile}`, `--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
    `--remote-debugging-port=${PORT}`, '--window-size=1440,1000', 'about:blank',
  ], { stdio: 'ignore' });

  const cdps = new Set();
  const openCdp = async (url, label) => {
    const t = await httpJson(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, 'PUT');
    const c = new CDP(t.webSocketDebuggerUrl, label);
    await c.open();
    await c.send('Runtime.enable');
    await c.send('Page.enable');
    cdps.add(c);
    return { c, target: t };
  };
  const result = { label: LABEL, ext: EXT, ts: new Date().toISOString() };

  try {
    const ver = await waitFor(async () => {
      try { const v = await httpJson(`http://127.0.0.1:${PORT}/json/version`); return v && v.webSocketDebuggerUrl ? v : null; } catch { return null; }
    }, 20000, 200);
    if (!ver) throw new Error('Edge devtools not reachable');
    result.browser = ver.Browser;

    let popup = null, extId = '';
    await waitFor(async () => {
      const list = await httpJson(`http://127.0.0.1:${PORT}/json/list`);
      const ids = [...new Set(list.filter((t) => t.url && t.url.startsWith('chrome-extension://')).map((t) => new URL(t.url).host))];
      for (const id of ids) {
        const { c } = await openCdp(`chrome-extension://${id}/popup/popup.html`, 'popup-init');
        await sleep(250);
        try {
          const name = await c.evaluate(`chrome.i18n.getMessage('extensionName') || chrome.runtime.getManifest().name`);
          if (name && name.includes('屏蔽')) { popup = c; extId = id; return true; }
        } catch {}
        c.close(); cdps.delete(c);
      }
      return null;
    }, 20000, 400);
    if (!popup) throw new Error('popup not found');

    // 先打开 B 站首页夹具并置为活动标签页（模拟真实点击工具栏图标时的当前标签页）
    const homeObj = await openCdp('https://www.bilibili.com/', 'home-perf');
    const home = homeObj.c;
    const counters = { tagApiCalls: 0, tagApiBvids: [] };
    attachFetchMock(home, counters);
    await home.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await home.send('Performance.enable');
    await home.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const check = () => {
          if (window.__allEarlyAdsHiddenAt !== null) return;
          const ids = ['probe-swipe','probe-brand','probe-float','probe-adcard'];
          if (ids.every(id => { const el = document.getElementById(id); return el && getComputedStyle(el).display === 'none'; })) {
            window.__allEarlyAdsHiddenAt = performance.now();
          } else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      })();`,
    });
    await home.send('Page.bringToFront');
    await home.send('Page.navigate', { url: 'https://www.bilibili.com/' });
    await sleep(1500);
    await home.send('Page.bringToFront');

    // 0. 冷启动弹窗测量（干净默认配置；激活标签页保持为首页夹具）
    await popup.evaluate(`chrome.storage.local.clear()`);
    await sleep(100);
    await home.send('Page.bringToFront');
    const popupCold = await (async () => {
      const { c, target } = await openCdp(`chrome-extension://${extId}/popup/popup.html?cold=${Date.now()}`, 'popup-cold');
      await c.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 600, deviceScaleFactor: 2, mobile: false });
      await home.send('Page.bringToFront');
      const reloadStart = Date.now();
      await c.send('Page.reload');
      await waitFor(() => c.evaluate(`(() => {
        const el = document.getElementById('pageStats');
        return el && el.textContent && el.textContent.indexOf('正在读取') === -1 ? true : null;
      })()`), 8000, 20);
      const statsReadyMs = Date.now() - reloadStart;
      await home.send('Page.bringToFront');
      const metrics = await c.evaluate(`(() => {
        const nav = performance.getEntriesByType('navigation')[0] || {};
        const q = (s) => document.querySelector(s);
        const r = (s) => { const el = q(s); if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) }; };
        const paint = performance.getEntriesByType('paint').map(p => ({ name: p.name, t: Math.round(p.startTime) }));
        return {
          appHeight: Math.round(q('.app').getBoundingClientRect().height),
          domContentLoaded: Math.round(nav.domContentLoadedEventEnd || 0),
          loadEventEnd: Math.round(nav.loadEventEnd || 0),
          statsReadyAt: ${statsReadyMs},
          paint,
          pageStatsText: q('#pageStats').textContent,
          pageStatsRect: r('#pageStats'),
          clearRect: r('#clearAll'),
          brandRect: r('.brand'),
          masterRect: r('#masterToggle'),
          headerRect: r('.header'),
          panelOrder: [...document.querySelectorAll('.main > .panel')].map((p) => { const h = p.querySelector('h2'); return h ? h.textContent.trim() : ''; }),
        };
      })()`);
      await c.screenshot(path.join(OUT_DIR, `popup-${LABEL}-viewport600.png`));
      // 深色模式：先设媒体再在深色下重新加载页面，模拟真实系统深色启动，避免无头原生输入框层不重绘的假性浅色
      await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
      await c.send('Page.navigate', { url: `chrome-extension://${extId}/popup/popup.html?dark=${Date.now()}` });
      await sleep(700);
      await c.screenshot(path.join(OUT_DIR, `popup-${LABEL}-dark-viewport600.png`));
      await c.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
      await c.send('Page.navigate', { url: `chrome-extension://${extId}/popup/popup.html?lightfull=${Date.now()}` });
      await sleep(700);
      // 完整弹窗长截图（按内容高度）
      const fullH = metrics.appHeight + 4;
      await c.send('Emulation.setDeviceMetricsOverride', { width: 400, height: Math.max(300, fullH), deviceScaleFactor: 2, mobile: false });
      await sleep(250);
      await c.screenshot(path.join(OUT_DIR, `popup-${LABEL}-full.png`));
      c.close(); cdps.delete(c);
      await httpJson(`http://127.0.0.1:${PORT}/json/close/${target.id}`);
      return metrics;
    })();
    result.popupCold = popupCold;

    // 1. 首页默认广告规则：解析期防闪烁 + 首屏隐藏耗时 + 5s 变更风暴 CPU 开销（复用上面已打开的 home）
    await popup.evaluate(`chrome.storage.local.clear()`);
    await home.send('Page.bringToFront');
    await home.send('Page.navigate', { url: 'https://www.bilibili.com/?default=1' });
    const early = await waitFor(() => home.evaluate(`window.__allEarlyAdsHiddenAt !== null ? {
      allEarlyAdsHiddenAt: window.__allEarlyAdsHiddenAt,
      parseProbes: window.__parseProbes,
      nav: (() => { const n = performance.getEntriesByType('navigation')[0] || {}; return { dcl: n.domContentLoadedEventEnd, domInteractive: n.domInteractive }; })(),
    } : null`), 8000, 50);
    result.homeStartup = early || { timeout: true, parseProbes: await home.evaluate(`window.__parseProbes || null`) };
    await sleep(1200); // 等扫描稳定与缓存落盘

    const stormBefore = metricsMap(await home.send('Performance.getMetrics'));
    const dbgBefore = await home.evalIsolated(`__bfDebug()`);
    await home.evaluate(`window.__startStorm(5000)`);
    await sleep(5000);
    const stormAfter = metricsMap(await home.send('Performance.getMetrics'));
    const dbgAfter = await home.evalIsolated(`__bfDebug()`);
    const delta = (k) => Math.round(((stormAfter[k] || 0) - (stormBefore[k] || 0)) * 1000);
    const countDelta = (k) => Math.round(((stormAfter[k] || 0) - (stormBefore[k] || 0)));
    result.storm5s = {
      scriptDurationMs: delta('ScriptDuration'),
      taskDurationMs: delta('TaskDuration'),
      layoutDurationMs: delta('LayoutDuration'),
      recalcStyleDurationMs: delta('RecalcStyleDuration'),
      layoutCount: countDelta('LayoutCount'),
      recalcStyleCount: countDelta('RecalcStyleCount'),
      scansDelta: dbgBefore && dbgAfter ? dbgAfter.scans - dbgBefore.scans : null,
      debugPerf: dbgAfter && dbgAfter.perf ? dbgAfter.perf : null,
    };

    const homeState = await home.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.bili-feed-card')];
      const visibleCards = cards.filter(el => getComputedStyle(el).display !== 'none');
      const orgCm = [...document.querySelectorAll('.bili-feed-card')].filter(el => el.querySelector('a[href*="cm.bilibili.com/track/org"]'));
      const orgCmHidden = orgCm.filter(el => getComputedStyle(el).display === 'none').length;
      return {
        totalCards: cards.length,
        visibleCards: visibleCards.length,
        adCardsVisible: cards.filter((el, i) => i < 2000).filter(el => { const t = el.textContent; return /推广\\d+|小火箭\\d+|外包广告\\d+|新增广告/.test(t) && getComputedStyle(el).display !== 'none'; }).length,
        orgCmCount: orgCm.length, orgCmHidden,
        organicFixedVisible: getComputedStyle(document.getElementById('organic-fixed')).display !== 'none',
        stylePresent: !!document.getElementById('bfa-adblock-style'),
      };
    })()`);
    result.homeDefaultState = homeState;

    // 2. 标签 / UP / 激励 / 分区引流规则：冷缓存 vs 热缓存 启动与标签接口请求数
    await home.send('Page.bringToFront');
    await popup.evaluate(`(async () => {
      const k = 'bf_config_v1';
      const cur = (await chrome.storage.local.get(k))[k] || {};
      await chrome.storage.local.set({ [k]: Object.assign({}, cur, {
        enabled: true, tags: ['原神'], ups: ['900002'], blockIncentive: true, blockAllTopics: false, blockPromo: true, adblock: true,
      }) });
      await chrome.storage.local.remove('bf_tag_cache_v1');
    })()`);
    counters.tagApiCalls = 0; counters.tagApiBvids = []; counters.tagApiTrace = [];
    const coldNavStart = Date.now();
    await home.send('Page.navigate', { url: 'https://www.bilibili.com/?rules=cold' });
    const coldRules = await waitFor(async () => {
      const s = await home.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.bili-feed-card[data-i]')].filter(el => Number(el.dataset.i) < 70);
        const hiddenByRule = cards.filter(el => el.dataset.bfaOwned === '1');
        const promoHidden = [...document.querySelectorAll('.floor-single-card')].filter(el => getComputedStyle(el).display === 'none').length;
        return hiddenByRule.length >= 10 && promoHidden === 6 ? { ruleHidden: hiddenByRule.length, promoHidden } : null;
      })()`);
      return s;
    }, 15000, 25);
    const coldSettleMs = Date.now() - coldNavStart;
    // 记录冷页面里已经拿到结果且有机会写缓存的 bvid（请求发起时刻早于 settleMs-100），用于检验热加载是否重复查已缓存项
    counters.coldCompletedBvids = [...new Set(counters.tagApiTrace.filter(x => (x.t - coldNavStart) < coldSettleMs - 100).map(x => x.bvid))];
    await sleep(1700); // 等标签缓存节流落盘
    result.rulesCold = {
      settleMs: coldSettleMs,
      wallMs: coldRules ? coldSettleMs : null,
      ...(coldRules || { timeout: true }),
      tagApiCalls: counters.tagApiCalls,
      uniqueTagBvids: new Set(counters.tagApiBvids).size,
      duplicateTagCalls: counters.tagApiCalls - new Set(counters.tagApiBvids).size,
      coldTrace: counters.tagApiTrace.map(x => ({ bvid: x.bvid, dt: x.t - coldNavStart })),
    };

    counters.tagApiCalls = 0; counters.tagApiBvids = []; counters.tagApiTrace = [];
    await home.send('Page.bringToFront');
    const warmStart = Date.now();
    await home.send('Page.navigate', { url: 'https://www.bilibili.com/?rules=warm' });
    const warmRules = await waitFor(async () => {
      const s = await home.evaluate(`(() => {
        const cards = [...document.querySelectorAll('.bili-feed-card[data-i]')].filter(el => Number(el.dataset.i) < 70);
        const hiddenByRule = cards.filter(el => el.dataset.bfaOwned === '1');
        const promoHidden = [...document.querySelectorAll('.floor-single-card')].filter(el => getComputedStyle(el).display === 'none').length;
        return hiddenByRule.length >= 10 && promoHidden === 6 ? { ruleHidden: hiddenByRule.length, promoHidden } : null;
      })()`);
      return s;
    }, 15000, 25);
    const warmSettleMs = Date.now() - warmStart;
    const completedColdBvids = new Set(counters.coldCompletedBvids || []);
    result.rulesWarm = {
      settleMs: warmSettleMs,
      wallMs: warmSettleMs,
      ...(warmRules || { timeout: true }),
      tagApiCallsAfterSettle: (await sleep(1200), counters.tagApiCalls),
      redundantCachedCalls: counters.tagApiTrace.filter(x => completedColdBvids.has(x.bvid)).length,
      warmTrace: counters.tagApiTrace.map(x => ({ bvid: x.bvid, dt: x.t - warmStart })),
    };

    // 3. 播放页：v0.4.1 推广横幅 + 播放页广告 + 播放页蓝色话题提示条
    await popup.evaluate(`(async () => {
      const k = 'bf_config_v1';
      const cur = (await chrome.storage.local.get(k))[k] || {};
      await chrome.storage.local.set({ [k]: Object.assign({}, cur, { blockAllTopics: true, tags: [], ups: [] }) });
    })()`);
    const watchObj = await openCdp('about:blank', 'watch-perf');
    const watch = watchObj.c;
    watch.on('Fetch.requestPaused', async (p) => {
      const url = p.request.url;
      try {
        if (url.startsWith('https://www.bilibili.com/video/BV1perfwatch')) {
          await watch.send('Fetch.fulfillRequest', {
            requestId: p.requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'text/html; charset=utf-8' }],
            body: Buffer.from(buildWatchHtml()).toString('base64'),
          });
        } else if (url.startsWith('https://api.bilibili.com/x/web-interface/view/detail/tag')) {
          await watch.send('Fetch.fulfillRequest', {
            requestId: p.requestId, responseCode: 200,
            responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: 'https://www.bilibili.com' }],
            body: Buffer.from('{"code":0,"data":[]}').toString('base64'),
          });
        } else {
          await watch.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'Aborted' });
        }
      } catch {}
    });
    await watch.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    await watch.send('Page.bringToFront');
    await watch.send('Page.navigate', { url: 'https://www.bilibili.com/video/BV1perfwatch/' });
    const watchRes = null;
    await sleep(1500);
    const watchFinal = await watch.evaluate(`(() => {
      const wrap = document.getElementById('probe-promo-wrap');
      const ctrl = document.getElementById('watch-ctrl');
      const notice = document.getElementById('bfa-watch-notice');
      return {
        wrapDisplay: wrap ? getComputedStyle(wrap).display : 'missing',
        ctrlDisplay: ctrl ? getComputedStyle(ctrl).display : 'missing',
        slideDisplay: getComputedStyle(document.getElementById('slide_ad')).display,
        noticeText: notice ? notice.innerText.replace(/\\s+/g, ' ') : '',
        parseProbes: window.__parseProbes,
        rightNormalHidden: [...document.querySelectorAll('.video-page-card-small')].filter(el => getComputedStyle(el).display === 'none').length,
      };
    })()`);
    result.watch = watchFinal || watchRes;

    // 4. 弹窗真实用户交互体验：开关即时反馈、本页统计与自动注入
    const popupLive = await (async () => {
      // 把 home 标签置为当前激活，确保弹窗查询 currentWindow active tab 时拿到首页
      await home.send('Page.bringToFront');
      await sleep(300);
      const { c, target } = await openCdp(`chrome-extension://${extId}/popup/popup.html?live=${Date.now()}`, 'popup-live');
      await c.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 600, deviceScaleFactor: 2, mobile: false });
      await home.send('Page.bringToFront');
      await c.send('Page.navigate', { url: `chrome-extension://${extId}/popup/popup.html?live2=${Date.now()}` });
      const live = await waitFor(() => c.evaluate(`(() => {
        const t = document.getElementById('pageStats').textContent || '';
        return t.indexOf('正在读取') === -1 ? { statsText: t } : null;
      })()`), 10000, 100);
      const toggleTiming = await c.evaluate(`(async () => {
        const t = document.getElementById('promoToggle');
        const beforeAria = t.getAttribute('aria-checked');
        const expected = beforeAria !== 'true';
        const t0 = performance.now();
        t.click();
        const ariaAfterClickMs = Math.round((performance.now() - t0) * 100) / 100;
        const ariaImmediately = t.getAttribute('aria-checked');
        const start = performance.now();
        while (performance.now() - start < 2000) {
          const c = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
          if (c && c.blockPromo === expected) return { beforeAria, ariaImmediately, ariaAfterClickMs, persistedMs: Math.round((performance.now() - start) * 10) / 10, ok: true };
          await new Promise(r => setTimeout(r, 20));
        }
        return { beforeAria, ariaImmediately, ariaAfterClickMs, persistedMs: -1, ok: false };
      })()`);
      result.popupLive = { ...(live || { timeout: true }), toggleTiming };
      c.close(); cdps.delete(c);
      await httpJson(`http://127.0.0.1:${PORT}/json/close/${target.id}`);
    })();

    const outJson = path.join(OUT_DIR, `perf-${LABEL}.json`);
    fs.writeFileSync(outJson, JSON.stringify(result, null, 2));
    console.log('PERF RESULT WRITTEN:', outJson);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    for (const c of cdps) c.close();
    try {
      const v = await httpJson(`http://127.0.0.1:${PORT}/json/version`);
      if (v && v.webSocketDebuggerUrl) {
        const bws = new WebSocket(v.webSocketDebuggerUrl);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 1500);
          bws.onopen = () => bws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));
          bws.onclose = () => { clearTimeout(t); resolve(); };
          bws.onerror = () => { clearTimeout(t); resolve(); };
        });
      }
    } catch {}
    try { proc.kill(); } catch {}
    await sleep(600);
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(300); }
    }
    try { fs.rmSync(TEST_EXT, { recursive: true, force: true }); } catch {}
  }
}

main().then(() => process.exit(0)).catch((err) => { console.error('PERF ERROR:', err); process.exit(2); });
