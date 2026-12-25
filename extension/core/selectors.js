/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
/**
 * B 站 DOM 选择器登记表：B 站改版时只改这里。
 * 2026-12 实测（未登录 Web 端）：
 *  - 首页推荐卡片单元：.feed-card（老布局）/ .bili-feed-card（新布局，内包 .bili-video-card 或 .bili-live-card）
 *  - 首页分区引流卡片：.floor-single-card（角标 .cover-container .badge > .floor-title：课堂 / 电影 / 综艺 / 直播 / 番剧 / 国创 / 电视剧 / 纪录片 / 漫画）
 *  - 搜索页卡片单元：.video-list-item（内含 .bili-video-card）
 *  - 播放页右侧推荐：.video-page-card-small
 *  - 播放页主视频标签：.video-tag-container a.tag-link
 *  - 播放页主视频 UP 主：.up-info--right a.up-name（href 含 space.bilibili.com/<mid>）
 */
(function (global) {
  'use strict';
  const BF = (global.BF = global.BF || {});

  BF.SELECTORS = {
    // 视频卡片「单元」：隐藏它才能让网格不留空洞
    cardRootSelectors: [
      '.feed-card',
      '.video-list-item',
      '.video-page-card-small',
      '.bili-feed-card',
      '.rank-item',
      '.bili-dyn-card-video',
      '.video-card',
      '.floor-single-card', // 首页分区引流卡片（课堂 / 电影 / 综艺 / 直播……）；加载骨架会在脚本里跳过
    ],
    // 兜底：找不到已知单元时，直接用卡片本身
    cardFallbackSelectors: ['.bili-video-card'],

    // 分区引流卡片角标文字（.floor-title 即「课堂」「电影」「综艺」「直播」等）
    promoBadgeSelectors: ['.cover-container .badge > .floor-title', '.badge .floor-title', '.floor-title'],
    // 直播推荐卡（首页推荐流里的 .bili-live-card，通常包在 .bili-feed-card 里）
    liveCardSelector: '.bili-live-card',

    bvidLink: 'a[href*="/video/BV"]',
    upLink: 'a[href*="space.bilibili.com/"]',

    upNameSelectors: [
      '.bili-video-card__info--author',
      '.bili-video-card__info--owner__up',
      '.bili-video-card__info--owner',
      '.up-name',
      '.upname a',
      '.name',
    ],
    titleSelectors: ['.bili-video-card__info--tit', 'p.title', 'h3'],

    // 播放页主视频
    watchUpLinks: '.up-info--right a.up-name, .up-info--left a[href*="space.bilibili.com/"], a.up-name',
    watchUpName: '.up-info--right a.up-name, a.up-name',
    watchTagLinks: '.video-tag-container a.tag-link, .video-tag-container .tag-link, a.tag-link',
    // 蓝色「话题/活动」标签（投稿时参加活动后自动带上，带蓝色 # 电视图标，排在标签行最前面）
    // 2026-12 实测播放页：.video-tag-container .topic-tag a.topic-link，href 为 m.bilibili.com/topic-detail?topic_id=...
    watchTopicLinks: '.video-tag-container .topic-tag a, .video-tag-container a.topic-link, .video-tag-container .topic-link, .topic-tag a.topic-link',
    // 卡片 DOM 上若出现话题标签（目前首页/搜索卡片不渲染，仅作兜底）
    cardTopicTextSelectors: ['.topic-tag .tag-txt', '.topic-link .tag-txt', '.topic-tag a'],
  };

  // -------------------------------------------------------------------------
  // 广告选择器（仅「去广告版」使用；主版本不读取）
  // 2026-12 实测：
  //  - 首页信息流广告卡：.bili-feed-card > .bili-video-card，带 [class*="bili-video-card__info--ad"] / a[href*="cm.bilibili.com"]，
  //    或 UP 主链接不是 space.bilibili.com（.bili-video-card__info--owner 全部正常卡都指向 space，可作广告特征）
  //  - 搜索页广告卡：.video-list.row 的直接子格（div.col_*）里有 cm.bilibili.com 链接或 .bili-video-card__info--ad
  //  - 播放页：#slide_ad（右侧滑块广告）、.ad-report（广告位 / 右下角推广浮层）、.activity-m-v1（活动卡）、
  //    .video-page-game-card-small（游戏推广卡）、.video-page-special-card-small、.video-card-ad-small、.strip-ad-stock（播放器下方广告占位）
  //  - 浮窗：.palette-button-adcard / .pop-ad / .adcard / .fixed-card（右下角「查看详情」等）
  // -------------------------------------------------------------------------
  BF.AD_SELECTORS = {
    // 信息流广告：明确的广告标记（先找标记，再由脚本向上归到卡片单元）
    feedMarks: [
      '[class*="bili-video-card__info--ad"]',
      '[class*="bili-video-card__info--creative-ad"]',
      '.bili-video-card__info--owner[href]:not([href*="space.bilibili.com"]):not([href*="cm.bilibili.com"])',
      // ---- v0.3.5：B 站新首页（laputa-home）的广告卡没有专用 ad class，改看卡片内部结构 ----
      // 广告角标是 .bili-video-card__stats 的直接子元素 .bili-video-card__stats--text（文字「广告」）；
      // 普通卡的播放 / 弹幕数字都嵌在 .bili-video-card__stats--left > .bili-video-card__stats--item 里，这个位置是 .bili-video-card__stats__duration
      '.bili-video-card__stats > .bili-video-card__stats--text',
      // 创作推广（小火箭）广告卡：对应位置是直接子元素 .bili-video-card__stats--icon
      '.bili-video-card__stats > .bili-video-card__stats--icon',
      // 广告推荐语 / 广告主链接（disable-hover）也只出现在广告卡
      '.bili-video-card__info--rcmd-text',
      '.bili-video-card__info--owner.disable-hover',
    ],
    // 信息流广告：被 cm 追踪链接包装的卡片——只有「没有 UP 主信息」的才是广告
    // （2026-12 实测：部分普通视频卡也会被 cm.bilibili.com 包装，但它们都带 .bili-video-card__info--owner；真广告卡没有 UP 主）
    feedCmMarks: ['a[href*="cm.bilibili.com"]'],
    feedOrganicHint: '.bili-video-card__info--owner',
    feedContainers: ['.brand-ad-list'],
    // 播放页广告位
    watch: [
      '#slide_ad',
      '.ad-report',
      '.activity-m-v1',
      '.video-page-special-card-small',
      '.video-page-game-card-small',
      '.video-card-ad-small',
      '.strip-ad-stock',
      '.strip-ad-stock-anchor',
    ],
    // 浮窗 / 侧边广告
    float: [
      '.palette-button-adcard',
      '.pop-ad',
      '.adcard',
      '.fixed-card',
    ],
  };
})(typeof globalThis !== 'undefined' ? globalThis : window);