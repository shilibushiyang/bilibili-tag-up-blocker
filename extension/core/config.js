/**
 * 配置与存储键约定。normalizeConfig 为纯函数；load/save 只在浏览器扩展环境中调用 chrome.storage。
 */
(function (global) {
  'use strict';
  const BF = (global.BF = global.BF || {});

  const CONFIG_KEY = 'bf_config_v1';
  const CACHE_KEY = 'bf_tag_cache_v1';

  const DEFAULT_CONFIG = Object.freeze({
    version: 1,
    tags: [],
    ups: [],
    blockIncentive: false,
    blockAllTopics: false, // 连所有带蓝色「话题/活动」标签的视频一起隐藏（范围较大，默认关）
    blockPromo: false, // 分区引流卡片（首页带课堂 / 电影 / 综艺 / 直播等角标的卡片）
  });

  function normalizeConfig(input) {
    const cfg = input && typeof input === 'object' ? input : {};
    const cleanList = (list, parser, dedupe) => {
      const out = [];
      const seen = new Set();
      for (const item of Array.isArray(list) ? list : []) {
        if (typeof item !== 'string') continue;
        const parsed = parser(item);
        if (!parsed.ok) continue;
        const store = parsed.kind === 'uid' ? parsed.value : parsed.raw;
        const key = parsed.kind === 'uid' ? 'uid:' + parsed.value : dedupe(store);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(store);
      }
      return out;
    };
    return {
      version: 1,
      tags: cleanList(cfg.tags, BF.parseTagInput, BF.tagKey),
      ups: cleanList(cfg.ups, BF.parseUpInput, BF.upKey),
      blockIncentive: !!cfg.blockIncentive,
      blockAllTopics: !!cfg.blockAllTopics,
      blockPromo: !!cfg.blockPromo,
    };
  }

  async function loadConfig() {
    try {
      const result = await chrome.storage.local.get(CONFIG_KEY);
      return normalizeConfig(result[CONFIG_KEY]);
    } catch (err) {
      return normalizeConfig(DEFAULT_CONFIG);
    }
  }

  async function saveConfig(config) {
    const normalized = normalizeConfig(config);
    await chrome.storage.local.set({ [CONFIG_KEY]: normalized });
    return normalized;
  }

  BF.CONFIG_KEY = CONFIG_KEY;
  BF.CACHE_KEY = CACHE_KEY;
  BF.DEFAULT_CONFIG = DEFAULT_CONFIG;
  BF.normalizeConfig = normalizeConfig;
  BF.loadConfig = loadConfig;
  BF.saveConfig = saveConfig;
})(typeof globalThis !== 'undefined' ? globalThis : window);