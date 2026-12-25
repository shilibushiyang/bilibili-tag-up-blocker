/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker) —— 后台 Service Worker
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
const BOOL_DEFAULTS = {
  enabled: true,
  blockIncentive: false,
  blockAllTopics: false,
  blockPromo: false,
  adblock: true,
  adsFeed: true,
  adsWatch: true,
  adsFloat: true,
};
const DEFAULT_CONFIG = Object.assign({ version: 1, tags: [], ups: [], customAdRules: '' }, BOOL_DEFAULTS);

// 标签页可能在消息到达前就关掉了，此时 chrome.action.* 返回的 Promise 会拒绝；
// 统一吞掉，避免 Service Worker 控制台出现未处理的 Promise 拒绝。
const ignoreRejection = () => {};

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const key = 'bf_config_v1';
    const result = await chrome.storage.local.get(key);
    const cur = result[key];
    if (!cur) {
      await chrome.storage.local.set({ [key]: DEFAULT_CONFIG });
    } else if (Object.keys(BOOL_DEFAULTS).some((k) => typeof cur[k] !== 'boolean') || typeof cur.customAdRules !== 'string') {
      // 旧版配置升级：只补上缺失的新字段，不动用户已有的标签 / UP / 开关 / 自定义规则
      await chrome.storage.local.set({ [key]: Object.assign({}, BOOL_DEFAULTS, { customAdRules: '' }, cur) });
    }
  } catch (err) {
    /* ignore */
  }
});

// 在扩展图标上显示当前标签页已隐藏的视频与广告数量
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'bf:pageStats') return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (typeof tabId !== 'number') return;
  const count = Math.max(0, Number(msg.blocked) || 0) + Math.max(0, Number(msg.ads) || 0);
  const text = count > 999 ? '999+' : count > 0 ? String(count) : '';
  try {
    const pText = chrome.action.setBadgeText({ tabId, text });
    if (pText && typeof pText.catch === 'function') pText.catch(ignoreRejection);
    const pColor = chrome.action.setBadgeBackgroundColor({ tabId, color: '#fb7299' });
    if (pColor && typeof pColor.catch === 'function') pColor.catch(ignoreRejection);
    if (chrome.action.setBadgeTextColor) {
      const pTextColor = chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
      if (pTextColor && typeof pTextColor.catch === 'function') pTextColor.catch(ignoreRejection);
    }
  } catch (err) {
    /* ignore */
  }
});