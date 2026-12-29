/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker) —— 弹窗逻辑（本地优化构建）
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
    refreshStats: $('refreshStats'),
    clearAll: $('clearAll'),
    appVersion: $('appVersion'),
  };

  let config = BF.normalizeConfig(null);
  let clearArmed = false;
  let clearTimer = 0;
  let editing = null; // { kind: 'tag' | 'up', index: number } | null
  let editingDraft = ''; // 切换开关 / 外部变更重绘时保留正在输入的修改草稿
  let editingSel = null; // 重绘前后保留光标位置

  // ---------------------------------------------------------------------------
  // 小工具
  // ---------------------------------------------------------------------------
  function setError(node, message) {
    if (!node) return;
    if (!message) {
      node.hidden = true;
      node.textContent = '';
      return;
    }
    node.hidden = false;
    node.textContent = message;
  }

  function flashInvalid(input) {
    if (!input) return;
    input.classList.remove('invalid');
    void input.offsetWidth;
    input.classList.add('invalid');
    setTimeout(() => input.classList.remove('invalid'), 700);
  }

  function isImeEnter(e) {
    return e.isComposing || e.keyCode === 229 || e.which === 229;
  }

  /** 按逗号/分号/换行拆分批量输入；/.../flags 正则整体视为一条 */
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
  // 渲染：药丸标签（点标签进入修改，✓ 确认）
  // ---------------------------------------------------------------------------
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
    for (const ch of value) width += ch.charCodeAt(0) > 255 ? 13 : 7.5;
    input.style.width = Math.min(230, Math.max(58, width + 20)) + 'px';
  }

  function buildEditChip(kind, raw, index, draft) {
    const chip = document.createElement('span');
    chip.className = 'chip chip--editing';
    chip.dataset.kind = kind;
    chip.dataset.index = String(index);

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'chip-input';
    input.value = typeof draft === 'string' ? draft : raw;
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
    confirm.addEventListener('mousedown', (e) => e.preventDefault());

    input.addEventListener('input', () => {
      editingDraft = input.value;
      try { editingSel = [input.selectionStart, input.selectionEnd]; } catch (err) { editingSel = null; }
      fitChipInput(input);
      setError(errorNodeOf(kind), '');
    });
    input.addEventListener('keydown', (e) => {
      if (isImeEnter(e)) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        confirmEdit(kind, index);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancelEdit();
      }
    });
    input.addEventListener('blur', () => {
      setTimeout(() => {
        // 因外部变更重绘而被替换下来的旧输入框：不算用户主动移开焦点，不能取消正在进行的草稿
        if (!input.isConnected) return;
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
    if (editing && editing.kind === kind && editing.index === index) {
      return buildEditChip(kind, raw, index, editingDraft);
    }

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
    remove.title = '移除 ' + raw;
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
    editingDraft = list[index];
    editingSel = null;
    renderChipsOnly();
    focusEditingInput();
  }

  function cancelEdit() {
    if (!editing) return;
    const kind = editing.kind;
    editing = null;
    editingDraft = '';
    editingSel = null;
    setError(errorNodeOf(kind), '');
    renderChipsOnly();
  }

  function confirmEdit(kind, index) {
    if (!editing || editing.kind !== kind || editing.index !== index) return;
    const list = listOf(kind);
    const input = document.querySelector('.chip--editing .chip-input');
    if (!input) {
      editing = null;
      editingDraft = '';
      renderChipsOnly();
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
      cancelEdit();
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
    editingDraft = '';
    setError(errorNodeOf(kind), '');
    persist();
  }

  function setSwitch(btn, on) {
    const val = on ? 'true' : 'false';
    if (btn.getAttribute('aria-checked') !== val) btn.setAttribute('aria-checked', val);
  }

  function renderSwitches() {
    setSwitch(el.incentiveToggle, config.blockIncentive);
    setSwitch(el.topicToggle, config.blockAllTopics);
    setSwitch(el.promoToggle, config.blockPromo);
    setSwitch(el.adblockToggle, config.adblock);
    setSwitch(el.adsFeedToggle, config.adsFeed);
    setSwitch(el.adsWatchToggle, config.adsWatch);
    setSwitch(el.adsFloatToggle, config.adsFloat);
    el.adsFeedToggle.disabled = !config.adblock;
    el.adsWatchToggle.disabled = !config.adblock;
    el.adsFloatToggle.disabled = !config.adblock;
    el.adblockSubs.classList.toggle('is-off', !config.adblock);

    const on = config.enabled !== false;
    setSwitch(el.masterToggle, on);
    el.masterToggle.setAttribute('aria-label', on ? '关闭整个插件' : '启用整个插件');
    el.masterToggle.title = on ? '点击关闭插件' : '点击启用插件';
    el.app.classList.toggle('is-off', !on);
    const sub = on ? '本地隐藏 · 数据只保存在本机' : '插件已关闭 · 点右上角图标开启';
    if (el.headerSub.textContent !== sub) el.headerSub.textContent = sub;
  }

  function renderChipsOnly() {
    renderChips(el.tagChips, 'tag', config.tags);
    renderChips(el.upChips, 'up', config.ups);
    el.tagCount.textContent = String(config.tags.length);
    el.tagCount.classList.toggle('is-zero', config.tags.length === 0);
    el.upCount.textContent = String(config.ups.length);
    el.upCount.classList.toggle('is-zero', config.ups.length === 0);
    if (editing) {
      const activeInput = document.querySelector('.chip--editing .chip-input');
      if (activeInput && document.activeElement !== activeInput) {
        try {
          activeInput.focus({ preventScroll: true });
          if (editingSel) activeInput.setSelectionRange(editingSel[0], editingSel[1]);
        } catch (err) { /* ignore */ }
      }
    }
  }

  function render() {
    renderChipsOnly();
    renderSwitches();
  }

  // ---------------------------------------------------------------------------
  // 保存：乐观 UI（点击同步改状态）+ 串行队列（合并连续点击，防旧快照覆盖新开关）+ 自己的回声不重复重绘
  // ---------------------------------------------------------------------------
  const ownWriteCounts = new Map();
  let saveItems = [];
  let saveRunning = false;
  let lastSavedJson = JSON.stringify(config);

  function rememberOwnWrite(json) {
    ownWriteCounts.set(json, (ownWriteCounts.get(json) || 0) + 1);
  }

  function takeOwnWrite(json) {
    const n = ownWriteCounts.get(json) || 0;
    if (n <= 0) return false;
    if (n === 1) ownWriteCounts.delete(json);
    else ownWriteCounts.set(json, n - 1);
    return true;
  }

  function persist() {
    const snapshot = BF.normalizeConfig(config);
    config = snapshot;
    render();

    return new Promise((resolve) => {
      saveItems.push({ snapshot, resolve });
      drainSaves();
    });
  }

  async function drainSaves() {
    if (saveRunning) return;
    saveRunning = true;
    try {
      while (saveItems.length) {
        // 把连续排队的保存合并成最新一份快照（快照来自完整最新 config，包含前面所有修改）
        const batch = saveItems.splice(0, saveItems.length);
        const snap = batch[batch.length - 1].snapshot;
        const json = JSON.stringify(snap);
        rememberOwnWrite(json);
        try {
          await chrome.storage.local.set({ [BF.CONFIG_KEY]: snap });
          lastSavedJson = json;
          for (const item of batch) item.resolve(snap);
        } catch (err) {
          const idx = ownWriteCounts.get(json) || 0;
          if (idx <= 1) ownWriteCounts.delete(json);
          else ownWriteCounts.set(json, idx - 1);
          setError(el.tagError, '保存失败，请重试');
          for (const item of batch) item.resolve(config);
        }
      }
      // 队列清空后对齐一次真实存储值（兼容保存期间刚好发生的外部写入）
      try {
        const fresh = BF.normalizeConfig(await BF.loadConfig());
        const fj = JSON.stringify(fresh);
        if (!saveItems.length && fj !== lastSavedJson && fj !== JSON.stringify(config)) {
          config = fresh;
          lastSavedJson = fj;
          render();
        }
      } catch (err) { /* ignore */ }
    } finally {
      saveRunning = false;
      if (saveItems.length) drainSaves();
    }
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
      if (!parsed.ok) { errors.push(parsed.error); continue; }
      const key = BF.tagKey(parsed.raw);
      if (!key) { errors.push('无法识别：' + part); continue; }
      if (existing.has(key)) { duplicate = true; continue; }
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
      if (!parsed.ok) { errors.push(parsed.error); continue; }
      const store = parsed.kind === 'uid' ? parsed.value : parsed.raw;
      const key = BF.upKey(store);
      if (!key) { errors.push('无法识别：' + part); continue; }
      if (existing.has(key)) { duplicate = true; continue; }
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
    if (editing && editing.kind === kind) { editing = null; editingDraft = ''; }
    list.splice(index, 1);
    setError(errorNodeOf(kind), '');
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
    editingDraft = '';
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
    scheduleStatsRefresh(150);
  }

  // ---------------------------------------------------------------------------
  // 本页统计（首次响应已是最新扫描值；未注入页面自动补注入，无需手动刷新）
  // ---------------------------------------------------------------------------
  const CONTENT_FILES = ['core/rules.js', 'core/adfilters.js', 'core/adblock-rules.js', 'core/config.js', 'core/selectors.js', 'content/content.js'];
  const CONTENT_CSS = ['content/content.css'];
  const BILI_URL_RE = /^https:\/\/(www|search|space|t)\.bilibili\.com\//;
  const INJECT_RETRIES = 6;
  const INJECT_RETRY_DELAY = 140;

  let statsTimer = 0;
  let statsReqSeq = 0;
  let lastActiveTabId = null;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function scheduleStatsRefresh(delay) {
    clearTimeout(statsTimer);
    statsTimer = setTimeout(() => {
      statsTimer = 0;
      refreshStats(false);
    }, typeof delay === 'number' ? delay : 200);
  }

  async function requestStats(tabId, forceRescan) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: forceRescan ? 'bf:rescan' : 'bf:getStats' });
      return res && typeof res.total === 'number' ? res : null;
    } catch (err) {
      return null;
    }
  }

  async function injectContent(tabId) {
    if (!chrome.scripting || !chrome.scripting.executeScript) return false;
    try {
      await chrome.scripting.insertCSS({ target: { tabId }, files: CONTENT_CSS });
    } catch (err) { /* 已注入过则忽略 */ }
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
    if (el.pageStats.textContent !== text) el.pageStats.textContent = text;
  }

  async function refreshStats(forceRescan) {
    // 先递增请求序号：即使本次因总开关关闭而立即返回，也必须让此前在途的异步统计失效，防止旧结果回写覆盖
    const seq = ++statsReqSeq;
    if (config.enabled === false) {
      el.pageStats.textContent = '插件已关闭，本页不生效';
      return;
    }
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (seq !== statsReqSeq) return;
      if (config.enabled === false) {
        el.pageStats.textContent = '插件已关闭，本页不生效';
        return;
      }
      const tab = tabs && tabs[0];
      const url = (tab && tab.url) || '';
      if (!tab || !BILI_URL_RE.test(url)) {
        lastActiveTabId = tab ? tab.id : null;
        el.pageStats.textContent = '打开 B 站页面后生效';
        return;
      }
      lastActiveTabId = tab.id;
      let res = await requestStats(tab.id, forceRescan);
      if (!res) {
        const injected = await injectContent(tab.id);
        if (injected) {
          for (let i = 0; i < INJECT_RETRIES && !res; i += 1) {
            await sleep(INJECT_RETRY_DELAY);
            if (seq !== statsReqSeq) return;
            res = await requestStats(tab.id, false);
          }
        }
      }
      if (seq !== statsReqSeq) return;
      if (config.enabled === false) { el.pageStats.textContent = '插件已关闭，本页不生效'; return; }
      if (res) showStats(res);
      else el.pageStats.textContent = '刷新当前页面后生效';
    } catch (err) {
      if (seq === statsReqSeq) el.pageStats.textContent = config.enabled === false ? '插件已关闭，本页不生效' : '打开 B 站页面后生效';
    }
  }

  // ---------------------------------------------------------------------------
  // 事件绑定
  // ---------------------------------------------------------------------------
  el.tagAdd.addEventListener('click', addTags);
  el.upAdd.addEventListener('click', addUps);
  el.tagInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !isImeEnter(e)) { e.preventDefault(); addTags(); }
  });
  el.upInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !isImeEnter(e)) { e.preventDefault(); addUps(); }
  });
  el.tagInput.addEventListener('input', () => setError(el.tagError, ''));
  el.upInput.addEventListener('input', () => setError(el.upError, ''));

  function onChipsClick(kind, e) {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const index = Number(chip.dataset.index);
    if (e.target.closest('.chip-remove')) { removeAt(kind, index); return; }
    if (e.target.closest('.chip-confirm')) { confirmEdit(kind, index); return; }
    if (e.target.closest('.chip-text')) {
      if (editing && editing.kind === kind && editing.index === index) return;
      startEdit(kind, index);
    }
  }
  el.tagChips.addEventListener('click', (e) => onChipsClick('tag', e));
  el.upChips.addEventListener('click', (e) => onChipsClick('up', e));

  function bindSwitch(btn, fn) {
    btn.addEventListener('click', () => {
      fn();
      persist();
      scheduleStatsRefresh(240);
    });
  }

  bindSwitch(el.incentiveToggle, () => { config.blockIncentive = !config.blockIncentive; });
  bindSwitch(el.topicToggle, () => { config.blockAllTopics = !config.blockAllTopics; });
  bindSwitch(el.promoToggle, () => { config.blockPromo = !config.blockPromo; });
  bindSwitch(el.masterToggle, () => { config.enabled = config.enabled === false; });
  bindSwitch(el.adblockToggle, () => { config.adblock = !config.adblock; });
  bindSwitch(el.adsFeedToggle, () => { config.adsFeed = !config.adsFeed; });
  bindSwitch(el.adsWatchToggle, () => { config.adsWatch = !config.adsWatch; });
  bindSwitch(el.adsFloatToggle, () => { config.adsFloat = !config.adsFloat; });

  el.clearAll.addEventListener('click', onClearClick);
  if (el.refreshStats) {
    el.refreshStats.addEventListener('click', () => {
      el.refreshStats.classList.add('is-loading');
      Promise.resolve(refreshStats(true)).finally(() => {
        setTimeout(() => el.refreshStats.classList.remove('is-loading'), 180);
      });
    });
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[BF.CONFIG_KEY]) return;
      const raw = changes[BF.CONFIG_KEY].newValue;
      const json = JSON.stringify(raw);
      if (takeOwnWrite(json)) return; // 自己刚写入的回声：本地已经渲染过，不重复重绘药丸

      const next = BF.normalizeConfig(raw);
      const prevTags = JSON.stringify(config.tags);
      const prevUps = JSON.stringify(config.ups);
      config = next;
      lastSavedJson = json;
      if (editing && ((editing.kind === 'tag' && prevTags !== JSON.stringify(next.tags)) || (editing.kind === 'up' && prevUps !== JSON.stringify(next.ups)))) {
        // 外部改动了正在编辑的同一列表：退出编辑避免写错位置
        editing = null;
        editingDraft = '';
        render();
      } else {
        // 开关状态立即同步；若药丸列表未变则保留正在编辑的输入框焦点
        if (prevTags !== JSON.stringify(next.tags) || prevUps !== JSON.stringify(next.ups)) renderChipsOnly();
        renderSwitches();
      }
      scheduleStatsRefresh(200);
    });
  } catch (err) { /* ignore */ }

  try {
    if (chrome.tabs && chrome.tabs.onActivated) {
      chrome.tabs.onActivated.addListener((info) => {
        if (!info || info.tabId === lastActiveTabId) return;
        lastActiveTabId = info.tabId;
        scheduleStatsRefresh(80);
      });
    }
    if (chrome.tabs && chrome.tabs.onUpdated) {
      chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
        if (tabId !== lastActiveTabId) return;
        if (changeInfo && (changeInfo.status === 'complete' || changeInfo.url)) scheduleStatsRefresh(150);
      });
    }
  } catch (err) { /* ignore */ }

  // ---------------------------------------------------------------------------
  // 启动：先用默认配置同步画首屏（不等 storage 往返），拿到配置后再精确渲染
  // ---------------------------------------------------------------------------
  render();
  try {
    if (el.appVersion) el.appVersion.textContent = ' · v' + chrome.runtime.getManifest().version;
  } catch (err) { /* ignore */ }
  refreshStats(false);

  (async function init() {
    let fresh = null;
    try {
      fresh = await BF.loadConfig();
    } catch (err) {
      fresh = BF.normalizeConfig(null);
    }
    if (!saveRunning && !saveItems.length) {
      config = fresh;
      lastSavedJson = JSON.stringify(config);
      render();
      // 把规范化后的完整配置落盘，保证其它页面 / 后续启动读取 storage 时字段齐全（含 customAdRules 等）
      try {
        const saved = await BF.saveConfig(config);
        if (!saveItems.length) lastSavedJson = JSON.stringify(saved);
      } catch (err) { /* ignore */ }
    }
    refreshStats(false);
  })();
})();
