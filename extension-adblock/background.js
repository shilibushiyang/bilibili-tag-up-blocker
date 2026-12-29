/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker) —— 后台徽标（本地优化构建）
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
// 后台角标：显示当前标签页「隐藏视频 + 隐藏广告」合计数量（只在变化时写 chrome.action，减少 Service Worker 无效唤醒）
(function () {
  'use strict';
  const lastTextByTab = new Map();
  const styledTabs = new Set();

  function updateBadge(tabId, blocked, ads) {
    if (typeof tabId !== 'number') return;
    const b = Number(blocked) || 0;
    const a = Number(ads) || 0;
    const sum = b + a;
    const text = sum > 0 ? String(Math.min(sum, 999)) : '';

    if (!styledTabs.has(tabId)) {
      styledTabs.add(tabId);
      try {
        const c1 = chrome.action.setBadgeBackgroundColor({ tabId, color: sum > 0 ? '#fb7299' : '#9499a0' });
        if (c1 && typeof c1.catch === 'function') c1.catch(() => {});
        if (chrome.action.setBadgeTextColor) {
          const c2 = chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
          if (c2 && typeof c2.catch === 'function') c2.catch(() => {});
        }
      } catch (err) { /* ignore */ }
    } else if ((lastTextByTab.get(tabId) !== '') !== (sum > 0)) {
      try {
        const p = chrome.action.setBadgeBackgroundColor({ tabId, color: sum > 0 ? '#fb7299' : '#9499a0' });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) { /* ignore */ }
    }

    if (lastTextByTab.get(tabId) !== text) {
      lastTextByTab.set(tabId, text);
      try {
        const p = chrome.action.setBadgeText({ tabId, text });
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (err) { /* ignore */ }
    }
  }

  function clearBadge(tabId) {
    lastTextByTab.set(tabId, '');
    try {
      const p = chrome.action.setBadgeText({ tabId, text: '' });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch (err) { /* ignore */ }
  }

  try {
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (!msg || msg.type !== 'bf:pageStats') return;
      const tabId = sender && sender.tab ? sender.tab.id : undefined;
      updateBadge(tabId, msg.blocked, msg.ads);
    });
  } catch (err) { /* ignore */ }

  try {
    if (chrome.tabs) {
      if (chrome.tabs.onUpdated) {
        chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
          if (changeInfo && changeInfo.status === 'loading' && lastTextByTab.get(tabId)) clearBadge(tabId);
        });
      }
      if (chrome.tabs.onRemoved) {
        chrome.tabs.onRemoved.addListener((tabId) => {
          lastTextByTab.delete(tabId);
          styledTabs.delete(tabId);
        });
      }
    }
  } catch (err) { /* ignore */ }
})();
