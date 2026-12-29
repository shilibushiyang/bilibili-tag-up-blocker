// 去广告版端到端验证脚本：在无头 Edge 中加载 extension-adblock，驱动 popup 与真实 B 站页面。
// 用法：node tests/e2e-adblock-cdp.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = process.env.BF_E2E_EXT ? path.resolve(process.env.BF_E2E_EXT) : path.join(ROOT, 'extension-adblock');
const OUT = process.env.BF_E2E_OUT ? path.resolve(process.env.BF_E2E_OUT) : path.join(__dirname, 'artifacts');
fs.mkdirSync(OUT, { recursive: true });

const EDGE = process.env.BF_E2E_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = Number(process.env.BF_E2E_PORT || 9334);
const EXT_NAME = 'B站标签与UP主屏蔽·去广告版';
const EXT_NAMES = [EXT_NAME, 'Bilibili Tag & UP Blocker · Ad-Free']; // manifest 本地化后的显示名（中文 / 英文）
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const liveCdps = new Set();
const log = (...a) => console.log(...a);
let passCount = 0;
let failCount = 0;

async function fitPopupHeight(cdp) {
  const h = await cdp.evaluate(`Math.ceil((document.querySelector('.app') || document.body).getBoundingClientRect().height)`);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 400, height: Math.max(300, h), deviceScaleFactor: 2, mobile: false });
  await sleep(220);
  return h;
}
function check(name, cond, detail) {
  if (cond) { passCount += 1; log('  PASS', name, detail !== undefined ? '→ ' + JSON.stringify(detail) : ''); }
  else { failCount += 1; log('  FAIL', name, detail !== undefined ? '→ ' + JSON.stringify(detail) : ''); }
}

class CDP {
  constructor(wsUrl, label) {
    this.ws = new WebSocket(wsUrl);
    this.label = label;
    this.id = 0;
    this.pending = new Map();
    this.consoleLogs = [];
    liveCdps.add(this);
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
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
        this.consoleLogs.push(msg.params.type + ': ' + text);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleLogs.push('EXCEPTION: ' + JSON.stringify(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text));
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    return r.result.value;
  }
  async screenshot(file) {
    const r = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }
  close() { liveCdps.delete(this); try { this.ws.close(); } catch {} }
}

async function httpJson(url, method = 'GET') {
  const res = await fetch(url, { method });
  return res.json();
}

async function waitFor(fn, timeoutMs = 15000, interval = 250) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e.message; }
    await sleep(interval);
  }
  return null;
}

