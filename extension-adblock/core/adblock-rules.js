/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
/**
 * 去广告版内置规则表（v0.3.0）。
 *
 * 写法与 Adblock Plus / AdGuard 的外观过滤规则一致：domain##selector（详见 core/adfilters.js）。
 * 规则由本项目自己整理：在 B 站实测确认 + 对照公开过滤规则列表（AdGuard Chinese、EasyList China、CJX、
 * MIT 协议的 bilibili-cleaner）里结构性的广告位 class 后挑选、改写，未整份拷贝任何第三方规则列表。
 * 调研与取舍见：调研/去广告版-Adblock-AdGuard参考调研.md
 *
 * 三类对应弹窗「广告拦截」面板的三个分类开关：
 *   feed  信息流广告：首页 / 搜索 / 动态里的推广卡片、广告容器
 *   watch 播放页广告：右侧推广卡、活动条、广告位、视频下方推广
 *   float 浮窗 / 横幅广告：右下角「查看详情」浮窗、首页横幅与推广楼层
 *
 * 注意：像「卡片里带 cm.bilibili.com 链接但没有 UP 主信息才算广告」这类需要看卡片内部结构的判断，
 * CSS 选择器做不到（普通卡片也会被 cm 链接包装），仍由 content/content.js 的 DOM 逻辑负责（BF.AD_SELECTORS）。
 */
