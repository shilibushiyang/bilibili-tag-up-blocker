/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
/**
 * 纯规则引擎：不依赖 DOM、不依赖 chrome.*，可在扩展 / 油猴 / 桌面壳 / Node 测试中复用。
 * 所有对外函数挂在 globalThis.BF 上。
 */
(function (global) {
  'use strict';
  const BF = (global.BF = global.BF || {});

  /** 全半角归一 + 去空白 + 小写，用于标签与 UP 名的精确比较 */
  function normalize(value) {
    return String(value == null ? '' : value)
      .normalize('NFKC')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  /**
   * 内置「创作激励」规则：命中活动激励类标签 / 活动话题名。
   * 实测：B 站投稿时参加的「创作激励 / 扶持计划 / 有奖征文」等活动，会以蓝色话题标签的形式出现在视频标签里。
   */
  const INCENTIVE_RE = /创作激励|创作者激励|激励计划|激励金|扶持计划|征文|有奖/;

  /**
   * 分区引流卡片角标：首页推荐流里穿插的「非 UP 投稿视频」卡片（课堂 / 电影 / 综艺 / 直播等）。
   * 2026-12 实测：卡片单元为 .floor-single-card，角标文字在 .cover-container .badge > .floor-title；
   * 直播推荐卡还有 .bili-live-card（位于 .bili-feed-card 内）。
   */
  const PROMO_BADGES = ['直播', '番剧', '电影', '国创', '综艺', '课堂', '电视剧', '纪录片', '漫画'];

  const REGEX_FLAGS = /^[imsu]*$/;

  /**
   * 解析单个标签输入。
   * @returns {{ok:true, kind:'text'|'regex', raw:string, value?:string, pattern?:string, flags?:string} | {ok:false, error:string}}
   */
  function parseTagInput(input) {
    const text = String(input == null ? '' : input).trim();
    if (!text) return { ok: false, error: '请输入内容' };
    if (text.length > 120) return { ok: false, error: '内容过长（最多 120 字）' };
    if (text.startsWith('/')) {
      const last = text.lastIndexOf('/');
      if (last <= 0) return { ok: false, error: '正则需要写成 /关键词/ 的形式' };
      const pattern = text.slice(1, last);
      const flags = text.slice(last + 1);
      if (!pattern) return { ok: false, error: '正则内容不能为空' };
      if (!REGEX_FLAGS.test(flags)) return { ok: false, error: '正则修饰符仅支持 i / m / s / u' };
      try {
        // eslint-disable-next-line no-new
        new RegExp(pattern, flags);
      } catch (err) {
        return { ok: false, error: '正则写法有误，请检查括号或转义是否完整' };
      }
      return { ok: true, kind: 'regex', raw: '/' + pattern + '/' + flags, pattern, flags };
    }
    const value = normalize(text);
    if (!value) return { ok: false, error: '请输入内容' };
    return { ok: true, kind: 'text', raw: text, value };
  }

  /**
   * 解析 UP 主输入：支持 UP 名称、纯数字 UID、空间链接。
   */
  function parseUpInput(input) {
    const text = String(input == null ? '' : input).trim();
    if (!text) return { ok: false, error: '请输入 UP 主名称、UID 或空间链接' };
    if (text.length > 160) return { ok: false, error: '内容过长' };
    const link = text.match(/space\.bilibili\.com\/(\d{1,20})/i);
    if (link) return { ok: true, kind: 'uid', raw: link[1], value: link[1] };
    if (/^\d{1,20}$/.test(text)) return { ok: true, kind: 'uid', raw: text, value: text };
    const value = normalize(text);
    return { ok: true, kind: 'name', raw: text, value };
  }

  /** 去重用的 key */
  function tagKey(input) {
    const parsed = parseTagInput(input);
    if (!parsed.ok) return null;
    return parsed.kind === 'regex' ? 're:' + parsed.pattern + '/' + parsed.flags : 'text:' + parsed.value;
  }
  function upKey(input) {
    const parsed = parseUpInput(input);
    if (!parsed.ok) return null;
    return parsed.kind === 'uid' ? 'uid:' + parsed.value : 'name:' + parsed.value;
  }

  /** 编译配置里的标签规则，丢弃无法解析的项 */
  function compileTagRules(tagStrings) {
    const rules = [];
    for (const raw of tagStrings || []) {
      const parsed = parseTagInput(raw);
      if (!parsed.ok) continue;
      if (parsed.kind === 'regex') {
        let re;
        try {
          re = new RegExp(parsed.pattern, parsed.flags);
        } catch (err) {
          continue;
        }
        rules.push({ raw: parsed.raw, kind: 'regex', test: (tag) => re.test(String(tag == null ? '' : tag)) });
      } else {
        rules.push({ raw: parsed.raw, kind: 'text', test: (tag) => normalize(tag) === parsed.value });
      }
    }
    return rules;
  }

  /** 编译 UP 主规则 */
  function compileUpRules(upStrings) {
    const uids = new Set();
    const names = new Set();
    const rules = [];
    for (const raw of upStrings || []) {
      const parsed = parseUpInput(raw);
      if (!parsed.ok) continue;
      const display = parsed.kind === 'uid' ? 'UID ' + parsed.value : parsed.raw;
      if (parsed.kind === 'uid') {
        if (uids.has(parsed.value)) continue;
        uids.add(parsed.value);
        rules.push({ raw: display, kind: 'uid', uid: parsed.value });
      } else {
        if (names.has(parsed.value)) continue;
        names.add(parsed.value);
        rules.push({ raw: display, kind: 'name', name: parsed.value });
      }
    }
    return { rules, uids, names };
  }

  /** 编译整份配置 */
  function compileConfig(config) {
    const cfg = config || {};
    const tagRules = compileTagRules(cfg.tags);
    const up = compileUpRules(cfg.ups);
    const blockIncentive = !!cfg.blockIncentive;
    const blockAllTopics = !!cfg.blockAllTopics;
    const blockPromo = !!cfg.blockPromo;
    // 广告拦截（仅去广告版会配置；主版本没有这些字段，恒为 false）
    const adblock = !!cfg.adblock;
    return {
      tagRules,
      upRules: up.rules,
      upUids: up.uids,
      upNames: up.names,
      blockIncentive,
      blockAllTopics,
      blockPromo,
      adblock,
      adsFeed: adblock && cfg.adsFeed !== false,
      adsWatch: adblock && cfg.adsWatch !== false,
      adsFloat: adblock && cfg.adsFloat !== false,
      needsTags: tagRules.length > 0 || blockIncentive || blockAllTopics,
    };
  }

  /**
   * 判定一个视频是否命中屏蔽规则。
   * @param {ReturnType<typeof compileConfig>} compiled
   * @param {{uid?:string|number, upName?:string, tags?:string[], topicTags?:string[], text?:string, promoBadge?:string}} info
   *        tags：全部标签名（含话题）；topicTags：其中的蓝色「话题/活动」标签名（接口 tag_type === 'topic' 或播放页 .topic-link）；
   *        promoBadge：分区引流卡片的角标文字（课堂 / 电影 / 综艺 / 直播等）
   * @returns {null | {by:'up'|'tag'|'incentive'|'topic'|'promo', label:string}}
   */
  function evaluateCard(compiled, info) {
    if (!compiled) return null;
    const data = info || {};
    const uid = data.uid == null ? '' : String(data.uid);
    const upName = normalize(data.upName);

    // 分区引流卡片：只要角标在名单里就命中（不查标签、不看 UP）
    const promoBadge = String(data.promoBadge == null ? '' : data.promoBadge).trim();
    if (compiled.blockPromo && promoBadge && PROMO_BADGES.includes(promoBadge)) {
      return { by: 'promo', label: promoBadge };
    }

    if (compiled.upUids && uid && compiled.upUids.has(uid)) {
      const rule = compiled.upRules.find((r) => r.kind === 'uid' && r.uid === uid);
      return { by: 'up', label: rule ? rule.raw : 'UID ' + uid };
    }
    if (compiled.upNames && upName && compiled.upNames.has(upName)) {
      const rule = compiled.upRules.find((r) => r.kind === 'name' && r.name === upName);
      return { by: 'up', label: rule ? rule.raw : upName };
    }

    const tags = Array.isArray(data.tags) ? data.tags : [];
    const topicTags = Array.isArray(data.topicTags) ? data.topicTags : [];
    for (const rule of compiled.tagRules || []) {
      for (const tag of tags) {
        if (rule.test(tag)) return { by: 'tag', label: rule.raw };
      }
      for (const topic of topicTags) {
        if (rule.test(topic)) return { by: 'tag', label: rule.raw };
      }
    }

    if (compiled.blockIncentive) {
      for (const tag of tags) {
        if (INCENTIVE_RE.test(String(tag == null ? '' : tag))) return { by: 'incentive', label: String(tag) };
      }
      for (const topic of topicTags) {
        if (INCENTIVE_RE.test(String(topic == null ? '' : topic))) return { by: 'incentive', label: String(topic) };
      }
      if (data.text && String(data.text).includes('创作激励')) {
        return { by: 'incentive', label: '创作激励' };
      }
    }

    if (compiled.blockAllTopics) {
      for (const topic of topicTags) {
        if (topic) return { by: 'topic', label: String(topic) };
      }
    }
    return null;
  }

  BF.normalize = normalize;
  BF.INCENTIVE_RE = INCENTIVE_RE;
  BF.PROMO_BADGES = PROMO_BADGES;
  BF.parseTagInput = parseTagInput;
  BF.parseUpInput = parseUpInput;
  BF.tagKey = tagKey;
  BF.upKey = upKey;
  BF.compileTagRules = compileTagRules;
  BF.compileUpRules = compileUpRules;
  BF.compileConfig = compileConfig;
  BF.evaluateCard = evaluateCard;

  if (typeof module !== 'undefined' && module.exports) module.exports = BF;
})(typeof globalThis !== 'undefined' ? globalThis : window);