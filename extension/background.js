const DEFAULT_CONFIG = { version: 1, tags: [], ups: [], blockIncentive: false, blockAllTopics: false, blockPromo: false };

chrome.runtime.onInstalled.addListener(async () => {
  try {
    const key = 'bf_config_v1';
    const result = await chrome.storage.local.get(key);
    const cur = result[key];
    if (!cur) {
      await chrome.storage.local.set({ [key]: DEFAULT_CONFIG });
    } else if (
      typeof cur.blockIncentive !== 'boolean' ||
      typeof cur.blockAllTopics !== 'boolean' ||
      typeof cur.blockPromo !== 'boolean'
    ) {
      // 旧版配置升级：只补上缺失的新字段，不动用户已有的标签 / UP / 开关
      await chrome.storage.local.set({
        [key]: Object.assign({ blockIncentive: false, blockAllTopics: false, blockPromo: false }, cur),
      });
    }
  } catch (err) {
    /* ignore */
  }
});

// 在扩展图标上显示当前标签页已隐藏的视频数量
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'bf:pageStats') return;
  const tabId = sender && sender.tab && sender.tab.id;
  if (typeof tabId !== 'number') return;
  const count = Math.max(0, Number(msg.blocked) || 0);
  try {
    chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : '' });
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#fb7299' });
    if (chrome.action.setBadgeTextColor) chrome.action.setBadgeTextColor({ tabId, color: '#ffffff' });
  } catch (err) {
    /* ignore */
  }
});