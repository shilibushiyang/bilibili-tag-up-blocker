/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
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
    enabled: true, // 总开关（弹窗右上角电源图标）：关闭后整个插件不在页面上生效（不隐藏视频、不拦广告、不弹提示条）
    tags: [],
    ups: [],
    blockIncentive: false,
    blockAllTopics: false, // 连所有带蓝色「话题/活动」标签的视频一起隐藏（范围较大，默认关）
    blockPromo: false, // 分区引流卡片（首页带课堂 / 电影 / 综艺 / 直播等角标的卡片）
    // ---- 以下仅「去广告版」使用（主版本没有这些字段）----
    adblock: true, // 广告拦截总开关（这个版本默认开启）
    adsFeed: true, // 信息流广告：首页 / 搜索里的广告卡片
    adsWatch: true, // 播放页广告：右侧推广卡、活动条、广告位
    adsFloat: true, // 浮窗广告：右下角「查看详情」等
    customAdRules: '', // 自定义隐藏规则：一行一条，ABP / AdGuard 外观过滤写法（如 ##.ad-box、bilibili.com##.ad-box）
  });

  /** 缺省（undefined / null）时取默认值，其余按布尔值强制转换 */
  function pickBool(value, fallback) {
    return value === undefined || value === null ? fallback : !!value;
  }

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
      enabled: pickBool(cfg.enabled, DEFAULT_CONFIG.enabled),
      tags: cleanList(cfg.tags, BF.parseTagInput, BF.tagKey),
      ups: cleanList(cfg.ups, BF.parseUpInput, BF.upKey),
      blockIncentive: !!cfg.blockIncentive,
      blockAllTopics: !!cfg.blockAllTopics,
      blockPromo: !!cfg.blockPromo,
      adblock: pickBool(cfg.adblock, DEFAULT_CONFIG.adblock),
      adsFeed: pickBool(cfg.adsFeed, DEFAULT_CONFIG.adsFeed),
      adsWatch: pickBool(cfg.adsWatch, DEFAULT_CONFIG.adsWatch),
      adsFloat: pickBool(cfg.adsFloat, DEFAULT_CONFIG.adsFloat),
      // 弹窗（v0.3.1 起不显示自定义规则界面）可以不加载 adfilters.js：此时原样保留文本，
      // 由加载了引擎的内容脚本在读取时再走 normalizeCustomRules 规整。
      customAdRules: typeof cfg.customAdRules === 'string'
        ? (typeof BF.normalizeCustomRules === 'function' ? BF.normalizeCustomRules(cfg.customAdRules) : cfg.customAdRules)
        : '',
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