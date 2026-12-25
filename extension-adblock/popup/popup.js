/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
(function () {
  'use strict';
  const BF = globalThis.BF;
  const $ = (id) => document.getElementById(id);

  const el = {
    app: document.querySelector('.app'),
    headerSub: $('headerSub'),
    masterToggle: $('masterToggle'),
    adblockToggle: $('adblockToggle'),
    adblockSubs: $('adblockSubs'),
    adsFeedToggle: $('adsFeedToggle'),
    adsWatchToggle: $('adsWatchToggle'),
    adsFloatToggle: $('adsFloatToggle'),
    tagInput: $('tagInput'),
    tagAdd: $('tagAdd'),
    tagError: $('tagError'),
    tagChips: $('tagChips'),
    tagCount: $('tagCount'),
    upInput: $('upInput'),
    upAdd: $('upAdd'),
    upError: $('upError'),
    upChips: $('upChips'),
    upCount: $('upCount'),
    incentiveToggle: $('incentiveToggle'),
    topicToggle: $('topicToggle'),
    promoToggle: $('promoToggle'),
    pageStats: $('pageStats'),
    clearAll: $('clearAll'),
    appVersion: $('appVersion'),
  };

  let config = BF.normalizeConfig(null);
  let clearArmed = false;
  let clearTimer = 0;
  let statsBusy = false;

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  function setError(node, message) {
    if (!message) {
      node.hidden = true;
      node.textContent = '';
      return;
    }
    node.hidden = false;
    node.textContent = message;
  }

  function flashInvalid(input) {
    input.classList.remove('invalid');
    void input.offsetWidth;
    input.classList.add('invalid');
    setTimeout(() => input.classList.remove('invalid'), 700);
  }

  /**
   * 按逗号/分号/换行拆分批量输入；但 /.../flags 正则整体视为一条（正则里的逗号、斜杠不会被拆开）。
   */
  function splitInputs(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    const SEPARATORS = ',，;；\n';
    const out = [];
    let buf = '';
    let inRegex = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inRegex) {
        if (ch === '\\' && i + 1 < text.length) {
          buf += ch + text[i + 1];
          i += 1;
          continue;
        }
        if (ch === '/') {
          let j = i + 1;
          while (j < text.length && /[imsu]/.test(text[j])) j += 1;
          // 紧跟普通英文字母时，认为这是正则模式内部的斜杠，继续往后找闭合
          if (j < text.length && /[a-zA-Z]/.test(text[j])) {
            buf += ch;
            continue;
          }
          inRegex = false;
          buf += text.slice(i, j);
          i = j - 1;
          continue;
        }
        buf += ch;
      } else if (ch === '/') {
        inRegex = true;
        buf += ch;
      } else if (SEPARATORS.includes(ch)) {
        if (buf.trim()) out.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
  }

  // ---------------------------------------------------------------------------
  // 渲染：药丸标签（点标签进入修改，× 变 ✓ 确认）
  // ---------------------------------------------------------------------------
  let editing = null; // { kind: 'tag' | 'up', index: number } | null

  function errorNodeOf(kind) {
    return kind === 'tag' ? el.tagError : el.upError;
  }

  function listOf(kind) {
    return kind === 'tag' ? config.tags : config.ups;
  }

  function keyOfItem(kind, raw) {
    return kind === 'tag' ? BF.tagKey(raw) : BF.upKey(raw);
  }

  function fitChipInput(input) {
    const value = input.value || '';
    let width = 0;
    for (const ch of value) width += ch.charCodeAt(0) > 255 ? 14 : 8;
    input.style.width = Math.min(250, Math.max(64, width + 28)) + 'px';
  }

  function buildEditChip(kind, raw, index) {
    const chip = document.createElement('span');
    chip.className = 'chip chip--editing';
    chip.dataset.kind = kind;
    chip.dataset.index = String(index);

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'chip-input';
    input.value = raw;
    input.maxLength = kind === 'tag' ? 120 : 160;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', (kind === 'tag' ? '修改标签 ' : '修改 UP 主 ') + raw);
    fitChipInput(input);

    const confirm = document.createElement('button');
    confirm.type = 'button';
    confirm.className = 'chip-confirm';
    confirm.textContent = '✓';
    confirm.title = '确认修改（回车）';
    confirm.setAttribute('aria-label', '确认修改');
    // 阻止输入框失焦，保证点击 ✓ 时走 click 而不是被 blur 当成取消
    confirm.addEventListener('mousedown', (e) => e.preventDefault());

    input.addEventListener('input', () => {
      fitChipInput(input);
      setError(errorNodeOf(kind), '');
    });
    input.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmEdit(kind, index);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit();
      }
    });
    input.addEventListener('blur', () => {
      // 延迟判断：焦点若还在同一个 chip 里（比如点到了 ✓）就不算取消
      setTimeout(() => {
        if (!editing || editing.kind !== kind || editing.index !== index) return;
        if (chip.contains(document.activeElement)) return;
        cancelEdit();
      }, 0);
    });

    chip.appendChild(input);
    chip.appendChild(confirm);
    return chip;
  }

  function buildChip(kind, raw, index) {
    if (editing && editing.kind === kind && editing.index === index) return buildEditChip(kind, raw, index);

    const chip = document.createElement('span');
    chip.className = 'chip';
    chip.dataset.kind = kind;
    chip.dataset.index = String(index);

    if (kind === 'tag') {
      const parsed = BF.parseTagInput(raw);
      if (parsed.ok && parsed.kind === 'regex') chip.classList.add('chip--regex');
    } else {
      const parsed = BF.parseUpInput(raw);
      if (parsed.ok && parsed.kind === 'uid') {
        const prefix = document.createElement('span');
        prefix.className = 'chip-prefix';
        prefix.textContent = 'UID';
        chip.appendChild(prefix);
      }
    }

    const text = document.createElement('button');
    text.type = 'button';
    text.className = 'chip-text';
    text.textContent = raw;
    text.title = raw + '（点击修改）';
    text.setAttribute('aria-label', '修改 ' + raw);
    chip.appendChild(text);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'chip-remove';
    remove.textContent = '×';
    remove.setAttribute('aria-label', '移除 ' + raw);
    chip.appendChild(remove);
    return chip;
  }

  function renderChips(container, kind, list) {
    container.textContent = '';
    list.forEach((raw, index) => container.appendChild(buildChip(kind, raw, index)));
  }

  function focusEditingInput() {
    const input = document.querySelector('.chip--editing .chip-input');
    if (!input) return;
    input.focus();
    try { input.select(); } catch (err) { /* ignore */ }
  }

  function startEdit(kind, index) {
    const list = listOf(kind);
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return;
    setError(el.tagError, '');
    setError(el.upError, '');
    editing = { kind, index };
    render();
    focusEditingInput();
  }

  function cancelEdit() {
    if (!editing) return;
    const kind = editing.kind;
    editing = null;
    setError(errorNodeOf(kind), '');
    render();
  }

  function confirmEdit(kind, index) {
    if (!editing || editing.kind !== kind || editing.index !== index) return;
    const list = listOf(kind);
    const input = document.querySelector('.chip--editing .chip-input');
    if (!input) {
      editing = null;
      render();
      return;
    }
    const rawInput = input.value;
    const parsed = kind === 'tag' ? BF.parseTagInput(rawInput) : BF.parseUpInput(rawInput);
    if (!parsed.ok) {
      setError(errorNodeOf(kind), parsed.error);
      flashInvalid(input);
      return;
    }
    const store = kind === 'tag' ? parsed.raw : (parsed.kind === 'uid' ? parsed.value : parsed.raw);
    const newKey = keyOfItem(kind, store);
    if (!newKey) {
      setError(errorNodeOf(kind), '无法识别：' + rawInput.trim());
      flashInvalid(input);
      return;
    }
    if (newKey === keyOfItem(kind, list[index])) {
      cancelEdit(); // 没改动：直接退出编辑
      return;
    }
    const duplicated = list.some((item, i) => i !== index && keyOfItem(kind, item) === newKey);
    if (duplicated) {
      setError(errorNodeOf(kind), kind === 'tag' ? '这个标签已在列表里' : '这个 UP 主已在列表里');
      flashInvalid(input);
      return;
    }
    list[index] = store;
    editing = null;
    setError(errorNodeOf(kind), '');
    persist();
  }

  function render() {
    renderChips(el.tagChips, 'tag', config.tags);
    renderChips(el.upChips, 'up', config.ups);
    el.tagCount.textContent = String(config.tags.length);
    el.tagCount.classList.toggle('is-zero', config.tags.length === 0);
    el.upCount.textContent = String(config.ups.length);
    el.upCount.classList.toggle('is-zero', config.ups.length === 0);
    el.incentiveToggle.setAttribute('aria-checked', config.blockIncentive ? 'true' : 'false');
    el.topicToggle.setAttribute('aria-checked', config.blockAllTopics ? 'true' : 'false');
    el.promoToggle.setAttribute('aria-checked', config.blockPromo ? 'true' : 'false');
    el.adblockToggle.setAttribute('aria-checked', config.adblock ? 'true' : 'false');
    el.adsFeedToggle.setAttribute('aria-checked', config.adsFeed ? 'true' : 'false');
    el.adsWatchToggle.setAttribute('aria-checked', config.adsWatch ? 'true' : 'false');
    el.adsFloatToggle.setAttribute('aria-checked', config.adsFloat ? 'true' : 'false');
    el.adblockSubs.classList.toggle('is-off', !config.adblock);
    // 总开关（右上角电源图标）：关闭后整插件不生效，下面面板置灰不可操作
    const on = config.enabled !== false;
    el.masterToggle.setAttribute('aria-checked', on ? 'true' : 'false');
    el.masterToggle.setAttribute('aria-label', on ? '关闭整个插件' : '启用整个插件');
    el.masterToggle.title = on ? '点击关闭插件' : '点击启用插件';
    el.app.classList.toggle('is-off', !on);
    el.headerSub.textContent = on ? '本地隐藏 · 数据只保存在本机' : '插件已关闭 · 点右上角图标开启';
  }

  // ---------------------------------------------------------------------------
  // 保存
  // ---------------------------------------------------------------------------
  async function persist() {
    try {
      config = await BF.saveConfig(config);
    } catch (err) {
      setError(el.tagError, '保存失败，请重试');
    }
    render();
    setTimeout(refreshStats, 450);
  }

  // ---------------------------------------------------------------------------
  // 添加 / 移除
  // ---------------------------------------------------------------------------
  async function addTags() {
    const parts = splitInputs(el.tagInput.value);
    if (!parts.length) {
      setError(el.tagError, '请先输入标签');
      flashInvalid(el.tagInput);
      return;
    }
    const existing = new Set(config.tags.map((t) => BF.tagKey(t)).filter(Boolean));
    const errors = [];
    let added = 0;
    let duplicate = false;

    for (const part of parts) {
      const parsed = BF.parseTagInput(part);
      if (!parsed.ok) {
        errors.push(parsed.error);
        continue;
      }
      const key = BF.tagKey(parsed.raw);
      if (!key) {
        errors.push('无法识别：' + part);
        continue;
      }
      if (existing.has(key)) {
        duplicate = true;
        continue;
      }
      existing.add(key);
      config.tags.push(parsed.raw);
      added += 1;
    }

    if (errors.length) {
      setError(el.tagError, errors[0]);
      flashInvalid(el.tagInput);
    } else if (added === 0 && duplicate) {
      setError(el.tagError, '这个标签已在列表里');
    } else {
      setError(el.tagError, '');
    }

    if (added > 0) {
      el.tagInput.value = '';
      await persist();
    }
  }

  async function addUps() {
    const parts = splitInputs(el.upInput.value);
    if (!parts.length) {
      setError(el.upError, '请先输入 UP 主名称、UID 或空间链接');
      flashInvalid(el.upInput);
      return;
    }
    const existing = new Set(config.ups.map((u) => BF.upKey(u)).filter(Boolean));
    const errors = [];
    let added = 0;
    let duplicate = false;

    for (const part of parts) {
      const parsed = BF.parseUpInput(part);
      if (!parsed.ok) {
        errors.push(parsed.error);
        continue;
      }
      const store = parsed.kind === 'uid' ? parsed.value : parsed.raw;
      const key = BF.upKey(store);
      if (!key) {
        errors.push('无法识别：' + part);
        continue;
      }
      if (existing.has(key)) {
        duplicate = true;
        continue;
      }
      existing.add(key);
      config.ups.push(store);
      added += 1;
    }

    if (errors.length) {
      setError(el.upError, errors[0]);
      flashInvalid(el.upInput);
    } else if (added === 0 && duplicate) {
      setError(el.upError, '这个 UP 主已在列表里');
    } else {
      setError(el.upError, '');
    }

    if (added > 0) {
      el.upInput.value = '';
      await persist();
    }
  }

  function removeAt(kind, index) {
    const list = listOf(kind);
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return;
    if (editing && editing.kind === kind) editing = null; // 下标会变，先退出编辑
    list.splice(index, 1);
    persist();
  }

  // ---------------------------------------------------------------------------
  // 清空全部（两步确认）
  // ---------------------------------------------------------------------------
  function resetClear() {
    clearArmed = false;
    clearTimeout(clearTimer);
    el.clearAll.classList.remove('armed');
    el.clearAll.textContent = '清空全部';
  }

  async function onClearClick() {
    if (!clearArmed) {
      clearArmed = true;
      el.clearAll.classList.add('armed');
      el.clearAll.textContent = '再点一次确认';
      clearTimer = setTimeout(resetClear, 3000);
      return;
    }
    resetClear();
    editing = null;
    config.tags = [];
    config.ups = [];
    config.blockIncentive = false;
    config.blockAllTopics = false;
    config.blockPromo = false;
    config.adblock = BF.DEFAULT_CONFIG.adblock;
    config.adsFeed = BF.DEFAULT_CONFIG.adsFeed;
    config.adsWatch = BF.DEFAULT_CONFIG.adsWatch;
    config.adsFloat = BF.DEFAULT_CONFIG.adsFloat;
    config.customAdRules = '';
    setError(el.tagError, '');
    setError(el.upError, '');
    await persist();
  }

  // ---------------------------------------------------------------------------
  // 本页统计（当前页还没注入内容脚本时，自动补注入，不用手动刷新）
  // ---------------------------------------------------------------------------
  const CONTENT_FILES = ['core/rules.js', 'core/adfilters.js', 'core/adblock-rules.js', 'core/config.js', 'core/selectors.js', 'content/content.js'];
  const CONTENT_CSS = ['content/content.css'];
  const BILI_URL_RE = /^https:\/\/(www|search|space|t)\.bilibili\.com\//;
  const INJECT_RETRIES = 6;
  const INJECT_RETRY_DELAY = 160;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function requestStats(tabId) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'bf:getStats' });
      return res && typeof res.total === 'number' ? res : null;
    } catch (err) {
      return null;
    }
  }

  /** 把核心逻辑和内容脚本补注入到已打开的 B 站页面（内容脚本自带防重复守卫）。 */
  async function injectContent(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return false;
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: CONTENT_CSS });
    } catch (err) {
      /* 样式已注入过或其他原因，忽略，继续注入脚本 */
    }
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
      return true;
    } catch (err) {
      return false;
    }
  }

  function showStats(res) {
    if (config.enabled === false) {
      el.pageStats.textContent = '插件已关闭，本页不生效';
      return;
    }
    const blocked = Number(res.blocked) || 0;
    const ads = Number(res.ads) || 0;
    const total = Number(res.total) || 0;
    let text = '';
    if (blocked > 0 && ads > 0) {
      text = '本页已隐藏 ' + blocked + ' 个视频、' + ads + ' 处广告（共 ' + total + ' 个视频）';
    } else if (blocked > 0) {
      text = '本页已隐藏 ' + blocked + ' 个视频（共 ' + total + ' 个）';
    } else if (ads > 0) {
      text = '本页已隐藏 ' + ads + ' 处广告（共 ' + total + ' 个视频）';
    } else if (total <= 0) {
      text = '本页已生效，暂无可隐藏的内容';
    } else {
      text = '本页暂无命中（共 ' + total + ' 个视频）';
    }
    el.pageStats.textContent = text;
  }

  async function refreshStats() {
    if (statsBusy) return;
    if (config.enabled === false) {
      el.pageStats.textContent = '插件已关闭，本页不生效';
      return;
    }
    statsBusy = true;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      const url = (tab && tab.url) || '';
      if (!tab || !BILI_URL_RE.test(url)) {
        el.pageStats.textContent = '打开 B 站页面后生效';
        return;
      }
      let res = await requestStats(tab.id);
      if (!res) {
        // 页面是在扩展安装 / 重载之前打开的：主动补注入，立刻生效，无需刷新
        const injected = await injectContent(tab.id);
        if (injected) {
          for (let i = 0; i < INJECT_RETRIES && !res; i += 1) {
            await sleep(INJECT_RETRY_DELAY);
            res = await requestStats(tab.id);
          }
        }
      }
      if (res) {
        showStats(res);
      } else {
        el.pageStats.textContent = '刷新当前页面后生效';
      }
    } catch (err) {
      el.pageStats.textContent = '打开 B 站页面后生效';
    } finally {
      statsBusy = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------------
  el.tagAdd.addEventListener('click', addTags);
  el.upAdd.addEventListener('click', addUps);
  el.tagInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      addTags();
    }
  });
  el.upInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      addUps();
    }
  });
  el.tagInput.addEventListener('input', () => setError(el.tagError, ''));
  el.upInput.addEventListener('input', () => setError(el.upError, ''));

  function onChipsClick(kind, e) {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const index = Number(chip.dataset.index);
    if (e.target.closest('.chip-remove')) {
      removeAt(kind, index);
      return;
    }
    if (e.target.closest('.chip-confirm')) {
      confirmEdit(kind, index);
      return;
    }
    if (e.target.closest('.chip-text')) {
      if (editing && editing.kind === kind && editing.index === index) return;
      startEdit(kind, index);
    }
  }
  el.tagChips.addEventListener('click', (e) => onChipsClick('tag', e));
  el.upChips.addEventListener('click', (e) => onChipsClick('up', e));

  el.incentiveToggle.addEventListener('click', () => {
    config.blockIncentive = !config.blockIncentive;
    persist();
  });

  el.topicToggle.addEventListener('click', () => {
    config.blockAllTopics = !config.blockAllTopics;
    persist();
  });

  el.promoToggle.addEventListener('click', () => {
    config.blockPromo = !config.blockPromo;
    persist();
  });

  el.masterToggle.addEventListener('click', () => {
    // 开着 → 关；关着 → 开（其余开关 / 规则原样保留，重新开启后照旧生效）
    config.enabled = config.enabled === false;
    persist();
  });

  el.adblockToggle.addEventListener('click', () => {
    config.adblock = !config.adblock;
    persist();
  });

  el.adsFeedToggle.addEventListener('click', () => {
    config.adsFeed = !config.adsFeed;
    persist();
  });

  el.adsWatchToggle.addEventListener('click', () => {
    config.adsWatch = !config.adsWatch;
    persist();
  });

  el.adsFloatToggle.addEventListener('click', () => {
    config.adsFloat = !config.adsFloat;
    persist();
  });

  el.clearAll.addEventListener('click', onClearClick);

  // 注：v0.3.1 起弹窗不再显示「自定义规则」与「选取页面元素」界面；
  // 相关能力保留在底层（配置字段 config.customAdRules、core/adfilters.js、内容脚本里的拾取器 bf:pickerStart），
  // 需要时可通过 storage 写入规则或给内容脚本发 bf:pickerStart 启用。

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[BF.CONFIG_KEY]) return;
      config = BF.normalizeConfig(changes[BF.CONFIG_KEY].newValue);
      render();
      setTimeout(refreshStats, 400);
    });
  } catch (err) {
    /* ignore */
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  (async function init() {
    try {
      config = await BF.loadConfig();
    } catch (err) {
      config = BF.normalizeConfig(null);
    }
    try {
      if (el.appVersion) el.appVersion.textContent = ' · v' + chrome.runtime.getManifest().version;
    } catch (err) {
      /* ignore */
    }
    render();
    refreshStats();
  })();
})();