(function (global) {
  'use strict';
  const BF = (global.BF = global.BF || {});

  BF.ADBLOCK_RULES = {
    // 信息流广告
    feed: [
      'bilibili.com##.brand-ad-list', // 搜索页广告容器
      'bilibili.com##.bili-dyn-ads', // 动态流广告
      'bilibili.com##.gg-floor-module', // 首页广告楼层
      'bilibili.com##.feed-card:has(.bili-video-card__info--ad)',
      'bilibili.com##.bili-feed-card:has(.bili-video-card__info--ad)',
      'bilibili.com##.feed-card:has(.bili-video-card__info--creative-ad)',
      'bilibili.com##.bili-feed-card:has(.bili-video-card__info--creative-ad)',
      'search.bilibili.com##.video-list > div:has(.bili-video-card__info--ad)',
      'search.bilibili.com##.video-list > div:has(.bili-video-card__info--ad-creative)',
      // 注：实测 .ad-feedback-entry 在普通搜索结果卡里也可能出现（隐藏的「广告反馈」入口），会误伤，未收录
      'bilibili.com##.bili-video-card__wrap > a[href^="http"]:not([href*=".bilibili.com/"])', // 封面直链外部推广
      // ---- v0.3.5：B 站新首页（laputa-home，2026-12 实测）的信息流广告卡 ----
      // 新首页的广告卡已经没有 bili-video-card__info--ad / --creative-ad 这类专用 class（旧规则在上面保留，旧页面仍生效）：
      //  - 普通广告卡：「广告」角标只是 .bili-video-card__stats 的直接子元素 span.bili-video-card__stats--text（文字「广告」）
      //  - 创作推广（小火箭）广告卡：对应位置是直接子元素 .bili-video-card__stats--icon
      //  - 普通卡这两个位置放的是 span.bili-video-card__stats__duration（时长），播放 / 弹幕数字都嵌在 .bili-video-card__stats--left > .bili-video-card__stats--item 里
      //  - 广告推荐语 .bili-video-card__info--rcmd-text、广告主链接 .bili-video-card__info--owner.disable-hover 也只出现在广告卡
      'bilibili.com##.bili-feed-card:has(.bili-video-card__stats > .bili-video-card__stats--text)',
      'bilibili.com##.feed-card:has(.bili-video-card__stats > .bili-video-card__stats--text)',
      'bilibili.com##.bili-feed-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)',
      'bilibili.com##.feed-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)',
      'bilibili.com##.bili-feed-card:has(.bili-video-card__info--rcmd-text)',
      'bilibili.com##.feed-card:has(.bili-video-card__info--rcmd-text)',
      'bilibili.com##.bili-feed-card:has(.bili-video-card__info--owner.disable-hover)',
      'bilibili.com##.feed-card:has(.bili-video-card__info--owner.disable-hover)',
      'bilibili.com##.bili-video-card:has(.bili-video-card__stats > .bili-video-card__stats--text)', // 没被 .bili-feed-card / .feed-card 包住时的兜底
      'bilibili.com##.bili-video-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)',
      'bilibili.com##.bili-video-card:has(.bili-video-card__info--rcmd-text)',
      'bilibili.com##.bili-video-card:has(.bili-video-card__info--owner.disable-hover)',
      'search.bilibili.com##.video-list > div:has(.bili-video-card__stats > .bili-video-card__stats--text)', // 搜索页整格隐藏，不留空位
      // ---- v0.3.6：首页「滚动大屏」活动轮播 ----
      // 首页信息流左上角占 2×2 格的整块轮播大屏（.container.is-version8 > .recommended-swipe，里面 .carousel-item 是多张活动 / 游戏推广 / 番剧推广图，
      // 点击常跳 www.bilibili.com/blackboard/era/... 活动页）。整块隐藏后其余推荐卡自动补齐 5 列网格，不留空洞（2026-12 实测）。
      'bilibili.com##.recommended-swipe', // 首页大图活动轮播（滚动大屏）
    ],

    // 播放页广告
    watch: [
      'bilibili.com##.ad-report',
      'bilibili.com##.ad-e1',
      'bilibili.com##.ad-f',
      'bilibili.com##.video-page-game-card-small', // 右侧游戏推广卡
      'bilibili.com##.video-page-game-card',
      'bilibili.com##.video-page-special-card-small',
      'bilibili.com##.video-card-ad-small',
      'bilibili.com##.video-card-ad-small-inner',
      'bilibili.com##.strip-ad-stock', // 播放器下方广告占位
      'bilibili.com##.strip-ad-stock-anchor',
      'bilibili.com##.activity-m-v1', // 活动条
      'bilibili.com##.video-resource-list__item:has(.activity-m-v1)', // 连同外层列表项一起隐藏，不留空位
      // ---- v0.4.1：播放页视频下方推广横幅 ----
      // 位置在标签行下面、评论区上面：.video-resource-list > .video-resource-list__item > a.promo-banner[href 外链]
      //   > .video-resource-card（封面 +「花生Pro也能做同款」等标题 / 描述 /「立即查看」按钮），
      // 广告数据来自页面内嵌的 promoBannerKv（如 huasheng），和活动条 .activity-m-v1 不是同一个组件。
      // 外层 .video-resource-list 带 margin: 24px 0，只藏里面的横幅会留下约 48px 的空白，所以整条列表一起隐藏。
      'bilibili.com##.promo-banner', // 推广横幅本体（外链广告卡片）
      'bilibili.com##.video-resource-list:has(.promo-banner)', // 连同外层列表容器一起隐藏，不留空位
      'bilibili.com##.video-card-common:has(> .card-pic > a[href*="cm.bilibili.com"][data-target-url])',
    ],

    // 浮窗 / 横幅广告
    float: [
      'bilibili.com##.palette-button-adcard', // 右下角「查看详情」浮窗
      'bilibili.com##.pop-ad',
      'bilibili.com##.adcard',
      'bilibili.com##.adcard-content',
      'bilibili.com##.palette-button-wrap .adcard-content',
      'bilibili.com##.fixed-card:has(.palette-button-adcard)', // 浮窗的外层固定容器（只在装着广告时隐藏）
      'bilibili.com##.fixed-card:has(.adcard)',
      'bilibili.com##.fixed-card:has(.pop-ad)',
      'bilibili.com##.index-promote', // 首页推广横幅
      'bilibili.com##.eva-banner',
      'bilibili.com##.eva-extension-body > .bili-video-card:has(.bili-video-card__info--ad)',
    ],
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = BF;
})(typeof globalThis !== 'undefined' ? globalThis : window);