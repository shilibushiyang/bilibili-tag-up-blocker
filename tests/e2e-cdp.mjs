// 端到端验证脚本：在无头 Edge 中加载扩展，驱动 popup 与真实 B 站页面。
// 用法：node tests/e2e-cdp.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const OUT = path.join(__dirname, 'artifacts');
fs.mkdirSync(OUT, { recursive: true });

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const log = (...a) => console.log(...a);
let passCount = 0;
let failCount = 0;

// 把弹窗视口高度收紧到内容高度，截图不留大片空白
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
  }
  async open() {
    await new Promise((resolve, reject) => {
      this.ws.onopen = resolve;
      this.ws.onerror = (e) => reject(new Error('ws error ' + this.label));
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
    if (r.exceptionDetails) {
      throw new Error('evaluate failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result.value;
  }
  async screenshot(file, clip) {
    const params = { format: 'png' };
    if (clip) params.clip = { x: 0, y: 0, width: clip.width, height: clip.height, scale: 1 };
    const r = await this.send('Page.captureScreenshot', params);
    fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
    return file;
  }
  close() { try { this.ws.close(); } catch {} }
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
  // 生产 manifest 必须保持最小权限（真实点击扩展图标时 activeTab 已足够授权补注入）
  const prodManifest = JSON.parse(fs.readFileSync(path.join(EXT, 'manifest.json'), 'utf8'));
  check('生产 manifest：0.2.4 + storage/activeTab/scripting，不申请 host_permissions', prodManifest.version === '0.2.4' && !prodManifest.host_permissions && ['storage', 'activeTab', 'scripting'].every((p) => prodManifest.permissions.includes(p)), prodManifest.permissions);

  // 测试副本：额外声明与 content_scripts 相同的 host_permissions（等同真实点击扩展图标时 activeTab 授予的权限），
  // 让无头环境也能真实走通「弹窗用 chrome.scripting 给已打开页面补注入」的代码路径。
  const TEST_EXT = path.join(os.tmpdir(), 'bf_e2e_ext_' + Date.now());
  fs.cpSync(EXT, TEST_EXT, { recursive: true });
  const testManifest = { ...prodManifest, host_permissions: prodManifest.content_scripts[0].matches };
  fs.writeFileSync(path.join(TEST_EXT, 'manifest.json'), JSON.stringify(testManifest, null, 2));

  const profile = path.join(os.tmpdir(), 'bf_e2e_' + Date.now());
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

    // 找到我们的扩展：依次打开候选扩展的 popup 页面，用 manifest 名称确认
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
          const name = await cdp.evaluate(`(() => { try { return chrome.runtime.getManifest().name || ''; } catch (e) { return ''; } })()`);
          if (name === 'B站标签与UP主屏蔽') {
            popupTarget = target;
            extId = id;
            popup = cdp;
            break;
          }
        } catch (err) { /* 内置扩展页面可能报错，忽略 */ }
        if (!popup) {
          cdp.close();
          try { await httpJson(`http://127.0.0.1:${PORT}/json/close/${target.id}`); } catch {}
        }
      }
      if (!popup) await sleep(400);
    }
    if (!popup) throw new Error('our extension popup not found among: ' + [...tried].join(', '));
    log('extension id:', extId);
    await popup.send('Page.enable');
    await popup.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 840, deviceScaleFactor: 2, mobile: false });
    await popup.send('Page.bringToFront');
    await sleep(700);

    log('\n[1] Popup 初始状态');
    const initial = await popup.evaluate(`(async () => {
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return {
        cfg,
        chips: document.querySelectorAll('#tagChips .chip').length,
        title: document.title,
        placeholder: document.getElementById('tagInput').placeholder,
        topicChecked: document.getElementById('topicToggle').getAttribute('aria-checked'),
        promoToggleChecked: document.getElementById('promoToggle').getAttribute('aria-checked'),
        promoTitle: (document.getElementById('promoTitle') || {}).textContent || '',
        promoHasSwitch: !!document.querySelector('#promoToggle.switch[role="switch"]'),
        blueDemo: !!document.querySelector('.demo-topic .demo-topic-icon') && (document.querySelector('.demo-topic').textContent || '').includes('话题活动'),
        emptyTag: document.getElementById('tagChips').dataset.empty,
        emptyUp: document.getElementById('upChips').dataset.empty,
        allText: (document.querySelector('.app').innerText || '').replace(/\s+/g, ' '),
        allData: [...document.querySelectorAll('[data-empty]')].map(n => n.dataset.empty).join(' | '),
        manifest: chrome.runtime.getManifest(),
      };
    })()`);
    check('popup 加载且默认配置已初始化', !!initial.cfg && Array.isArray(initial.cfg.tags) && initial.cfg.tags.length === 0 && initial.cfg.blockAllTopics === false && initial.cfg.blockPromo === false && initial.cfg.blockIncentive === false, initial.cfg);
    check('标签输入框占位符为「输入标签，如：流水」', initial.placeholder === '输入标签，如：流水', initial.placeholder);
    check('蓝色话题开关默认关闭，并展示蓝色话题示例', initial.topicChecked === 'false' && initial.blueDemo, { topicChecked: initial.topicChecked, blueDemo: initial.blueDemo });
    check('分区引流卡片开关默认关闭，标题「屏蔽分区引流卡片」', initial.promoTitle === '屏蔽分区引流卡片' && initial.promoHasSwitch && initial.promoToggleChecked === 'false', { title: initial.promoTitle, checked: initial.promoToggleChecked });
    check('空态提示精简为「还没有屏蔽标签 / 还没有屏蔽 UP 主」', initial.emptyTag === '还没有屏蔽标签' && initial.emptyUp === '还没有屏蔽 UP 主', { emptyTag: initial.emptyTag, emptyUp: initial.emptyUp });
    const copyAll = initial.allText + ' ' + initial.allData;
    check('弹窗文案不点名具体游戏或活动，也没有引导点击的旧提示', !/鸣潮|原神|星穹|如「|示例|输入后点/.test(copyAll), copyAll.match(/鸣潮|原神|星穹|如「|示例|输入后点/g));
    check('版本 0.2.4 且具备 scripting 权限（用于免刷新补注入）', initial.manifest.version === '0.2.4' && ['storage', 'activeTab', 'scripting'].every((p) => initial.manifest.permissions.includes(p)), { version: initial.manifest.version, permissions: initial.manifest.permissions });

    log('\n[2] Popup 添加/删除标签与 UP');
    const addTagResult = await popup.evaluate(`(async () => {
      const inp = document.getElementById('tagInput');
      inp.value = '原神';
      document.getElementById('tagAdd').click();
      await new Promise(r => setTimeout(r, 250));
      const chips = [...document.querySelectorAll('#tagChips .chip-text')].map(n => n.textContent);
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { chips, cfg, count: document.getElementById('tagCount').textContent, inputVal: inp.value };
    })()`);
    check('点击「添加」后出现药丸标签并写入存储', addTagResult.chips.includes('原神') && addTagResult.cfg.tags.includes('原神') && addTagResult.count === '1', addTagResult);

    log('\n[2.1] 药丸标签二次编辑（点标签 → × 变 ✓）');
    const enterEdit = await popup.evaluate(`(async () => {
      const chip = [...document.querySelectorAll('#tagChips .chip')].find(c => (c.querySelector('.chip-text') || {}).textContent === '原神');
      if (chip) chip.querySelector('.chip-text').click();
      await new Promise(r => setTimeout(r, 120));
      const editing = document.querySelector('#tagChips .chip--editing');
      const inp = editing ? editing.querySelector('.chip-input') : null;
      const confirm = editing ? editing.querySelector('.chip-confirm') : null;
      return {
        hasEditing: !!editing,
        inputValue: inp ? inp.value : '',
        focused: !!inp && document.activeElement === inp,
        confirmText: confirm ? confirm.textContent : '',
        hasRemoveInEditing: editing ? !!editing.querySelector('.chip-remove') : null,
        plainRemoveCount: [...document.querySelectorAll('#tagChips .chip')].filter(c => !c.classList.contains('chip--editing') && c.querySelector('.chip-remove')).length,
      };
    })()`);
    check('点标签进入编辑：出现输入框，× 变成 ✓', enterEdit.hasEditing && enterEdit.inputValue === '原神' && enterEdit.focused && enterEdit.confirmText === '✓' && enterEdit.hasRemoveInEditing === false && enterEdit.plainRemoveCount === 0, enterEdit);
    await fitPopupHeight(popup);
    await popup.screenshot(path.join(OUT, 'popup-edit.png'));

    const editInvalid = await popup.evaluate(`(async () => {
      const inp = document.querySelector('#tagChips .chip--editing .chip-input');
      inp.value = '/[abc/';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#tagChips .chip--editing .chip-confirm').click();
      await new Promise(r => setTimeout(r, 150));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { err: document.getElementById('tagError').hidden ? '' : document.getElementById('tagError').textContent, stillEditing: !!document.querySelector('#tagChips .chip--editing'), tags: cfg.tags };
    })()`);
    check('编辑成非法正则：保留编辑态并提示错误', editInvalid.err.length > 0 && editInvalid.stillEditing && editInvalid.tags.length === 1 && editInvalid.tags[0] === '原神', editInvalid);

    const editConfirm = await popup.evaluate(`(async () => {
      const inp = document.querySelector('#tagChips .chip--editing .chip-input');
      inp.value = '流水';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#tagChips .chip--editing .chip-confirm').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { chips: [...document.querySelectorAll('#tagChips .chip-text')].map(n => n.textContent), tags: cfg.tags, editing: !!document.querySelector('#tagChips .chip--editing'), err: document.getElementById('tagError').hidden ? '' : document.getElementById('tagError').textContent };
    })()`);
    check('改成「流水」后点 ✓ 确认：标签与存储同步更新', editConfirm.chips.length === 1 && editConfirm.chips[0] === '流水' && editConfirm.tags[0] === '流水' && !editConfirm.editing && editConfirm.err === '', editConfirm);

    const editEsc = await popup.evaluate(`(async () => {
      const chip = document.querySelector('#tagChips .chip');
      chip.querySelector('.chip-text').click();
      await new Promise(r => setTimeout(r, 100));
      const inp = document.querySelector('#tagChips .chip--editing .chip-input');
      inp.value = '不要保存';
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { chips: [...document.querySelectorAll('#tagChips .chip-text')].map(n => n.textContent), tags: cfg.tags, editing: !!document.querySelector('#tagChips .chip--editing') };
    })()`);
    check('编辑中按 Esc 取消：不改动原标签', !editEsc.editing && editEsc.chips[0] === '流水' && editEsc.tags[0] === '流水', editEsc);

    const addMulti = await popup.evaluate(`(async () => {
      const inp = document.getElementById('tagInput');
      inp.value = '/创作激励|激励计划/, 游戏杂谈，流水';
      document.getElementById('tagAdd').click();
      await new Promise(r => setTimeout(r, 250));
      return {
        chips: [...document.querySelectorAll('#tagChips .chip-text')].map(n => n.textContent),
        regexChips: document.querySelectorAll('#tagChips .chip--regex').length,
        err: document.getElementById('tagError').hidden ? '' : document.getElementById('tagError').textContent
      };
    })()`);
    check('支持逗号批量添加 + 正则以整条解析 + 去重', addMulti.chips.length === 3 && addMulti.regexChips === 1 && addMulti.err === '', addMulti);

    const editDup = await popup.evaluate(`(async () => {
      const chip = [...document.querySelectorAll('#tagChips .chip')].find(c => (c.querySelector('.chip-text') || {}).textContent === '流水');
      chip.querySelector('.chip-text').click();
      await new Promise(r => setTimeout(r, 100));
      const inp = document.querySelector('#tagChips .chip--editing .chip-input');
      inp.value = '游戏杂谈';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise(r => setTimeout(r, 150));
      const err = document.getElementById('tagError');
      const out = { err: err.hidden ? '' : err.textContent, stillEditing: !!document.querySelector('#tagChips .chip--editing') };
      const cur = document.querySelector('#tagChips .chip--editing .chip-input');
      if (cur) cur.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await new Promise(r => setTimeout(r, 100));
      out.after = [...document.querySelectorAll('#tagChips .chip-text')].map(n => n.textContent);
      return out;
    })()`);
    check('编辑成已存在的标签：回车确认被拒绝并提示重复', editDup.err.includes('已在列表里') && editDup.stillEditing && editDup.after.length === 3 && editDup.after.includes('流水'), editDup);

    const badRegex = await popup.evaluate(`(async () => {
      const inp = document.getElementById('tagInput');
      inp.value = '/[abc/';
      document.getElementById('tagAdd').click();
      await new Promise(r => setTimeout(r, 250));
      return { err: document.getElementById('tagError').hidden ? '' : document.getElementById('tagError').textContent, n: document.querySelectorAll('#tagChips .chip').length };
    })()`);
    check('非法正则被拒绝并提示', badRegex.err.length > 0 && badRegex.n === 3, badRegex);

    await fitPopupHeight(popup);
    await popup.screenshot(path.join(OUT, 'popup-tags.png'));

    const upResult = await popup.evaluate(`(async () => {
      const inp = document.getElementById('upInput');
      inp.value = 'https://space.bilibili.com/6846030/?spm_id_from=333';
      document.getElementById('upAdd').click();
      await new Promise(r => setTimeout(r, 250));
      const inp2 = document.getElementById('upInput');
      inp2.value = '某测试UP主';
      document.getElementById('upAdd').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { chips: [...document.querySelectorAll('#upChips .chip')].map(n => n.textContent), uidPrefix: document.querySelectorAll('#upChips .chip-prefix').length, cfg };
    })()`);
    check('UP 支持空间链接自动转 UID + 名称', upResult.uidPrefix === 1 && upResult.chips.some((c) => c.includes('6846030')) && upResult.cfg.ups.includes('6846030') && upResult.cfg.ups.includes('某测试UP主'), upResult);

    const upEdit = await popup.evaluate(`(async () => {
      const chip = [...document.querySelectorAll('#upChips .chip')].find(c => (c.querySelector('.chip-text') || {}).textContent === '某测试UP主');
      chip.querySelector('.chip-text').click();
      await new Promise(r => setTimeout(r, 100));
      const inp = document.querySelector('#upChips .chip--editing .chip-input');
      inp.value = '某UP主改名';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#upChips .chip--editing .chip-confirm').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { chips: [...document.querySelectorAll('#upChips .chip')].map(n => n.textContent), ups: cfg.ups };
    })()`);
    check('UP 主药丸同样支持点开修改（× 变 ✓）', upEdit.ups.includes('某UP主改名') && !upEdit.ups.includes('某测试UP主') && upEdit.chips.some((c) => c.includes('某UP主改名')), upEdit);

    const toggle = await popup.evaluate(`(async () => {
      document.getElementById('incentiveToggle').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { checked: document.getElementById('incentiveToggle').getAttribute('aria-checked'), flag: cfg.blockIncentive };
    })()`);
    check('创作激励开关可打开并持久化', toggle.checked === 'true' && toggle.flag === true, toggle);

    const toggle2 = await popup.evaluate(`(async () => {
      document.getElementById('topicToggle').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { checked: document.getElementById('topicToggle').getAttribute('aria-checked'), flag: cfg.blockAllTopics };
    })()`);
    check('蓝色话题活动开关可打开并持久化', toggle2.checked === 'true' && toggle2.flag === true, toggle2);

    const toggle3 = await popup.evaluate(`(async () => {
      document.getElementById('promoToggle').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { checked: document.getElementById('promoToggle').getAttribute('aria-checked'), flag: cfg.blockPromo };
    })()`);
    check('分区引流卡片开关可打开并持久化', toggle3.checked === 'true' && toggle3.flag === true, toggle3);

    await fitPopupHeight(popup);
    await popup.screenshot(path.join(OUT, 'popup-full.png'));

    const removeOne = await popup.evaluate(`(async () => {
      const chip = [...document.querySelectorAll('#tagChips .chip')].find(c => (c.querySelector('.chip-text') || {}).textContent === '流水');
      if (chip) chip.querySelector('.chip-remove').click();
      await new Promise(r => setTimeout(r, 250));
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      return { cfg, chips: [...document.querySelectorAll('#tagChips .chip-text')].map(n => n.textContent) };
    })()`);
    check('点 × 移除标签', removeOne.cfg.tags.length === 2 && removeOne.chips.length === 2 && !removeOne.chips.includes('流水'), removeOne);

    log('\n[3] 首页推荐：按 UP 主隐藏');
    // 重置配置为空
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: false, blockAllTopics: false } }); await new Promise(r => setTimeout(r, 200)); })()`);

    const homeTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/`, 'PUT');
    const home = new CDP(homeTarget.webSocketDebuggerUrl, 'home');
    await home.open();
    await home.send('Runtime.enable');
    await home.send('Page.enable');
    await home.send('Page.bringToFront');

    const cardsReady = await waitFor(async () => {
      const n = await home.evaluate(`(() => {
        const pick = (el, sels) => { for (const s of sels) { const n = el.querySelector(s); const t = n ? ((n.textContent || '').trim() || (n.getAttribute('title') || '').trim()) : ''; if (t) return t.split('·')[0].trim(); } return ''; };
        return [...document.querySelectorAll('.feed-card')].filter(el => el.querySelector('a[href*="/video/BV"]') && pick(el, ['.bili-video-card__info--author', '.up-name'])).length;
      })()`);
      return n >= 6 ? n : 0;
    }, 25000, 500);
    check('首页渲染出带完整信息的推荐卡片', cardsReady >= 6, cardsReady);
    await sleep(1500);

    const before = await home.evaluate(`(() => {
      const pick = (el, sels) => { for (const s of sels) { const n = el.querySelector(s); const t = n ? ((n.textContent || '').trim() || (n.getAttribute('title') || '').trim()) : ''; if (t) return t.split('·')[0].trim(); } return ''; };
      const cards = [...document.querySelectorAll('.feed-card')];
      return cards.slice(0, 12).map((el, i) => {
        const a = el.querySelector('a[href*="/video/BV"]');
        const upA = el.querySelector('a[href*="space.bilibili.com/"]');
        const titleEl = el.querySelector('.bili-video-card__info--tit, p.title, h3');
        return { i, bvid: a ? (a.getAttribute('href').match(/\\/video\\/(BV[0-9A-Za-z]+)/) || [])[1] : '', uid: upA ? (upA.getAttribute('href').match(/space\\.bilibili\\.com\\/(\\d+)/) || [])[1] : '', up: pick(el, ['.bili-video-card__info--author', '.up-name', '.bili-video-card__info--owner']), title: titleEl ? (titleEl.getAttribute('title') || titleEl.textContent.trim()) : '', hidden: el.classList.contains('bf-hidden') };
      });
    })()`);
    const sample = before.find((c) => c.up && c.bvid);
    check('能读到卡片的 bvid / UP 名 / UID', !!sample, sample);
    if (!sample) throw new Error('homepage cards not ready: ' + JSON.stringify(before.slice(0, 3)));

    await popup.evaluate(`(async () => {
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      cfg.ups = ['${sample.up.replace(/'/g, "\\'")}'];
      await chrome.storage.local.set({ bf_config_v1: cfg });
    })()`);
    const upHidden = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const a = document.querySelector('a[href*="${sample.bvid}"]');
        const el = a ? a.closest('.feed-card') : null;
        if (!el || !el.classList.contains('bf-hidden')) return null;
        return { hidden: true, by: el.dataset.bfBy, reason: el.dataset.bfReason, total: document.querySelectorAll('.bf-hidden').length };
      })()`);
    }, 6000, 300);
    check('按 UP 名命中后卡片被隐藏（无需刷新）', upHidden && upHidden.hidden && upHidden.by === 'up', upHidden);

    log('\n[4] 首页推荐：按标签隐藏（按需查标签接口 + 缓存）');
    // 选一张未隐藏的卡片，查它的真实标签
    const targetCard = before.find((c) => c.bvid && c.up !== sample.up && !c.hidden);
    const tagsResp = await fetch(`https://api.bilibili.com/x/web-interface/view/detail/tag?bvid=${targetCard.bvid}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', Referer: 'https://www.bilibili.com/' },
    }).then((r) => r.json());
    const realTags = (tagsResp.data || []).map((t) => t.tag_name).filter(Boolean);
    check('取到测试卡片的真实标签', realTags.length > 0, { bvid: targetCard.bvid, realTags });
    const pickTag = realTags[0];

    await popup.evaluate(`(async () => {
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      cfg.ups = [];
      cfg.tags = [${JSON.stringify(pickTag)}];
      await chrome.storage.local.set({ bf_config_v1: cfg });
    })()`);

    const tagHidden = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const a = document.querySelector('a[href*="${targetCard.bvid}"]');
        const root = a ? (a.closest('.feed-card') || a.closest('.bili-video-card')) : null;
        if (!root || !root.classList.contains('bf-hidden')) return null;
        return { hidden: true, by: root.dataset.bfBy || '', reason: root.dataset.bfReason || '', hiddenCount: document.querySelectorAll('.bf-hidden').length };
      })()`);
    }, 15000, 500);
    check('按标签命中后卡片被隐藏', tagHidden && tagHidden.hidden && tagHidden.by === 'tag', { tagHidden, pickTag });

    const cacheInfo = await waitFor(async () => {
      const ci = await popup.evaluate(`(async () => {
        const cache = (await chrome.storage.local.get('bf_tag_cache_v1'))['bf_tag_cache_v1'] || {};
        return { keys: Object.keys(cache).length, entry: cache[${JSON.stringify(targetCard.bvid)}] || null };
      })()`);
      return ci.entry && Array.isArray(ci.entry[1]) && ci.entry[1].includes(pickTag) ? ci : null;
    }, 5000, 400);
    check('标签结果写入本地缓存（防抖后持久化）', !!cacheInfo && cacheInfo.keys > 0, cacheInfo && { keys: cacheInfo.keys, entry: cacheInfo.entry });

    log('\n[4.5] 首页推荐：蓝色话题（投稿活动）开关');
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: false, blockAllTopics: true } }); })()`);
    const topicHidden = await waitFor(async () => {
      return await home.evaluate(`(() => {
        const el = document.querySelector('.feed-card.bf-hidden[data-bf-by="topic"]');
        if (!el) return null;
        const a = el.querySelector('a[href*="/video/BV"]');
        return { by: el.dataset.bfBy, reason: el.dataset.bfReason, bvid: a ? (a.getAttribute('href').match(/\\/video\\/(BV[0-9A-Za-z]+)/) || [])[1] : '', hiddenCount: document.querySelectorAll('.feed-card.bf-hidden').length };
      })()`);
    }, 15000, 500);
    check('打开蓝色话题开关后，带活动话题的推荐视频被隐藏', !!topicHidden && topicHidden.by === 'topic' && topicHidden.reason.length > 0, topicHidden);

    log('\n[4.8] 首页推荐：分区引流卡片（课堂 / 电影 / 综艺 / 直播 角标）');
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: false, blockAllTopics: false, blockPromo: true } }); })()`);
    // 分区引流卡片穿插在推荐流中段，需要滚动加载出来
    let floorCount = 0;
    for (let i = 0; i < 8; i += 1) {
      await home.evaluate(`window.scrollTo(0, document.documentElement.scrollHeight); true`);
      await sleep(1700);
      floorCount = await home.evaluate(`document.querySelectorAll('.floor-single-card .floor-title').length`);
      if (floorCount >= 2) break;
    }
    check('首页推荐流加载出带角标的分区引流卡片', floorCount >= 2, floorCount);

    const PROMO_BADGES = ['直播', '番剧', '电影', '国创', '综艺', '课堂', '电视剧', '纪录片', '漫画'];
    const promoHidden = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const total = document.querySelectorAll('.floor-single-card .floor-title').length;
        const hidden = [...document.querySelectorAll('.floor-single-card.bf-hidden')];
        if (!hidden.length || hidden.length < total) return null;
        const badges = [...new Set(hidden.map((el) => el.dataset.bfReason || ''))];
        return { total, hidden: hidden.length, allPromo: hidden.every((el) => el.dataset.bfBy === 'promo'), badges };
      })()`);
      return r;
    }, 10000, 450);
    check('打开开关后，所有带角标的分区引流卡片被隐藏（by=promo）', !!promoHidden && promoHidden.allPromo && promoHidden.badges.length > 0 && promoHidden.badges.every((b) => PROMO_BADGES.includes(b)), promoHidden);

    const promoScope = await home.evaluate(`(() => {
      const hiddenFeed = [...document.querySelectorAll('.bili-feed-card.bf-hidden')];
      const wronglyHidden = hiddenFeed.filter((el) => !el.querySelector('.bili-live-card')).length;
      const liveTotal = document.querySelectorAll('.bili-feed-card .bili-live-card').length;
      const liveHidden = hiddenFeed.filter((el) => el.querySelector('.bili-live-card') && el.dataset.bfBy === 'promo' && el.dataset.bfReason === '直播').length;
      const visibleNormal = [...document.querySelectorAll('.bili-feed-card:not(.bf-hidden)')].filter((el) => el.querySelector('.bili-video-card')).length;
      return { wronglyHidden, liveTotal, liveHidden, visibleNormal };
    })()`);
    check('只隐藏分区引流卡片：普通推荐卡不受影响，直播推荐卡（如有）按「直播」隐藏', promoScope.wronglyHidden === 0 && promoScope.liveHidden === promoScope.liveTotal && promoScope.visibleNormal > 0, promoScope);
    await home.screenshot(path.join(OUT, 'home-promo-hidden.png'));

    await popup.evaluate(`(async () => {
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      cfg.blockPromo = false;
      await chrome.storage.local.set({ bf_config_v1: cfg });
    })()`);
    const promoRestored = await waitFor(async () => {
      const r = await home.evaluate(`(() => {
        const n = document.querySelectorAll('.floor-single-card.bf-hidden, .bili-feed-card.bf-hidden').length;
        return n === 0 ? { restored: true } : null;
      })()`);
      return r;
    }, 6000, 400);
    check('关闭开关后，分区引流卡片恢复显示', !!promoRestored && promoRestored.restored === true, promoRestored);

    log('\n[5] 播放页：命中标签时出现屏蔽提示');
    const watchTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/video/BV11fUSzdEDQ/`, 'PUT');
    const watch = new CDP(watchTarget.webSocketDebuggerUrl, 'watch');
    await watch.open();
    await watch.send('Runtime.enable');
    await watch.send('Page.enable');
    await watch.send('Page.bringToFront');

    // 等到页面标签渲染出来
    const watchReady = await waitFor(async () => {
      const r = await watch.evaluate(`(() => ({ tags: [...document.querySelectorAll('.video-tag-container a.tag-link, a.tag-link')].map(a => a.textContent.trim()), up: (document.querySelector('.up-info--right a.up-name, a.up-name') || {}).textContent || '' }))()`);
      return r && r.tags.length ? r : null;
    }, 20000, 500);
    check('播放页读到了主视频标签与 UP 名', !!watchReady, watchReady);

    await popup.evaluate(`(async () => {
      await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: ${JSON.stringify(watchReady.tags)}, ups: [], blockIncentive: false } });
    })()`);
    const notice = await waitFor(async () => {
      const r = await watch.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); return el ? { text: el.innerText.replace(/\\s+/g, ' ').trim(), rect: el.getBoundingClientRect().toJSON() } : null; })()`);
      return r;
    }, 8000, 400);
    check('播放页出现屏蔽提示条并写明原因', !!notice && notice.text.includes('该视频已被本插件屏蔽') && notice.text.includes('标签'), notice && notice.text);
    await watch.screenshot(path.join(OUT, 'watch-notice.png'));

    const dismiss = await watch.evaluate(`(async () => { const b = document.querySelector('#bf-watch-notice .bf-wn-btn'); if (b) b.click(); await new Promise(r => setTimeout(r, 200)); return { exists: !!document.getElementById('bf-watch-notice') }; })()`);
    check('点「仍然观看」可关闭提示', dismiss.exists === false, dismiss);

    log('\n[6] 播放页：按 UP 主隐藏提示');
    // 清掉上一步「仍然观看」留下的会话标记，再测试 UP 命中
    await watch.evaluate(`sessionStorage.removeItem('bf_dismiss_BV11fUSzdEDQ')`);
    await popup.evaluate(`(async () => {
      await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: ['161775300'], blockIncentive: false } });
    })()`);
    const notice2 = await waitFor(async () => {
      const r = await watch.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : null; })()`);
      return r;
    }, 6000, 400);
    check('按 UP UID / 名称命中播放页并提示', !!notice2 && notice2.includes('UP 主'), notice2);

    log('\n[6.5] 播放页：创作激励开关命中活动激励标签');
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: true } }); })()`);
    const incTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/video/BV1KkSszsEto/`, 'PUT');
    const watchInc = new CDP(incTarget.webSocketDebuggerUrl, 'watch-incentive');
    await watchInc.open();
    await watchInc.send('Runtime.enable');
    await watchInc.send('Page.enable');
    await watchInc.send('Page.bringToFront');
    const incNotice = await waitFor(async () => {
      const r = await watchInc.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : null; })()`);
      return r && r.includes('创作激励') ? r : null;
    }, 15000, 500);
    check('创作激励开关命中带「XX激励计划」标签的视频', !!incNotice && incNotice.includes('该视频已被本插件屏蔽'), incNotice);
    if (incNotice) await watchInc.screenshot(path.join(OUT, 'watch-incentive.png'));

    // 复现过的 bug：提示条显示后「扫描 → 写提示条 → 触发观察者 → 再扫描」死循环，页面每秒被改写 7 次（闪烁）。
    // 修复后提示条存在期间扫描应基本停住（只在页面自己变动 / 滚动时补扫）。
    const scanIdle = await popup.evaluate(`(async () => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => (x.url || '').includes('BV1KkSszsEto'));
      if (!t) return { found: false };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const probe = () => chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => (globalThis.__bfDebug ? { scans: globalThis.__bfDebug().scans, notice: (document.getElementById('bf-watch-notice') || {}).innerText || '' } : null) }).then((r) => r[0].result);
      // 先等右侧推荐卡片的标签队列跑完、页面安静下来（连续两次采样扫描数不变）
      let prev = (await probe()).scans;
      let settled = false;
      for (let i = 0; i < 30 && !settled; i += 1) {
        await sleep(500);
        const cur = (await probe()).scans;
        if (cur === prev) settled = true; else prev = cur;
      }
      const a = await probe();
      await sleep(2300);
      const b = await probe();
      return { found: true, settled, scans0: a.scans, scans1: b.scans, noticeSame: a.notice === b.notice && b.notice.length > 0 };
    })()`);
    check('提示条显示、页面安静后扫描不再自我触发：2.3 秒内扫描增量 ≤ 1（原 bug 约 +16），提示条内容稳定', scanIdle.found && scanIdle.settled === true && scanIdle.scans1 - scanIdle.scans0 <= 1 && scanIdle.noticeSame, scanIdle);
    watchInc.close();

    log('\n[6.6] 播放页：蓝色话题活动（如「鸣潮4.0版本杂谈」）');
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: true, blockAllTopics: false } }); })()`);
    const topicTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/video/BV19LS8z7EPb/`, 'PUT');
    const watchTopic = new CDP(topicTarget.webSocketDebuggerUrl, 'watch-topic');
    await watchTopic.open();
    await watchTopic.send('Runtime.enable');
    await watchTopic.send('Page.enable');
    await watchTopic.send('Page.bringToFront');
    const topicReady = await waitFor(async () => {
      const r = await watchTopic.evaluate(`(() => { const a = document.querySelector('.video-tag-container .topic-tag a, .video-tag-container a.topic-link'); return a ? a.textContent.replace(/\\s+/g, ' ').trim() : ''; })()`);
      return r && r.includes('鸣潮') ? r : null;
    }, 20000, 500);
    check('播放页标签行读到蓝色话题标签', !!topicReady, topicReady);
    await sleep(2600);
    const noIncentiveHit = await watchTopic.evaluate(`(() => ({ notice: !!document.getElementById('bf-watch-notice') }))()`);
    check('只开「创作激励」开关时，名字不含激励词的话题不误伤', noIncentiveHit.notice === false, noIncentiveHit);

    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: true, blockAllTopics: true } }); })()`);
    const topicNotice = await waitFor(async () => {
      const r = await watchTopic.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : null; })()`);
      return r && r.includes('投稿活动话题') ? r : null;
    }, 8000, 400);
    check('打开蓝色话题开关后，播放页出现「投稿活动话题」提示', !!topicNotice && topicNotice.includes('鸣潮4.0版本杂谈'), topicNotice);
    if (topicNotice) {
      // 关掉挡在页面中间的登录弹窗，截图更干净
      const closed = await watchTopic.evaluate(`(() => {
        const btn = document.querySelector('.bili-mini-close, .bili-mini-login .close, [class*="mini-close"], .login-scan-close');
        if (btn) { btn.click(); return 'clicked'; }
        const masks = [...document.querySelectorAll('.bili-mini-mask, .bili-mini-login, [class*="mini-mask"]')];
        masks.forEach((m) => m.remove());
        document.body.style.overflow = '';
        return 'removed:' + masks.length;
      })()`);
      log('  关闭登录弹窗：', closed);
      await sleep(400);
      await watchTopic.screenshot(path.join(OUT, 'watch-topic.png'));
    }
    watchTopic.close();

    log('\n[6.7] 免刷新：弹窗补注入所需的 scripting 能力 + 内容脚本防重复注入');
    const guard = await popup.evaluate(`(async () => {
      const out = { found: false };
      const tabs = await chrome.tabs.query({});
      let targetId = 0;
      for (const t of tabs) {
        try {
          const r = await chrome.tabs.sendMessage(t.id, { type: 'bf:getStats' });
          if (r && typeof r.href === 'string' && r.href.includes('BV11fUSzdEDQ')) { targetId = t.id; break; }
        } catch (e) {}
      }
      out.found = targetId > 0;
      if (!targetId) return out;
      const probe = { target: { tabId: targetId }, func: () => ({ loaded: !!globalThis.__bfContentLoaded, hasDebug: typeof globalThis.__bfDebug === 'function' }) };
      out.before = (await chrome.scripting.executeScript(probe))[0].result;
      const files = ['core/rules.js', 'core/config.js', 'core/selectors.js', 'content/content.js'];
      try { await chrome.scripting.insertCSS({ target: { tabId: targetId }, files: ['content/content.css'] }); } catch (e) { out.cssErr = String(e); }
      await chrome.scripting.executeScript({ target: { tabId: targetId }, files });
      await chrome.scripting.executeScript({ target: { tabId: targetId }, files });
      out.after = (await chrome.scripting.executeScript(probe))[0].result;
      out.stats = (await chrome.scripting.executeScript({ target: { tabId: targetId }, func: () => (globalThis.__bfDebug ? globalThis.__bfDebug().stats : null) }))[0].result;
      return out;
    })()`);
    check('弹窗上下文可用 scripting 对已打开的 B 站页面补注入（无需刷新）', guard.found && guard.before && guard.before.loaded === true && guard.before.hasDebug === true, guard);
    check('同一页面重复注入两次：守卫生效不重复启动，原实例仍正常工作', guard.after && guard.after.loaded === true && guard.after.hasDebug === true && guard.stats && typeof guard.stats.total === 'number', guard.after && guard.stats);

    log('\n[7] 搜索页：按标签隐藏');
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: ['原神'], ups: [], blockIncentive: false } }); })()`);
    const searchTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://search.bilibili.com/all?keyword=%E5%8E%9F%E7%A5%9E`, 'PUT');
    const search = new CDP(searchTarget.webSocketDebuggerUrl, 'search');
    await search.open();
    await search.send('Runtime.enable');
    await search.send('Page.enable');
    await search.send('Page.bringToFront');
    const searchReady = await waitFor(async () => { const n = await search.evaluate(`document.querySelectorAll('.video-list-item').length`); return n >= 5 ? n : 0; }, 20000, 500);
    check('搜索页渲染出结果卡片', searchReady >= 5, searchReady);
    const searchHidden = await waitFor(async () => {
      const n = await search.evaluate(`document.querySelectorAll('.video-list-item.bf-hidden').length`);
      return n > 0 ? n : 0;
    }, 15000, 600);
    check('搜索页存在被标签命中的隐藏卡片（本屏可见项）', searchHidden > 0, searchHidden);
    const searchDetail = await search.evaluate(`(() => { const el = document.querySelector('.video-list-item.bf-hidden'); return el ? { by: el.dataset.bfBy, reason: el.dataset.bfReason } : null; })()`);
    check('搜索页隐藏原因正确', searchDetail && searchDetail.by === 'tag' && searchDetail.reason === '原神', searchDetail);
    await search.screenshot(path.join(OUT, 'search-hidden.png'));

    log('\n[7.5] 模拟扩展重新加载：旧标签页免刷新生效（弹窗自动补注入）');
    await popup.evaluate(`(async () => { await chrome.storage.local.set({ bf_config_v1: { version: 1, tags: [], ups: [], blockIncentive: true, blockAllTopics: false } }); })()`);
    const rwTarget = await httpJson(`http://127.0.0.1:${PORT}/json/new?https://www.bilibili.com/video/BV1KkSszsEto/`, 'PUT');
    const watchReload = new CDP(rwTarget.webSocketDebuggerUrl, 'watch-reload');
    await watchReload.open();
    await watchReload.send('Runtime.enable');
    await watchReload.send('Page.enable');
    await watchReload.send('Page.bringToFront');
    const preReloadNotice = await waitFor(async () => {
      const r = await watchReload.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : null; })()`);
      return r && r.includes('创作激励') ? r : null;
    }, 15000, 500);
    check('重载前：播放页由 manifest 注入的内容脚本正常提示', !!preReloadNotice, preReloadNotice);
    const oldCounts = new Map([[popup, popup.consoleLogs.length], [home, home.consoleLogs.length], [watch, watch.consoleLogs.length], [search, search.consoleLogs.length]]);

    // 重载扩展 == 用户在扩展管理页点「重新加载」：已打开页面里的旧内容脚本随即失效
    await Promise.race([popup.evaluate(`(() => { chrome.runtime.reload(); return true; })()`).catch(() => null), sleep(1500)]);
    popup.close();
    await sleep(2600);

    const p2Target = await httpJson(`http://127.0.0.1:${PORT}/json/new?chrome-extension://${extId}/popup/popup.html`, 'PUT');
    const popup2 = new CDP(p2Target.webSocketDebuggerUrl, 'popup-reloaded');
    await popup2.open();
    await popup2.send('Runtime.enable');
    await popup2.send('Page.enable');
    await sleep(900);
    const afterReload = await popup2.evaluate(`(async () => {
      const m = chrome.runtime.getManifest();
      const tabs = await chrome.tabs.query({});
      const watchTab = tabs.find((t) => (t.url || '').includes('BV1KkSszsEto'));
      let responded = false;
      if (watchTab) {
        try { const r = await chrome.tabs.sendMessage(watchTab.id, { type: 'bf:getStats' }); responded = !!(r && typeof r.total === 'number'); } catch (e) {}
      }
      return { version: m.version, hasWatchTab: !!watchTab, responded };
    })()`);
    check('重载后：扩展已重新加载，旧标签页里没有内容脚本响应（确实需要补注入）', afterReload.version === '0.2.4' && afterReload.hasWatchTab && afterReload.responded === false, afterReload);

    // 摘掉旧脚本留下的提示条，后面若再出现就只能是新注入的实例重新渲染的
    const oldNoticeRemoved = await watchReload.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); if (el) el.remove(); return !document.getElementById('bf-watch-notice'); })()`);
    check('摘除旧提示条（页面没有刷新）', oldNoticeRemoved === true, oldNoticeRemoved);

    // 模拟真实弹窗：B 站页是当前活动标签页，随后打开弹窗 → 弹窗发现本页没响应 → 自动补注入并重试读取统计
    const autoStats = await popup2.evaluate(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const cur = await chrome.tabs.getCurrent();
      const tabs = await chrome.tabs.query({});
      const w = tabs.find((t) => (t.url || '').includes('BV1KkSszsEto'));
      if (!w) return 'NO_WATCH_TAB';
      if (cur && cur.windowId !== w.windowId) await chrome.tabs.move(cur.id, { windowId: w.windowId, index: -1 });
      await chrome.tabs.update(w.id, { active: true });
      await sleep(400);
      const cfg = (await chrome.storage.local.get('bf_config_v1'))['bf_config_v1'];
      cfg.blockAllTopics = true;
      await chrome.storage.local.set({ bf_config_v1: cfg });
      const start = Date.now();
      let t = '';
      while (Date.now() - start < 12000) {
        t = document.getElementById('pageStats').textContent;
        if (/已隐藏 \\d+ 个视频|暂无命中/.test(t)) return t;
        await sleep(250);
      }
      return t;
    })()`);
    check('重载扩展后再打开弹窗：自动补注入当前 B 站页面，无需刷新即显示本页统计', /本页(已隐藏 \d+ 个视频（共 \d+ 个）|暂无命中（共 \d+ 个视频）)/.test(autoStats), autoStats);

    const reNotice = await waitFor(async () => {
      const r = await watchReload.evaluate(`(() => { const el = document.getElementById('bf-watch-notice'); return el ? el.innerText.replace(/\\s+/g, ' ').trim() : null; })()`);
      return r && r.includes('创作激励') ? r : null;
    }, 6000, 300);
    check('补注入后：播放页提示条由新实例重新渲染，屏蔽照常生效', !!reNotice, reNotice);

    log('\n[8] 控制台异常检查');
    const consoleTargets = [['popup', popup, oldCounts.get(popup)], ['home', home, oldCounts.get(home)], ['watch', watch, oldCounts.get(watch)], ['watchTopic', watchTopic, undefined], ['watchInc', watchInc, undefined], ['search', search, oldCounts.get(search)], ['popup-reloaded', popup2, undefined], ['watch-reload', watchReload, undefined]];
    for (const [label, cdp, limit] of consoleTargets) {
      const logs = limit === undefined ? cdp.consoleLogs : cdp.consoleLogs.slice(0, limit);
      const errors = logs.filter((l) => l.startsWith('error') || l.startsWith('EXCEPTION'));
      check(label + ' 无未捕获异常', errors.length === 0, errors.slice(0, 3));
      const warns = logs.filter((l) => l.includes('B站屏蔽'));
      if (warns.length) log('   ', label, 'warns:', warns.slice(0, 3));
    }

    log(`\n==== 结果：PASS ${passCount} / FAIL ${failCount} ====`);
    if (failCount > 0) process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch {}
    await sleep(800);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(TEST_EXT, { recursive: true, force: true }); } catch {}
  }
}

main().catch((err) => { console.error('E2E ERROR:', err); process.exitCode = 2; });