async function main() {
  // 生产 manifest 校验
  const prodManifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  const zhLocale = JSON.parse(fs.readFileSync(path.join(EXT, '_locales', 'zh_CN', 'messages.json'), 'utf8'));
  const enLocale = JSON.parse(fs.readFileSync(path.join(EXT, '_locales', 'en', 'messages.json'), 'utf8'));
  check(
    '去广告版 manifest：0.4.2 + 本地化（default_locale=zh_CN，中英文案齐全）+ storage/activeTab/scripting，不申请 host_permissions',
    prodManifest.version === '0.4.2' &&
      prodManifest.default_locale === 'zh_CN' &&
      prodManifest.name === '__MSG_extensionName__' &&
      prodManifest.description === '__MSG_extensionDescription__' &&
      zhLocale.extensionName.message === EXT_NAME &&
      zhLocale.extensionShortName.message.length <= 12 &&
      zhLocale.extensionDescription.message.length <= 132 &&
      enLocale.extensionName.message === EXT_NAMES[1] &&
      !/自定义规则|点选/.test(zhLocale.extensionDescription.message) &&
      !prodManifest.host_permissions &&
      ['storage', 'activeTab', 'scripting'].every((p) => prodManifest.permissions.includes(p)),
    { name: prodManifest.name, version: prodManifest.version, permissions: prodManifest.permissions }
  );
  const mainManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'extension', 'manifest.json'), 'utf8'));
  check('主版本（无广告）保持独立：名称与描述里没有广告拦截', mainManifest.name === 'B站标签与UP主屏蔽' && !/广告/.test(mainManifest.description), { name: mainManifest.name, description: mainManifest.description });

  // 测试副本：补上与 content_scripts 相同的 host_permissions（等效真实点击图标时 activeTab 的授权）
  const TEST_EXT = path.join(os.tmpdir(), 'bf_e2e_adblock_ext_' + Date.now());
  fs.cpSync(EXT, TEST_EXT, { recursive: true });
  const testManifest = { ...prodManifest, host_permissions: prodManifest.content_scripts[0].matches };
  fs.writeFileSync(path.join(TEST_EXT, 'manifest.json'), JSON.stringify(testManifest, null, 2));

  const profile = path.join(os.tmpdir(), 'bf_e2e_adblock_' + Date.now());
  const proc = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-features=DisableLoadExtensionCommandLineSwitch',
    `--user-data-dir=${profile}`,
    `--disable-extensions-except=${TEST_EXT}`,
    `--load-extension=${TEST_EXT}`,
    `--remote-debugging-port=${PORT}`,
    '--window-size=1440,1000',
    'about:blank',
  ], { stdio: 'ignore' });

  try {
    const ver = await waitFor(async () => { const v = await httpJson(`http://127.0.0.1:${PORT}/json/version`); return v && v.webSocketDebuggerUrl ? v : null; }, 20000, 300);
    if (!ver) throw new Error('Edge devtools not reachable');

    // 找到去广告版扩展的 popup
    let popupTarget = null;
    let extId = '';
    let popup = null;
    const tried = new Set();
    const deadline = Date.now() + 20000;
    while (!popup && Date.now() < deadline) {
      let list = [];
      try { list = await httpJson(`http://127.0.0.1:${PORT}/json/list`); } catch { list = []; }
      const ids = [...new Set(list.filter((t) => t.url && t.url.startsWith('chrome-extension://')).map((t) => new URL(t.url).host))];
      for (const id of ids) {
        if (tried.has(id)) continue;
        tried.add(id);
        let target;
        try { target = await httpJson(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${id}/popup/popup.html`, 'PUT'); } catch { continue; }
        const cdp = new CDP(target.webSocketDebuggerUrl, 'popup-candidate');
        try {
          await cdp.open();
          await cdp.send('Runtime.enable');
          await sleep(450);
          const name = await cdp.evaluate(`(() => { try { const m = chrome.runtime.getManifest(); return (chrome.i18n && chrome.i18n.getMessage && chrome.i18n.getMessage('extensionName')) || m.name || ''; } catch (e) { return ''; } })()`);
          if (EXT_NAMES.includes(name)) { popupTarget = target; extId = id; popup = cdp; break; }
        } catch (err) { /* ignore */ }
        if (!popup) {
          cdp.close();
          try { await httpJson(`http://127.0.0.1:${PORT}/json/close/${target.id}`); } catch {}
        }
      }
      if (!popup) await sleep(400);
    }
    if (!popup) throw new Error('adblock extension popup not found among: ' + [...tried].join(', '));
    log('extension id:', extId);
    await popup.send('Page.enable');
    await popup.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 1000, deviceScaleFactor: 2, mobile: false });
    await popup.send('Page.bringToFront');
    await sleep(700);

    log('\n[1] 去广告版 Popup 初始状态');
    const initial = await popup.evaluate(`(async () => {
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      const q = (id) => document.getElementById(id);
      return {
        cfg,
        title: document.title,
        h1: document.querySelector('.header-text h1').textContent,
        adblockTitle: q('adblockTitle').textContent,
        adblockChecked: q('adblockToggle').getAttribute('aria-checked'),
        feedChecked: q('adsFeedToggle').getAttribute('aria-checked'),
        watchChecked: q('adsWatchToggle').getAttribute('aria-checked'),
        floatChecked: q('adsFloatToggle').getAttribute('aria-checked'),
        subRows: [...document.querySelectorAll('.ad-sub-row')].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()),
        promoChecked: q('promoToggle').getAttribute('aria-checked'),
        promoTitle: q('promoTitle').textContent,
        master: (() => {
          const b = q('masterToggle');
          if (!b) return null;
          const r = b.getBoundingClientRect();
          const h = document.querySelector('.header').getBoundingClientRect();
          const t = document.querySelector('.header-text').getBoundingClientRect();
          return {
            aria: b.getAttribute('aria-checked'), title: b.title, label: b.getAttribute('aria-label'),
            rightGap: Math.round(h.right - r.right), topGap: Math.round(r.top - h.top),
            w: Math.round(r.width), h: Math.round(r.height), rightOfText: r.left >= t.right - 1,
          };
        })(),
        appOff: document.querySelector('.app').classList.contains('is-off'),
        sub: q('headerSub').textContent,
        promoHint: (document.querySelector('section.promo .hint') || {}).textContent || '',
        tagInput: !!q('tagInput'),
        upInput: !!q('upInput'),
        panelOrder: [...document.querySelectorAll('.main > .panel')].map((p) => { const h = p.querySelector('h2'); return h ? h.textContent.trim() : ''; }),
        customUi: !!q('customRules') || !!q('saveCustomRules') || !!q('pickElement') || !!q('adblockCustom'),
        customAdRulesStored: cfg ? cfg.customAdRules : null,
        allText: (document.querySelector('.app').innerText || '').replace(/\\s+/g, ' '),
        manifest: chrome.runtime.getManifest(),
      };
    })()`);
    check('去广告版默认配置：广告拦截总开关 + 三个分类默认开启，其余屏蔽开关默认关闭',
      !!initial.cfg && initial.cfg.enabled === true && initial.cfg.adblock === true && initial.cfg.adsFeed === true && initial.cfg.adsWatch === true && initial.cfg.adsFloat === true &&
      initial.cfg.blockPromo === false && initial.cfg.blockIncentive === false && initial.cfg.blockAllTopics === false && Array.isArray(initial.cfg.tags) && initial.cfg.tags.length === 0,
      initial.cfg);
    check('弹窗标题与「广告拦截」面板齐全（总开关 + 信息流 / 播放页 / 浮窗 3 个分类）',
      initial.h1.includes('去广告版') && initial.title.includes('去广告版') && initial.adblockTitle === '广告拦截' &&
      initial.adblockChecked === 'true' && initial.feedChecked === 'true' && initial.watchChecked === 'true' && initial.floatChecked === 'true' &&
      initial.subRows.length === 3 && initial.subRows[0].includes('信息流广告') && initial.subRows[1].includes('播放页广告') && initial.subRows[2].includes('浮窗广告'),
      initial.subRows);
    check('去广告版保留主版本全部屏蔽面板（标签 / UP 主 / 分区引流）', initial.tagInput && initial.upInput && initial.promoTitle === '屏蔽分区引流卡片' && initial.promoChecked === 'false', { promoTitle: initial.promoTitle });
    check('弹窗区块顺序（按用户手写序号）：屏蔽标签 → 屏蔽 UP 主 → 屏蔽分区引流卡片 → 屏蔽创作激励类视频 → 广告拦截',
      initial.panelOrder.length === 5 &&
      initial.panelOrder[0] === '屏蔽标签' && initial.panelOrder[1] === '屏蔽 UP 主' && initial.panelOrder[2] === '屏蔽分区引流卡片' &&
      initial.panelOrder[3] === '屏蔽创作激励类视频' && initial.panelOrder[4] === '广告拦截',
      initial.panelOrder);
    check('屏蔽分区引流卡片提示文案已删掉「电影」（功能不变：角标仍含电影）',
      !initial.promoHint.includes('电影') && initial.promoHint.includes('课堂') && initial.promoHint.includes('综艺') && initial.promoHint.includes('直播'),
      initial.promoHint);
    check('弹窗文案不点名具体游戏或活动', !/鸣潮|原神|星穹|示例|输入后点/.test(initial.allText), initial.allText.match(/鸣潮|原神|星穹|示例|输入后点/g));
    check('弹窗右上角有总开关图标（header 最右侧，电源图标），默认开启', !!initial.master && initial.master.aria === 'true' && initial.master.rightGap <= 12 && initial.master.topGap <= 12 && initial.master.rightOfText === true && initial.master.w >= 28 && initial.master.h >= 28 && initial.appOff === false && /本地隐藏/.test(initial.sub), initial.master);
    check('弹窗已隐藏「自定义规则」与「选取页面元素」整块界面，配置字段 customAdRules 仍保留为空串',
      initial.customUi === false && !/自定义规则|选取页面元素/.test(initial.allText) && initial.customAdRulesStored === '',
      { customUi: initial.customUi, stored: initial.customAdRulesStored });
    check('版本 0.4.2 且具备 scripting 权限', initial.manifest.version === '0.4.2' && ['storage', 'activeTab', 'scripting'].every((p) => initial.manifest.permissions.includes(p)), { version: initial.manifest.version });
    const brandText = await popup.evaluate(`(() => { const b = document.querySelector('.brand'); return b ? (b.innerText || '').replace(/\\s+/g, ' ').trim() : ''; })()`);
    check('弹窗底部有「免费开源 · 禁止倒卖」声明与版本号', /免费开源/.test(brandText) && /禁止倒卖/.test(brandText) && brandText.includes('v0.4.2'), brandText);

    await fitPopupHeight(popup);
    await popup.screenshot(path.join(OUT, 'popup-adblock-full.png'));
    await popup.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 1000, deviceScaleFactor: 2, mobile: false });

    log('\n[2] 去广告版 Popup 开关交互');
    const toggleMaster = await popup.evaluate(`(async () => {
      const t = document.getElementById('adblockToggle');
      t.click();
      await new Promise(r => setTimeout(r, 250));
      const off = { checked: t.getAttribute('aria-checked'), flag: (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'].adblock, dim: document.getElementById('adblockSubs').classList.contains('is-off') };
      t.click();
      await new Promise(r => setTimeout(r, 250));
      const on = { checked: t.getAttribute('aria-checked'), flag: (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'].adblock, dim: document.getElementById('adblockSubs').classList.contains('is-off') };
      return { off, on };
    })()`);
    check('广告拦截总开关可关 / 可开并持久化，关闭时分类置灰', toggleMaster.off.checked === 'false' && toggleMaster.off.flag === false && toggleMaster.off.dim === true && toggleMaster.on.checked === 'true' && toggleMaster.on.flag === true && toggleMaster.on.dim === false, toggleMaster);

    const toggleFeed = await popup.evaluate(`(async () => {
      const t = document.getElementById('adsFeedToggle');
      t.click();
      await new Promise(r => setTimeout(r, 250));
      const off = { checked: t.getAttribute('aria-checked'), flag: (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'].adsFeed };
      t.click();
      await new Promise(r => setTimeout(r, 250));
      const on = { checked: t.getAttribute('aria-checked'), flag: (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'].adsFeed };
      return { off, on };
    })()`);
    check('信息流广告分类开关可关 / 可开并持久化', toggleFeed.off.checked === 'false' && toggleFeed.off.flag === false && toggleFeed.on.checked === 'true' && toggleFeed.on.flag === true, toggleFeed);

    // 辅助：在 popup 里把 storage 里的配置改回指定值
    const setCfg = async (patch) => popup.evaluate(`(async () => {
      const cur = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      await chrome.storage.local.set({ bf_config_v1: Object.assign({}, cur, ${JSON.stringify(patch)}) });
      await new Promise(r => setTimeout(r, 120));
    })()`);

    log('\n[3] 首页：浮窗广告 + 信息流广告 + 分类开关');
    const homeTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/`, 'PUT');
    const home = new CDP(homeTarget.webSocketDebuggerUrl, 'home');
    await home.open();
    await home.send('Runtime.enable');
    await home.send('Page.enable');
    await home.send('Page.bringToFront');

    const homeReady = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const cards = document.querySelectorAll('.feed-card, .bili-feed-card').length;
        return cards >= 6 ? { cards } : null;
      })()`);
    }, 25000, 500);
    check('首页渲染出推荐卡片', !!homeReady && homeReady.cards >= 6, homeReady);

    const floatHidden = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const hidden = [...document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="float"]')];
        if (!hidden.length) return null;
        return { count: hidden.length, marks: hidden.map((el) => el.className.replace('bfa-hidden', '').trim().split(/\\s+/)[0].slice(0, 40)) };
      })()`);
      return r;
    }, 10000, 400);
    check('浮窗广告（右下角「查看详情」/ .adcard / .fixed-card）默认被隐藏', !!floatHidden && floatHidden.count >= 1, floatHidden);

    // 真实信息流广告（若广告接口返回了 / 或普通卡被 cm 包装）：每个被隐藏的卡片都必须符合广告特征，不能误伤普通视频
    const realFeedCheck = await home.evaluate(`(() => {
      const isAdUnit = (el) => {
        if (el.matches('.brand-ad-list')) return true;
        if (el.querySelector('[class*="bili-video-card__info--ad"], [class*="bili-video-card__info--creative-ad"]')) return true;
        if (el.querySelector('.bili-video-card__info--owner[href]:not([href*="space.bilibili.com"]):not([href*="cm.bilibili.com"])')) return true;
        if (el.querySelector('a[href*="cm.bilibili.com"]') && !el.querySelector('.bili-video-card__info--owner')) return true;
        return false;
      };
      const hiddenFeed = [...document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="feed"]')];
      const wrongly = hiddenFeed.filter((el) => !isAdUnit(el)).length;
      const cmOrganic = [...document.querySelectorAll('.bili-feed-card, .feed-card')].filter((el) => el.querySelector('a[href*="cm.bilibili.com"]') && el.querySelector('.bili-video-card__info--owner')).length;
      const visibleNormal = [...document.querySelectorAll('.bili-feed-card:not(.bfa-hidden), .feed-card:not(.bfa-hidden)')].filter((el) => el.querySelector('.bili-video-card')).length;
      return { hiddenFeed: hiddenFeed.length, wrongly, cmOrganic, visibleNormal };
    })()`);
    check('首页普通推荐卡片没有被误伤（隐藏的信息流卡必须符合广告特征；被 cm 包装的普通卡不隐藏）', realFeedCheck.wrongly === 0 && realFeedCheck.visibleNormal > 0, realFeedCheck);

    // ---- v0.3.6：首页「滚动大屏」活动轮播 .recommended-swipe（.carousel-item 多张活动 / 推广图，点击跳 blackboard/era/...）----
    // 真实首页有轮播就验真实的；同时合成一个同名节点保证确定性
    await home.evaluate(`(() => { const d = document.createElement('div'); d.id = 'bf-test-swipe'; d.className = 'recommended-swipe'; d.textContent = 'bf-test-swipe'; document.body.appendChild(d); return true; })()`);
    const swipeHidden = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const syn = document.getElementById('bf-test-swipe');
        const real = document.querySelector('.recommended-swipe:not(#bf-test-swipe)');
        const st = document.getElementById('bfa-adblock-style');
        if (!syn || !st) return null;
        if (getComputedStyle(syn).display !== 'none') return null;
        return {
          synHidden: true, synJsMarked: syn.classList.contains('bfa-hidden'),
          realPresent: !!real, realHidden: real ? getComputedStyle(real).display === 'none' : null,
          realItems: real ? real.querySelectorAll('.carousel-item').length : 0,
          ruleInCss: (st.textContent || '').includes('.recommended-swipe { display: none !important; }'),
        };
      })()`);
      return r;
    }, 8000, 300);
    check('首页「滚动大屏」活动轮播 .recommended-swipe 由内置 CSS 规则整块隐藏（真实首页轮播若存在同样隐藏），不靠 DOM 标记',
      !!swipeHidden && swipeHidden.synHidden && swipeHidden.synJsMarked === false && swipeHidden.ruleInCss === true && (swipeHidden.realPresent === false || swipeHidden.realHidden === true),
      swipeHidden);

    // 确定性验证：注入 3 张合成卡片（广告标记卡 / 推广主卡 / 普通卡）
    await home.evaluate(`(() => {
      const host = document.querySelector('.container.is-version8, .feed2, main') || document.body;
      const mk = (id, html) => { const d = document.createElement('div'); d.className = 'bili-feed-card'; d.id = id; d.innerHTML = html; host.appendChild(d); };
      mk('bf-test-adcard', '<div class="bili-video-card"><span class="bili-video-card__info--ad">广告</span><a href="/video/BV1testad" class="bili-video-card__info--tit">测试广告卡</a></div>');
      mk('bf-test-ownerad', '<div class="bili-video-card"><a href="/video/BV1testoa" class="bili-video-card__info--tit">测试推广卡</a><a class="bili-video-card__info--owner" href="https://www.bilibili.com/opus/123">推广</a></div>');
      mk('bf-test-normalcard', '<div class="bili-video-card"><a href="/video/BV1testok" class="bili-video-card__info--tit">测试普通卡</a><a class="bili-video-card__info--owner" href="//space.bilibili.com/6846030">某UP</a></div>');
      return true;
    })()`);
    const synthFeed = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const ad = document.getElementById('bf-test-adcard');
        const oa = document.getElementById('bf-test-ownerad');
        const ok = document.getElementById('bf-test-normalcard');
        if (!ad || !oa || !ok) return null;
        if (!ad.classList.contains('bfa-hidden') || !oa.classList.contains('bfa-hidden')) return null;
        return {
          adHidden: ad.dataset.bfaAdCat === 'feed', ownerAdHidden: oa.dataset.bfaAdCat === 'feed',
          normalHidden: ok.classList.contains('bfa-hidden'), normalBy: ok.dataset.bfaBy || ok.dataset.bfaAdCat || '',
        };
      })()`);
      return r;
    }, 8000, 350);
    check('带广告标记 / 推广主链接的信息流卡片被隐藏（feed 分类），普通卡不隐藏', !!synthFeed && synthFeed.adHidden && synthFeed.ownerAdHidden && synthFeed.normalHidden === false, synthFeed);

    // ---- v0.3.5：B 站新首页（laputa-home）广告卡：没有 bili-video-card__info--ad 专用 class ----
    // 按 2026-12 实测的新首页模板合成：广告卡「广告」角标 = .bili-video-card__stats 的直接子元素 span.bili-video-card__stats--text；
    // 普通卡同一位置是 span.bili-video-card__stats__duration，播放/弹幕数字嵌在 .bili-video-card__stats--left > .bili-video-card__stats--item 里。
    await home.evaluate(`(() => {
      const host = document.querySelector('.container.is-version8, .feed2, main') || document.body;
      const mk = (id, html) => { const d = document.createElement('div'); d.className = 'bili-feed-card'; d.id = id; d.innerHTML = html; host.appendChild(d); };
      // 1) 新首页普通广告卡（豆包那种）：广告角标 + 广告推荐语 + 广告主链接 disable-hover
      mk('bf-test-newad', '<div class="bili-video-card" style="--cover-radio:56.25%;"><a class="bili-video-card__image--link" href="https://www.bilibili.com/opus/1001" target="_blank"><div class="bili-video-card__image"><div class="bili-video-card__image--wrap"></div><div class="bili-video-card__mask"><div class="bili-video-card__stats"><div class="bili-video-card__stats--left"></div><span class="bili-video-card__stats--text">广告</span></div></div></div></a><div class="bili-video-card__info"><h3 class="bili-video-card__info--tit" title="您好，您的豆包 AI Agent 已上线，请查收"><a href="https://www.bilibili.com/opus/1001" target="_blank">您好，您的豆包 AI Agent 已上线，请查收</a></h3><div class="bili-video-card__info--bottom"><div class="bili-video-card__info--rcmd-text">豆包</div><a class="bili-video-card__info--owner disable-hover" href="//space.bilibili.com/0" target="_blank"><span class="bili-video-card__info--author" title="豆包">豆包</span></a></div></div></div>');
      // 2) 新首页创作推广（小火箭）广告卡：stats 的直接子元素是 .bili-video-card__stats--icon
      mk('bf-test-newad-rocket', '<div class="bili-video-card"><a class="bili-video-card__image--link" href="https://www.bilibili.com/opus/1002"><div class="bili-video-card__image"><div class="bili-video-card__mask"><div class="bili-video-card__stats"><div class="bili-video-card__stats--left"><span class="bili-video-card__stats--item"><span class="bili-video-card__stats--text">12.3万</span></span></div><svg class="bili-video-card__stats--icon"></svg></div></div></div></a><div class="bili-video-card__info"><h3 class="bili-video-card__info--tit"><a href="https://www.bilibili.com/opus/1002">小火箭推广卡</a></h3><a class="bili-video-card__info--owner" href="//space.bilibili.com/6846030"><span class="bili-video-card__info--author">某UP</span></a></div></div>');
      // 3) 只有广告推荐语 rcmd-text 的广告卡（没有角标 / disable-hover 时的兜底标记）
      mk('bf-test-newad-rcmd', '<div class="bili-video-card"><div class="bili-video-card__info"><span class="bili-video-card__info--rcmd-text">广告推荐语</span><h3 class="bili-video-card__info--tit"><a href="https://www.bilibili.com/opus/1003">广告推荐语卡</a></h3><a class="bili-video-card__info--owner" href="//space.bilibili.com/6846030"><span class="bili-video-card__info--author">某UP</span></a></div></div>');
      // 4) 新首页普通卡（同模板，不应隐藏）：stats 直接子元素是 duration，数字在 stats--left > stats--item 里
      mk('bf-test-newnormal', '<div class="bili-video-card" style="--cover-radio:56.25%;"><a class="bili-video-card__image--link" href="//www.bilibili.com/video/BV1newnormal"><div class="bili-video-card__image"><div class="bili-video-card__image--wrap"></div><div class="bili-video-card__mask"><div class="bili-video-card__stats"><div class="bili-video-card__stats--left"><span class="bili-video-card__stats--item"><span class="bili-video-card__stats--text">74.8万</span></span><span class="bili-video-card__stats--item"><span class="bili-video-card__stats--text">1414</span></span></div><span class="bili-video-card__stats__duration">02:13</span></div></div></div></a><div class="bili-video-card__info"><h3 class="bili-video-card__info--tit" title="普通视频卡"><a href="//www.bilibili.com/video/BV1newnormal">普通视频卡</a></h3><div class="bili-video-card__info--bottom"><a class="bili-video-card__info--owner" href="//space.bilibili.com/6846030"><span class="bili-video-card__info--author">某UP</span></a></div></div></div>');
      // 5) 没被 .bili-feed-card / .feed-card 包住的新首页广告卡（走 .bili-video-card:has(...) 兜底规则）
      const d = document.createElement('div');
      d.className = 'bili-video-card'; d.id = 'bf-test-newad-nowrap';
      d.innerHTML = '<div class="bili-video-card__image"><div class="bili-video-card__mask"><div class="bili-video-card__stats"><div class="bili-video-card__stats--left"></div><span class="bili-video-card__stats--text">广告</span></div></div></div><h3 class="bili-video-card__info--tit"><a href="https://www.bilibili.com/opus/1004">未包卡片的广告</a></h3>';
      host.appendChild(d);
      return true;
    })()`);
    const synthNewHome = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const $ = (id) => document.getElementById(id);
        const ad = $('bf-test-newad'), rocket = $('bf-test-newad-rocket'), rcmd = $('bf-test-newad-rcmd'), normal = $('bf-test-newnormal'), nowrap = $('bf-test-newad-nowrap');
        if (!ad || !rocket || !rcmd || !normal || !nowrap) return null;
        const isHidden = (el) => getComputedStyle(el).display === 'none';
        if (!isHidden(ad) || !isHidden(rocket) || !isHidden(rcmd) || !isHidden(nowrap)) return null;
        // CSS 规则是同步生效的；再等一轮 DOM 逻辑扫描把归属标记（data-bfa-ad-cat=feed）打上
        if (ad.dataset.bfaAdCat !== 'feed' || rocket.dataset.bfaAdCat !== 'feed' || rcmd.dataset.bfaAdCat !== 'feed' || nowrap.dataset.bfaAdCat !== 'feed') return null;
        return {
          adHidden: isHidden(ad), adCat: ad.dataset.bfaAdCat || '', adJs: ad.classList.contains('bfa-hidden'),
          rocketHidden: isHidden(rocket), rocketCat: rocket.dataset.bfaAdCat || '',
          rcmdHidden: isHidden(rcmd), rcmdCat: rcmd.dataset.bfaAdCat || '',
          nowrapHidden: isHidden(nowrap), nowrapCat: nowrap.dataset.bfaAdCat || '',
          normalHidden: isHidden(normal) || normal.classList.contains('bfa-hidden'),
          normalDisplay: getComputedStyle(normal).display,
          normalDurShown: !!normal.querySelector('.bili-video-card__stats__duration'),
        };
      })()`);
      return r;
    }, 8000, 350);
    check('新首页广告卡（广告角标 stats--text / 小火箭 stats--icon / 广告推荐语 rcmd-text / 未包卡片兜底）被隐藏，新首页普通卡（时长 stats__duration）不隐藏',
      !!synthNewHome && synthNewHome.adHidden && synthNewHome.rocketHidden && synthNewHome.rcmdHidden && synthNewHome.nowrapHidden &&
      synthNewHome.adCat === 'feed' && synthNewHome.rocketCat === 'feed' && synthNewHome.rcmdCat === 'feed' && synthNewHome.nowrapCat === 'feed' &&
      synthNewHome.normalHidden === false && synthNewHome.normalDurShown === true,
      synthNewHome);

    // ---- v0.3.0：ABP 风格外观过滤规则（纯 CSS 注入，不靠 .bfa-hidden）----
    // 合成一个只被内置规则 bilibili.com##.bili-dyn-ads 命中的元素（JS 的 DOM 逻辑不认识它）和一个给自定义规则/拾取器用的元素
    await home.evaluate(`(() => {
      const mk = (id, cls, top) => {
        const d = document.createElement('div');
        d.id = id; d.className = cls; d.textContent = id;
        d.style.cssText = 'position:fixed;left:20px;top:' + top + ';width:200px;height:36px;z-index:2147482000;background:#eef;color:#333;font:12px/36px sans-serif;';
        document.body.appendChild(d);
      };
      mk('bf-test-dyn-ads', 'bili-dyn-ads', '42%');
      mk('e2e-custom-ad', 'e2e-custom-ad-box', '48%');
      return true;
    })()`);
    const cssBuiltin = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const el = document.getElementById('bf-test-dyn-ads');
        const st = document.getElementById('bfa-adblock-style');
        if (!el || !st) return null;
        const hidden = getComputedStyle(el).display === 'none';
        if (!hidden) return null;
        return { hidden, jsMarked: el.classList.contains('bfa-hidden'), styleEl: !!st, ruleInCss: (st.textContent || '').includes('.bili-dyn-ads { display: none !important; }') };
      })()`);
      return r;
    }, 6000, 300);
    check('内置 CSS 规则生效：.bili-dyn-ads 由注入的 <style id="bfa-adblock-style"> 隐藏（无 .bfa-hidden 标记，纯规则引擎）', !!cssBuiltin && cssBuiltin.hidden && cssBuiltin.jsMarked === false && cssBuiltin.ruleInCss === true, cssBuiltin);

    // 只关「信息流广告」分类：合成广告卡恢复，浮窗广告仍隐藏
    await popup.evaluate(`document.getElementById('adsFeedToggle').click()`);
    const feedOff = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const ad = document.getElementById('bf-test-adcard');
        if (!ad || ad.classList.contains('bfa-hidden')) return null;
        const dyn = document.getElementById('bf-test-dyn-ads');
        const swipe = document.getElementById('bf-test-swipe');
        const st = document.getElementById('bfa-adblock-style');
        return {
          restored: true,
          floatStillHidden: document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="float"]').length,
          cssAdVisible: !!dyn && getComputedStyle(dyn).display !== 'none',
          swipeVisible: !!swipe && getComputedStyle(swipe).display !== 'none',
          cssRuleLeft: !!st && (st.textContent || '').includes('.bili-dyn-ads'),
        };
      })()`);
      return r;
    }, 6000, 300);
    check('关闭「信息流广告」分类：信息流广告恢复显示（DOM 逻辑与 CSS 规则都撤掉，首页大屏轮播规则也一并撤掉），浮窗广告仍保持隐藏', !!feedOff && feedOff.restored && feedOff.floatStillHidden >= 1 && feedOff.cssAdVisible === true && feedOff.swipeVisible === true && feedOff.cssRuleLeft === false, feedOff);
    await popup.evaluate(`document.getElementById('adsFeedToggle').click()`);
    const feedOnAgain = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const ad = document.getElementById('bf-test-adcard');
        const dyn = document.getElementById('bf-test-dyn-ads');
        const swipe = document.getElementById('bf-test-swipe');
        if (!ad || !ad.classList.contains('bfa-hidden') || ad.dataset.bfaAdCat !== 'feed') return null;
        if (!dyn || getComputedStyle(dyn).display !== 'none') return null;
        if (!swipe || getComputedStyle(swipe).display !== 'none') return null;
        return { cardBack: true, cssAdHidden: true, swipeHidden: true };
      })()`);
      return r;
    }, 6000, 300);
    check('重新打开「信息流广告」分类：合成广告卡与 CSS 规则隐藏的 .bili-dyn-ads / .recommended-swipe 再次被隐藏', !!feedOnAgain && feedOnAgain.cardBack && feedOnAgain.cssAdHidden && feedOnAgain.swipeHidden, feedOnAgain);

    // 关总开关：全部广告恢复；再开：全部重新隐藏
    await popup.evaluate(`document.getElementById('adblockToggle').click()`);
    const allRestored = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const left = document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat]').length;
        const stillOwned = document.querySelectorAll('[data-bfa-ad-owned="1"]').length;
        const dyn = document.getElementById('bf-test-dyn-ads');
        const styleGone = !document.getElementById('bfa-adblock-style');
        const dynVisible = !!dyn && getComputedStyle(dyn).display !== 'none';
        return left === 0 && stillOwned === 0 && styleGone && dynVisible ? { left, stillOwned, styleGone, dynVisible } : null;
      })()`);
      return r;
    }, 6000, 300);
    check('关闭广告拦截总开关：首页所有广告元素恢复显示并清掉隐藏标记，注入的 <style> 规则表也被移除', !!allRestored, allRestored);

    await popup.evaluate(`document.getElementById('adblockToggle').click()`);
    const allBack = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const floatN = document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="float"]').length;
        const ad = document.getElementById('bf-test-adcard');
        const dyn = document.getElementById('bf-test-dyn-ads');
        const styleBack = !!document.getElementById('bfa-adblock-style');
        const dynHidden = !!dyn && getComputedStyle(dyn).display === 'none';
        return floatN >= 1 && ad && ad.classList.contains('bfa-hidden') && ad.dataset.bfaAdCat === 'feed' && styleBack && dynHidden ? { floatN, styleBack, dynHidden } : null;
      })()`);
      return r;
    }, 6000, 300);
    check('重新打开广告拦截总开关：浮窗与信息流广告重新被隐藏，CSS 规则表重新注入', !!allBack, allBack);

    log('\n[2.5] 总开关：右上角图标关闭整个插件 → 页面全部还原；再次点击 → 恢复屏蔽');
    const masterOff = await popup.evaluate(`(async () => {
      document.getElementById('masterToggle').click();
      await new Promise(r => setTimeout(r, 750));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      const app = document.querySelector('.app');
      const b = document.getElementById('masterToggle');
      return {
        enabled: cfg.enabled, keepOthers: cfg.adblock === true && cfg.adsFeed === true && cfg.adsFloat === true,
        aria: b.getAttribute('aria-checked'), title: b.title, label: b.getAttribute('aria-label'),
        appOff: app.classList.contains('is-off'),
        mainNone: getComputedStyle(document.querySelector('.main')).pointerEvents === 'none',
        sub: document.getElementById('headerSub').textContent,
        stats: document.getElementById('pageStats').textContent,
      };
    })()`);
    check('点右上角总开关关闭：enabled=false（其余开关原样保留），图标变灰、面板置灰不可操作，副标题与统计都提示已关闭',
      masterOff.enabled === false && masterOff.keepOthers === true && masterOff.aria === 'false' && /启用/.test(masterOff.title) &&
      masterOff.appOff === true && masterOff.mainNone === true && /已关闭/.test(masterOff.sub) && /已关闭/.test(masterOff.stats),
      masterOff);
    await fitPopupHeight(popup);
    await popup.screenshot(path.join(OUT, 'popup-adblock-off.png'));
    await popup.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 1000, deviceScaleFactor: 2, mobile: false });

    const homeOff = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const hiddenLeft = document.querySelectorAll('.bfa-hidden').length;
        const adOwnedLeft = document.querySelectorAll('[data-bfa-ad-owned="1"]').length;
        const ownedLeft = document.querySelectorAll('[data-bfa-owned="1"]').length;
        const styleGone = !document.getElementById('bfa-adblock-style');
        return hiddenLeft === 0 && adOwnedLeft === 0 && ownedLeft === 0 && styleGone ? { hiddenLeft, adOwnedLeft, ownedLeft, styleGone } : null;
      })()`);
    }, 6000, 300);
    check('总开关关闭后首页全部还原：视频卡 / 广告的 .bfa-hidden 与归属标记全部撤掉，注入的 <style> 规则表移除', !!homeOff, homeOff);

    const homeStatsOff = await waitFor(async () => {
      const r = await popup.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => (x.url || '').includes('www.bilibili.com') && !(x.url || '').includes('/video/'));
        if (!t) return null;
        try { return await chrome.tabs.sendMessage(t.id, { type: 'bf:getStats' }); } catch (e) { return null; }
      })()`);
      return r && r.blocked === 0 && r.ads === 0 ? r : null;
    }, 6000, 300);
    const pickerWhenOff = await popup.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => (x.url || '').includes('www.bilibili.com') && !(x.url || '').includes('/video/'));
      try { return await chrome.tabs.sendMessage(t.id, { type: 'bf:pickerStart' }); } catch (e) { return { err: String(e) }; }
    })()`);
    check('总开关关闭后本页统计归零（blocked=0、ads=0），元素拾取器也拒绝启动', !!homeStatsOff && homeStatsOff.blocked === 0 && homeStatsOff.ads === 0 && !!pickerWhenOff && pickerWhenOff.ok === false && pickerWhenOff.disabled === true, { homeStatsOff, pickerWhenOff });

    const masterOn = await popup.evaluate(`(async () => {
      document.getElementById('masterToggle').click();
      await new Promise(r => setTimeout(r, 450));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      const app = document.querySelector('.app');
      const b = document.getElementById('masterToggle');
      return {
        enabled: cfg.enabled, aria: b.getAttribute('aria-checked'), appOff: app.classList.contains('is-off'),
        mainPointer: getComputedStyle(document.querySelector('.main')).pointerEvents,
        sub: document.getElementById('headerSub').textContent,
      };
    })()`);
    check('再点总开关重新开启：enabled=true，图标恢复高亮，面板恢复可操作，副标题恢复',
      masterOn.enabled === true && masterOn.aria === 'true' && masterOn.appOff === false && masterOn.mainPointer !== 'none' && /本地隐藏/.test(masterOn.sub), masterOn);

    const homeBackOn = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const ad = document.getElementById('bf-test-adcard');
        const dyn = document.getElementById('bf-test-dyn-ads');
        const styleBack = !!document.getElementById('bfa-adblock-style');
        const adHidden = !!ad && ad.classList.contains('bfa-hidden') && ad.dataset.bfaAdCat === 'feed';
        const dynHidden = !!dyn && getComputedStyle(dyn).display === 'none';
        return adHidden && dynHidden && styleBack ? { adHidden, dynHidden, styleBack } : null;
      })()`);
    }, 6000, 300);
    check('重新开启后首页恢复屏蔽：合成广告卡与 .bili-dyn-ads 再次被隐藏，CSS 规则表重新注入', !!homeBackOn, homeBackOn);

    log('\n[3.1] 自定义规则后台能力（弹窗界面已隐藏，但 customAdRules 配置 + 规则引擎仍生效）');
    // 直接写 storage 里的 customAdRules：验证「后台改配置 → 内容脚本注入 CSS」这条链路仍然通
    await popup.evaluate(`(async () => {
      const key = 'bf_config_v1';
      const cfg = (await chrome.storage.local.get(key))[key] || {};
      cfg.customAdRules = 'bilibili.com##.e2e-custom-ad-box';
      await chrome.storage.local.set({ [key]: cfg });
      return true;
    })()`);
    const customApplied = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const el = document.getElementById('e2e-custom-ad');
        const st = document.getElementById('bfa-adblock-style');
        if (!el || !st) return null;
        if (getComputedStyle(el).display !== 'none') return null;
        return { hidden: true, ruleInCss: (st.textContent || '').includes('.e2e-custom-ad-box { display: none !important; }'), jsMarked: el.classList.contains('bfa-hidden') };
      })()`);
    }, 6000, 300);
    check('后台写入 customAdRules 后立即生效：首页 .e2e-custom-ad-box 元素被注入的 CSS 隐藏（不是 JS 标 .bfa-hidden，不依赖弹窗输入框）', !!customApplied && customApplied.hidden && customApplied.ruleInCss && customApplied.jsMarked === false, customApplied);

    // 清空自定义规则（后台写回空串）：元素恢复显示（也为后面的拾取器测试让路）
    await popup.evaluate(`(async () => {
      const key = 'bf_config_v1';
      const cfg = (await chrome.storage.local.get(key))[key] || {};
      cfg.customAdRules = '';
      await chrome.storage.local.set({ [key]: cfg });
      return true;
    })()`);
    const ruleCleared = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const a = document.getElementById('e2e-custom-ad');
        const b = document.getElementById('bf-test-dyn-ads');
        return a && b && getComputedStyle(a).display !== 'none' && getComputedStyle(b).display === 'none' ? { aVisible: true, builtinStillHidden: true } : null;
      })()`);
    }, 6000, 300);
    const clearedCfg = await popup.evaluate(`(async () => (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'].customAdRules)()`);
    check('后台清空自定义规则：自定义元素恢复显示，内置 CSS 规则仍生效', !!ruleCleared && clearedCfg === '' && ruleCleared.aVisible && ruleCleared.builtinStillHidden, { clearedCfg, ruleCleared });

    log('\n[3.2] 元素拾取器（后台能力保留：弹窗无按钮，直接向内容脚本发 bf:pickerStart → 点选页面元素 → 自动生成规则写入 customAdRules）');
    const homeTabId = await popup.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => (x.url || '').includes('www.bilibili.com') && !(x.url || '').includes('/video/'));
      return t ? t.id : null;
    })()`);
    // 当前标签页是首页 → 从扩展侧给内容脚本发 bf:pickerStart 消息，走「扩展 → 当前标签页 → 内容脚本」的真实路径
    const pickerStartRes = await popup.evaluate(`(async () => {
      try { return await chrome.tabs.sendMessage(${Number(homeTabId)}, { type: 'bf:pickerStart' }); }
      catch (e) { return { ok: false, err: String(e) }; }
    })()`);
    const pickerStarted = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const o = document.getElementById('bfa-picker');
        if (!o) return null;
        const bar = o.querySelector('.bfa-pk-bar');
        return { ok: true, bar: bar ? bar.textContent : '' };
      })()`);
      return r;
    }, 4000, 250);
    check('后台 bf:pickerStart 消息把当前 B 站标签页切到拾取模式（返回 ok，出现顶部提示条）', !!pickerStartRes && pickerStartRes.ok === true && !!pickerStarted && pickerStarted.ok && /点击要隐藏的元素/.test(pickerStarted.bar), { pickerStartRes, pickerStarted });

    const pickHover = await home.evaluate(`(() => {
      const overlay = document.getElementById('bfa-picker');
      if (!overlay) return { hasOverlay: false };
      const bar = overlay.querySelector('.bfa-pk-bar');
      const el = document.getElementById('e2e-custom-ad');
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      window.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true, cancelable: true }));
      const box = overlay.querySelector('.bfa-pk-box');
      const tip = overlay.querySelector('.bfa-pk-tip');
      return { hasOverlay: true, bar: bar ? bar.textContent : '', boxHidden: box ? box.hidden : null, boxW: box ? parseFloat(box.style.width) : 0, tip: tip ? tip.textContent : '', pointHit: (document.elementFromPoint(x, y) || {}).id || '' };
    })()`);
    check('拾取器出现：顶部提示条 + 悬浮高亮框 + 显示生成的选择器 #e2e-custom-ad（遮罩不挡鼠标命中）', pickHover.hasOverlay && /点击要隐藏的元素/.test(pickHover.bar) && pickHover.boxHidden === false && pickHover.boxW >= 100 && pickHover.tip.includes('#e2e-custom-ad') && pickHover.pointHit === 'e2e-custom-ad', pickHover);
    await home.screenshot(path.join(OUT, 'picker-adblock.png'));

    const pickClick = await home.evaluate(`(() => {
      const el = document.getElementById('e2e-custom-ad');
      const r = el.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2);
      const y = Math.round(r.top + r.height / 2);
      const ev = new MouseEvent('click', { clientX: x, clientY: y, bubbles: true, cancelable: true });
      window.dispatchEvent(ev);
      return { overlayGone: !document.getElementById('bfa-picker'), prevented: ev.defaultPrevented };
    })()`);
    check('点击元素：拾取器退出、页面点击被拦截（不触发页面跳转）', pickClick.overlayGone === true && pickClick.prevented === true, pickClick);

    const pickSaved = await waitFor(async () => {
      const r = await popup.evaluate(`(async () => {
        const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
        if (!cfg.customAdRules.includes('bilibili.com###e2e-custom-ad')) return null;
        return { rules: cfg.customAdRules, customUi: !!document.getElementById('customRules') };
      })()`);
      return r;
    }, 6000, 300);
    check('拾取结果写入 customAdRules 配置：bilibili.com###e2e-custom-ad（弹窗仍不显示自定义规则界面）', !!pickSaved && pickSaved.rules === 'bilibili.com###e2e-custom-ad' && pickSaved.customUi === false, pickSaved);
    const pickCssApplied = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const el = document.getElementById('e2e-custom-ad');
        const st = document.getElementById('bfa-adblock-style');
        if (!el || !st) return null;
        return getComputedStyle(el).display === 'none' && (st.textContent || '').includes('#e2e-custom-ad { display: none !important; }') ? { hidden: true } : null;
      })()`);
    }, 6000, 300);
    check('拾取生成的规则立即生效：被点选的 #e2e-custom-ad 由注入的 CSS 隐藏', !!pickCssApplied && pickCssApplied.hidden === true, pickCssApplied);

    const pickToast = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const toast = document.getElementById('bfa-picker-toast');
        return toast && toast.textContent.includes('bilibili.com###e2e-custom-ad') ? { text: toast.textContent } : null;
      })()`);
    }, 4000, 250);
    check('页面底部出现提示气泡：已隐藏该元素，规则已加入「自定义规则」', !!pickToast && pickToast.text.includes('已隐藏该元素'), pickToast);

    // Esc 取消拾取
    await popup.evaluate(`chrome.tabs.sendMessage(${Number(homeTabId)}, { type: 'bf:pickerStart' })`);
    await sleep(350);
    const beforeEsc = await home.evaluate(`!!document.getElementById('bfa-picker')`);
    const escRes = await home.evaluate(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return { overlayGone: !document.getElementById('bfa-picker') };
    })()`);
    check('拾取器按 Esc 取消：遮罩移除，不新增规则', beforeEsc === true && escRes.overlayGone === true, { beforeEsc, escRes });

    // 清空自定义规则（后台写回空串）：两个元素都恢复显示
    await popup.evaluate(`(async () => {
      const key = 'bf_config_v1';
      const cfg = (await chrome.storage.local.get(key))[key] || {};
      cfg.customAdRules = '';
      await chrome.storage.local.set({ [key]: cfg });
      return true;
    })()`);
    const customCleared = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const a = document.getElementById('e2e-custom-ad');
        const b = document.getElementById('bf-test-dyn-ads');
        return a && b && getComputedStyle(a).display !== 'none' && getComputedStyle(b).display === 'none' ? { aVisible: true, builtinStillHidden: true } : null;
      })()`);
    }, 6000, 300);
    const clearedCfg2 = await popup.evaluate(`(async () => (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'].customAdRules)()`);
    check('拾取完成后后台清空 customAdRules：元素恢复显示，内置 CSS 规则仍生效', !!customCleared && clearedCfg2 === '' && customCleared.aVisible && customCleared.builtinStillHidden, { clearedCfg2, customCleared });

    // 清理合成节点 + 读取本页统计（ads > 0）
    await home.evaluate(`['bf-test-adcard','bf-test-ownerad','bf-test-normalcard','bf-test-newad','bf-test-newad-rocket','bf-test-newad-rcmd','bf-test-newnormal','bf-test-newad-nowrap','bf-test-dyn-ads','e2e-custom-ad','bf-test-swipe'].forEach((id) => { const el = document.getElementById(id); if (el) el.remove(); }); true`);
    const homeStats = await waitFor(async () => {
      const r = await popup.evaluate(`(async () => {
        const tabs = await chrome.tabs.query({});
        const t = tabs.find((x) => (x.url || '').includes('www.bilibili.com') && !(x.url || '').includes('/video/'));
        if (!t) return null;
        try { const s = await chrome.tabs.sendMessage(t.id, { type: 'bf:getStats' }); return s && typeof s.total === 'number' && typeof s.ads === 'number' ? s : null; } catch (e) { return null; }
      })()`);
      return r && r.ads >= 1 ? r : null;
    }, 6000, 400);
    check('本页统计包含广告数量（ads ≥ 1）且视频统计字段仍在', !!homeStats && homeStats.ads >= 1 && typeof homeStats.blocked === 'number' && typeof homeStats.total === 'number', homeStats);

    log('\n[4] 播放页：右侧推广卡 / 广告位 / 活动条');
    const watchTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/video/BV1KkSszsEto/`, 'PUT');
    const watch = new CDP(watchTarget.webSocketDebuggerUrl, 'watch');
    await watch.open();
    await watch.send('Runtime.enable');
    await watch.send('Page.enable');
    await watch.send('Page.bringToFront');

    const watchAds = await waitFor(async () => {
      const r = await watch.evaluate(`(() => {
        const sels = ['#slide_ad', '.ad-report', '.video-page-game-card-small', '.activity-m-v1', '.video-page-special-card-small', '.video-card-ad-small', '.strip-ad-stock'];
        const found = {}; let total = 0; let hidden = 0; const missed = [];
        for (const s of sels) {
          const els = [...document.querySelectorAll(s)];
          if (!els.length) continue;
          found[s] = els.length;
          for (const el of els) {
            total += 1;
            const target = el.matches('.activity-m-v1') ? (el.closest('.video-resource-list__item') || el) : el;
            const marked = target.classList.contains('bfa-hidden') ? target : target.closest('.bfa-hidden[data-bfa-ad-cat="watch"]');
            if (marked) hidden += 1;
            else missed.push(s);
          }
        }
        return { total, hidden, found, missed: [...new Set(missed)].slice(0, 5) };
      })()`);
      return r && r.total >= 2 && r.hidden === r.total ? r : null;
    }, 32000, 600);
    check('播放页找到的广告位全部被隐藏（#slide_ad / .ad-report / 游戏推广卡 / 活动卡 等，watch 分类）', !!watchAds && watchAds.total >= 2 && watchAds.hidden === watchAds.total, watchAds);

    // 右侧推荐列表加载较慢（与广告位加载不同步）：等它出现再判断是否被误伤
    const rightReady = await waitFor(async () => {
      const n = await watch.evaluate(`document.querySelectorAll('.video-page-card-small').length`);
      return n > 0 ? n : 0;
    }, 20000, 600);
    const watchNormal = await watch.evaluate(`(() => {
      const cards = [...document.querySelectorAll('.video-page-card-small')];
      return {
        rightCards: cards.length,
        rightHidden: cards.filter((el) => el.classList.contains('bfa-hidden')).length,
        rightCssHidden: cards.filter((el) => getComputedStyle(el).display === 'none').length,
      };
    })()`);
    check('播放页右侧普通推荐卡片没有被误伤（DOM 逻辑与 CSS 规则都没有藏它）', rightReady > 0 && watchNormal.rightCards > 0 && watchNormal.rightHidden === 0 && watchNormal.rightCssHidden === 0, watchNormal);
    // v0.4.1：视频下方推广横幅（.video-resource-list > .video-resource-list__item > a.promo-banner）
    // 由内置 watch 规则整条隐藏（外层 .video-resource-list 带 margin:24px 0，只藏 a 会留下空白）；普通资源列表项不误伤
    const promoCheck = await watch.evaluate(`(() => {
      const styles = (document.getElementById('bfa-adblock-style') || {}).textContent || '';
      const wrap = document.createElement('div');
      wrap.id = 'bf-test-promo-list';
      wrap.className = 'video-resource-list';
      wrap.style.cssText = 'display:flex;margin:24px 0;';
      wrap.innerHTML = '<div class="video-resource-list__item"><a href="https://www.huasheng.cn/studio/?jumpfrom=player" class="promo-banner" id="bf-test-promo-banner"><div class="video-resource-card"><div class="video-resource-card__title">花生Pro也能做同款</div></div></a></div>';
      document.body.appendChild(wrap);
      const control = document.createElement('div');
      control.id = 'bf-test-resource-list-ctrl';
      control.className = 'video-resource-list';
      control.style.cssText = 'display:flex;margin:24px 0;';
      control.innerHTML = '<div class="video-resource-list__item"><div class="video-resource-card">普通资源项</div></div>';
      document.body.appendChild(control);
      const r = {
        wrapDisplay: getComputedStyle(wrap).display,
        bannerDisplay: getComputedStyle(document.getElementById('bf-test-promo-banner')).display,
        controlDisplay: getComputedStyle(control).display,
        ruleInCss: styles.includes('.promo-banner { display: none !important; }') && styles.includes('.video-resource-list:has(.promo-banner) { display: none !important; }'),
      };
      wrap.remove();
      control.remove();
      return r;
    })()`);
    check('播放页视频下方推广横幅（.promo-banner）：内置 CSS 规则整条隐藏外层 .video-resource-list，普通资源列表项不误伤', promoCheck.ruleInCss && promoCheck.wrapDisplay === 'none' && promoCheck.bannerDisplay === 'none' && promoCheck.controlDisplay !== 'none', promoCheck);
    await sleep(600);
    await watch.screenshot(path.join(OUT, 'watch-adblock.png'));

    // 只关「播放页广告」分类：播放页广告恢复、首页浮窗仍隐藏
    await popup.evaluate(`document.getElementById('adsWatchToggle').click()`);
    const watchRestored = await waitFor(async () => {
      const r = await watch.evaluate(`(() => {
        const left = document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="watch"]').length;
        const slide = document.querySelector('#slide_ad');
        const styles = (document.getElementById('bfa-adblock-style') || {}).textContent || '';
        return left === 0 && slide && !slide.classList.contains('bfa-hidden') && !styles.includes('.promo-banner') ? { left, slideVisible: true, promoRuleOff: true } : null;
      })()`);
      const homeFloat = await home.evaluate(`document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="float"]').length`);
      return r && homeFloat >= 1 ? Object.assign(r, { homeFloat }) : null;
    }, 6000, 350);
    check('关闭「播放页广告」分类：播放页广告恢复显示，首页浮窗仍隐藏', !!watchRestored, watchRestored);
    await popup.evaluate(`document.getElementById('adsWatchToggle').click()`);
    const watchHiddenAgain = await waitFor(async () => {
      return await watch.evaluate(`(() => { const s = document.querySelector('#slide_ad'); const styles = (document.getElementById('bfa-adblock-style') || {}).textContent || ''; return s && s.classList.contains('bfa-hidden') && s.dataset.bfaAdCat === 'watch' && styles.includes('.video-resource-list:has(.promo-banner)') ? { back: true, promoRuleBack: true } : null; })()`);
    }, 6000, 350);
    check('重新打开「播放页广告」分类：播放页广告重新隐藏', !!watchHiddenAgain, watchHiddenAgain);

    log('\n[5] 搜索页：信息流广告卡（.video-list 子格）');
    const searchTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://search.bilibili.com/all?keyword=%E5%8E%9F%E7%A5%9E`, 'PUT');
    const search = new CDP(searchTarget.webSocketDebuggerUrl, 'search');
    await search.open();
    await search.send('Runtime.enable');
    await search.send('Page.enable');
    await search.send('Page.bringToFront');
    const searchReady = await waitFor(async () => {
      const n = await search.evaluate(`document.querySelectorAll('.video-list-item, .video-list .bili-video-card').length`);
      return n >= 5 ? n : 0;
    }, 20000, 500);
    check('搜索页渲染出结果卡片', searchReady >= 5, searchReady);

    const searchReal = await search.evaluate(`(() => {
      const isAdUnit = (el) => {
        if (el.matches('.brand-ad-list')) return true;
        if (el.querySelector('[class*="bili-video-card__info--ad"], [class*="bili-video-card__info--creative-ad"]')) return true;
        if (el.querySelector('.bili-video-card__info--owner[href]:not([href*="space.bilibili.com"]):not([href*="cm.bilibili.com"])')) return true;
        if (el.querySelector('a[href*="cm.bilibili.com"]') && !el.querySelector('.bili-video-card__info--owner')) return true;
        return false;
      };
      const hidden = [...document.querySelectorAll('.bfa-hidden[data-bfa-ad-cat="feed"]')];
      const wrongly = hidden.filter((el) => !isAdUnit(el)).length;
      const normalHidden = document.querySelectorAll('.video-list-item.bfa-hidden').length;
      const cmOrganic = [...document.querySelectorAll('.video-list .bili-video-card')].filter((el) => el.querySelector('a[href*="cm.bilibili.com"]') && el.querySelector('.bili-video-card__info--owner')).length;
      // v0.3.0：被我们注入的 CSS 规则（按 #bfa-adblock-style 里的选择器判断命中）藏起来的也必须是广告容器
      const stEl = document.getElementById('bfa-adblock-style');
      const cssSels = stEl ? (stEl.textContent || '').split('\\n').map((l) => l.replace(/ \\{ display: none !important; \\}$/, '')).filter(Boolean) : [];
      const hiddenByUs = (el) => cssSels.some((s) => { try { return el.matches(s) || !!el.closest(s); } catch (e) { return false; } });
      const cssHidden = [...document.querySelectorAll('.video-list > div, .video-list-item')].filter((el) => hiddenByUs(el) && !el.closest('.bfa-hidden'));
      const cssHiddenWrong = cssHidden.filter((el) => !isAdUnit(el)).length;
      return { hidden: hidden.length, wrongly, normalHidden, cmOrganic, cssHidden: cssHidden.length, cssHiddenWrong, results: document.querySelectorAll('.video-list-item').length };
    })()`);
    check('搜索页实测：被隐藏的只能是广告容器（DOM 逻辑与 CSS 规则）；被 cm 包装但带 UP 主的普通结果卡不隐藏', searchReal.wrongly === 0 && searchReal.normalHidden === 0 && searchReal.cssHiddenWrong === 0, searchReal);

    // 合成搜索广告卡：.video-list 的直接子格包着带 cm 链接的 .bili-video-card（页面重渲染会冲掉合成节点，没被识别就补回去重试）
    const searchSynth = await waitFor(async () => {
      return await search.evaluate(`(() => {
        let col = document.getElementById('bf-test-search-ad');
        if (!col) {
          const list = document.querySelector('.video-list.row') || document.querySelector('.video-list');
          if (!list) return null;
          col = document.createElement('div');
          col.className = 'col_3 col_xs_1_5 col_md_2 col_xl_1_7 mb_x40';
          col.id = 'bf-test-search-ad';
          col.innerHTML = '<div class="bili-video-card"><a href="https://cm.bilibili.com/cm/api/test" class="bili-video-card__info--tit">测试搜索广告</a></div>';
          list.appendChild(col);
          return null;
        }
        if (!col.classList.contains('bfa-hidden')) return null;
        return { hidden: true, cat: col.dataset.bfaAdCat || '', cardHidden: col.querySelector('.bili-video-card').classList.contains('bfa-hidden') };
      })()`);
    }, 12000, 400);
    check('搜索页合成广告卡：整个网格单元（.video-list 直接子格）被隐藏，而不是只藏内层卡片', !!searchSynth && searchSynth.cat === 'feed' && searchSynth.cardHidden === false, searchSynth);
    await search.evaluate(`(() => { const el = document.getElementById('bf-test-search-ad'); if (el) el.remove(); return true; })()`);

    log('\n[5.5] 模拟扩展重新加载：总开关「关 → 重载扩展 → 再开」后，旧孤儿的过期配置不再把新实例隐藏的广告还原（v0.3.4 修复）');
    // 1) 关总开关：首页全部还原；此时旧内容脚本自己的配置停在 enabled=false（重载后它就是按过期配置干活的孤儿）
    await popup.evaluate(`(async () => { const k = 'bf_config_v1'; const c = (await chrome.storage.local.get(k))[k] || {}; c.enabled = false; await chrome.storage.local.set({ [k]: c }); return true; })()`);
    const offBeforeReload = await waitFor(async () => {
      const r = await home.evaluate(`(() => ({ hidden: document.querySelectorAll('.bfa-hidden').length, owned: document.querySelectorAll('[data-bfa-ad-owned="1"], [data-bfa-owned="1"]').length, style: !!document.getElementById('bfa-adblock-style') }))()`);
      return r.hidden === 0 && r.owned === 0 && r.style === false ? r : null;
    }, 8000, 350);
    check('重载前：总开关关闭，首页全部还原（旧实例的配置停在 enabled=false）', !!offBeforeReload, offBeforeReload);

    // 2) 重新加载扩展（= 扩展管理页点「重新加载」）：旧页面里的内容脚本变成孤儿（chrome.runtime.id 变 undefined）
    await Promise.race([popup.evaluate(`(() => { chrome.runtime.reload(); return true; })()`).catch(() => null), sleep(1500)]);
    popup.close();
    await sleep(2600);

    // 3) 重载后打开新弹窗：旧标签页不再响应 bf:getStats（旧实例已失效，需要补注入）
    const p2Target = await httpJson(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`, 'PUT');
    const popup2 = new CDP(p2Target.webSocketDebuggerUrl, 'popup-reloaded');
    await popup2.open();
    await popup2.send('Runtime.enable');
    await popup2.send('Page.enable');
    await sleep(900);
    const afterReloadInfo = await popup2.evaluate(`(async () => {
      const m = chrome.runtime.getManifest();
      const tabs = await chrome.tabs.query({});
      const h = tabs.find((t) => { const u = t.url || ''; return u.startsWith('https://www.bilibili.com/') && !u.includes('/video/'); });
      let responded = false;
      if (h) { try { const r = await chrome.tabs.sendMessage(h.id, { type: 'bf:getStats' }); responded = !!(r && typeof r.total === 'number'); } catch (e) {} }
      return { version: m.version, hasHome: !!h, responded };
    })()`);
    check('重载后：扩展已重新加载（v0.4.2），旧标签页里的旧内容脚本不再响应消息（确实需要弹窗补注入）', afterReloadInfo.version === '0.4.2' && afterReloadInfo.hasHome && afterReloadInfo.responded === false, afterReloadInfo);

    // 4) 首页插一张合成广告卡（重载后页面没有有效内容脚本，它先保持可见）
    await home.evaluate(`(() => {
      const host = document.querySelector('.container.is-version8, .feed2, main') || document.body;
      const d = document.createElement('div');
      d.className = 'bili-feed-card'; d.id = 'bf-test-reload-ad';
      d.innerHTML = '<div class="bili-video-card"><span class="bili-video-card__info--ad">广告</span><a href="/video/BV1reloadad" class="bili-video-card__info--tit">重载后的测试广告</a></div>';
      host.appendChild(d);
      return true;
    })()`);

    // 5) 模拟用户点右上角总开关开启：enabled=true 写入 → 弹窗 refreshStats 发现活动标签页是 B 站首页 → 自动补注入 → 隐藏广告
    const reopenStatsText = await popup2.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const cur = await chrome.tabs.getCurrent();
      const tabs = await chrome.tabs.query({});
      const h = tabs.find((t) => { const u = t.url || ''; return u.startsWith('https://www.bilibili.com/') && !u.includes('/video/'); });
      if (!h) return 'NO_HOME_TAB';
      if (cur && cur.windowId !== h.windowId) await chrome.tabs.move(cur.id, { windowId: h.windowId, index: -1 });
      await chrome.tabs.update(h.id, { active: true });
      await sleep(400);
      const k = 'bf_config_v1';
      const c = (await chrome.storage.local.get(k))[k] || {};
      c.enabled = true;
      await chrome.storage.local.set({ [k]: c });
      const start = Date.now();
      let t = '';
      while (Date.now() - start < 12000) {
        t = document.getElementById('pageStats').textContent;
        if (/已隐藏|暂无命中/.test(t) && !/刷新当前页面后生效/.test(t)) return t;
        await sleep(250);
      }
      return t;
    })()`);
    check('重载后把总开关再打开：弹窗自动补注入当前首页并显示本页统计（无需刷新）', /本页(已隐藏|暂无命中)/.test(reopenStatsText), reopenStatsText);

    const reloadAdHidden = await waitFor(async () => {
      const r = await home.evaluate(`(() => { const ad = document.getElementById('bf-test-reload-ad'); const st = document.getElementById('bfa-adblock-style'); return ad && ad.classList.contains('bfa-hidden') && ad.dataset.bfaAdCat === 'feed' && !!st ? { cat: ad.dataset.bfaAdCat, style: true } : null; })()`);
      return r;
    }, 8000, 300);
    check('补注入的新实例把合成广告卡隐藏（feed）并重新注入 <style> 规则表', !!reloadAdHidden, reloadAdHidden);

    // 6) 旧孤儿被唤醒（页面变动 / 滚动）也不许再按过期配置「整页还原」把新实例隐藏的广告撤掉
    await home.evaluate(`(() => { const d = document.createElement('div'); d.id = 'bf-reload-wake'; document.body.appendChild(d); window.scrollBy(0, 300); return true; })()`);
    await sleep(1200);
    const afterOrphanWake = await home.evaluate(`(() => { const ad = document.getElementById('bf-test-reload-ad'); const st = document.getElementById('bfa-adblock-style'); return { hidden: ad.classList.contains('bfa-hidden'), cat: ad.dataset.bfaAdCat || '', style: !!st, hiddenTotal: document.querySelectorAll('.bfa-hidden').length }; })()`);
    check('页面变动唤醒旧孤儿后：新实例隐藏的广告仍在、<style> 仍在（v0.3.4 修掉的回归）', afterOrphanWake.hidden === true && afterOrphanWake.cat === 'feed' && afterOrphanWake.style === true, afterOrphanWake);
    await home.evaluate(`(() => { const d = document.getElementById('bf-reload-wake'); if (d) d.remove(); const ad = document.getElementById('bf-test-reload-ad'); if (ad) ad.remove(); return true; })()`);

    log('\n[6] 控制台异常检查');
    const consoleTargets = [['popup', popup], ['home', home], ['watch', watch], ['search', search], ['popup-reloaded', popup2]];
    for (const [label, cdp] of consoleTargets) {
      const allErrors = cdp.consoleLogs.filter((l) => l.startsWith('error') || l.startsWith('EXCEPTION'));
      // 只统计来自扩展自身脚本（chrome-extension://<扩展 id>）的报错；B 站页面自己接口超时 / fetch 失败不算
      const errors = allErrors.filter((l) => l.includes(extId) || l.includes('chrome-extension://'));
      check(label + ' 无未捕获异常（仅统计扩展自身脚本；页面自身报错 ' + (allErrors.length - errors.length) + ' 条已忽略）', errors.length === 0, errors.slice(0, 3));
    }

    log(`\n==== 结果：PASS ${passCount} / FAIL ${failCount} ====`);
  } finally {
    for (const c of [...liveCdps]) c.close();
    // Edge 启动器进程会先退出，真实浏览器由 Browser.close 关闭，确保不残留后台进程与 WebSocket 句柄
    try {
      const v = await httpJson(`http://127.0.0.1:${PORT}/json/version`);
      if (v && v.webSocketDebuggerUrl) {
        const bws = new WebSocket(v.webSocketDebuggerUrl);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 1500);
          bws.onopen = () => { bws.send(JSON.stringify({ id: 1, method: 'Browser.close' })); };
          bws.onclose = () => { clearTimeout(t); resolve(); };
          bws.onerror = () => { clearTimeout(t); resolve(); };
        });
      }
    } catch {}
    try { proc.kill(); } catch {}
    await sleep(800);
    for (let i = 0; i < 3; i++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(400); }
    }
    try { fs.rmSync(TEST_EXT, { recursive: true, force: true }); } catch {}
  }
}

main()
  .then(() => { process.exit(failCount > 0 ? 1 : 0); })
  .catch((err) => { console.error('E2E-ADBLOCK ERROR:', err); process.exit(2); });