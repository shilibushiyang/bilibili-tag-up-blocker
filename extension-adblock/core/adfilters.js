/*
 * B站标签与UP主屏蔽·去广告版 (bilibili-tag-up-blocker)
 * Copyright (c) 2026 shilibushiyang
 * Licensed under the PolyForm Noncommercial License 1.0.0 (see LICENSE).
 * Required Notice: Copyright (c) 2026 shilibushiyang
 */
/**
 * 轻量「外观过滤」规则引擎（纯 JS，零依赖，浏览器与 Node 均可加载）。
 *
 * 语法参考 Adblock Plus / AdGuard 的外观过滤（隐藏元素）写法，只实现本项目用得到的子集：
 *   bilibili.com##.ad-report      在 bilibili.com 及其子域名隐藏匹配 .ad-report 的元素
 *   ##.ad-banner                  所有站点通用
 *   a.com,b.com##.ad-box          多个域名
 *   ~a.com##.ad-box               排除某个域名
 *   bilibili.com#@#.ad-report     例外：同一域名上取消这条隐藏
 *   bilibili.com#?#.list > div:has(.ad)   #?# 扩展写法（:has 现代浏览器原生支持），按 ## 处理
 *   bilibili.com##div:-abp-has(.ad)       旧版 ABP 的 :-abp-has( 归一成 :has(
 *   ! 开头                        注释
 *
 * 不支持（parseAdRuleLine 返回 kind:'error' 并给出中文原因，不会静默放行）：
 *   网络规则（||domain^、/regex/、带 $option 的规则）
 *   scriptlet（#%# //scriptlet(...)）、:upward / :remove / :style / :matches-css / :has-text 等扩展语法
 *   通配符域名（*.a.com）、想隐藏整页（html / body / * / :root）或本插件自己的界面元素
 *
 * 规则匹配时只看当前 hostname：domain 命中自身或其子域名（www.bilibili.com 命中 bilibili.com）。
 */
(function (global) {
  'use strict';
  const BF = (global.BF = global.BF || {});

  const MARKERS = ['#@?#', '#@#', '#?#', '##'];
  const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
  const UNSUPPORTED_SELECTOR_RE = /:(-abp-contains|-abp-properties|contains|has-text|xpath|upward|remove|style|matches-css|matches-attr|matches-path|nth-ancestor|watch-attr|min-text-length|others|if|if-not|properties)\s*\(/i;

  function fail(raw, error) {
    return { kind: 'error', raw, error };
  }

  /** 找出最早出现的规则分隔符（#@?# / #@# / #?# / ##） */
  function findMarker(text) {
    let best = null;
    for (const m of MARKERS) {
      const i = text.indexOf(m);
      if (i < 0) continue;
      if (!best || i < best.index || (i === best.index && m.length > best.marker.length)) {
        best = { index: i, marker: m };
      }
    }
    return best;
  }

  function parseDomains(part) {
    const domains = [];
    const pieces = String(part || '').split(',');
    for (const piece of pieces) {
      let item = piece.trim().toLowerCase();
      if (!item) continue;
      let negate = false;
      if (item.startsWith('~')) {
        negate = true;
        item = item.slice(1);
      }
      if (!item) return { error: '域名写得不完整' };
      if (item.includes('*')) return { error: '域名不支持通配符' };
      if (!DOMAIN_RE.test(item)) return { error: '域名格式不对：' + item };
      domains.push({ name: item, negate });
    }
    return { domains };
  }

  /**
   * 解析一行规则。
   * @returns {{kind:'hide'|'allow', domains:{name:string,negate:boolean}[], selector:string, raw:string}
   *          | {kind:'ignore', reason:'empty'|'comment', raw:string}
   *          | {kind:'error', error:string, raw:string}}
   */
  function parseAdRuleLine(line) {
    const raw = String(line == null ? '' : line).trim();
    if (!raw) return { kind: 'ignore', reason: 'empty', raw };
    if (raw.startsWith('!')) return { kind: 'ignore', reason: 'comment', raw };

    const found = findMarker(raw);
    if (!found) return fail(raw, '只支持隐藏元素的规则，例如 ##.ad-box 或 bilibili.com##.ad-box');

    const domainPart = raw.slice(0, found.index).trim();
    let selector = raw.slice(found.index + found.marker.length).trim();
    const kind = found.marker.startsWith('#@') ? 'allow' : 'hide';

    if (!selector) return fail(raw, '## 后面缺少选择器');
    if (/[{}\r\n;]|<[a-z/]/i.test(selector)) return fail(raw, '选择器里有不支持的字符');
    if (UNSUPPORTED_SELECTOR_RE.test(selector)) return fail(raw, '暂不支持这种扩展写法，只用普通 CSS 选择器或 :has(...)');

    // 兼容旧版 Adblock Plus 的 :-abp-has(
    selector = selector.replace(/:-abp-has\(/gi, ':has(');

    // 保护：不允许隐藏整页或本插件自己的界面
    if (/^(\*|html|body|:root)$/i.test(selector)) return fail(raw, '不能隐藏整页（html / body）');
    if (/(^|[\s>+~,(])#?bfa?-(picker|adb|watch|picker-toast)/.test(selector) || /#bfa?-|\.bfa?-/.test(selector)) {
      return fail(raw, '不能用于本插件自己的界面元素');
    }

    const dom = parseDomains(domainPart);
    if (dom.error) return fail(raw, dom.error);

    return { kind, domains: dom.domains, selector, raw };
  }

  /**
   * 编译多行规则（内置规则表 / 自定义规则）。
   * @param {string[]} lines
   * @returns {{rules:object[], errors:{line:number, text:string, error:string}[], ignored:number}}
   */
  function compileAdRules(lines) {
    const rules = [];
    const errors = [];
    let ignored = 0;
    const list = Array.isArray(lines) ? lines : [];
    for (let i = 0; i < list.length; i += 1) {
      const parsed = parseAdRuleLine(list[i]);
      if (parsed.kind === 'hide' || parsed.kind === 'allow') rules.push(parsed);
      else if (parsed.kind === 'error') errors.push({ line: i, text: parsed.raw, error: parsed.error });
      else ignored += 1;
    }
    return { rules, errors, ignored };
  }

  /** bilibili.com 命中 www.bilibili.com / search.bilibili.com / bilibili.com 自身 */
  function hostMatchesDomain(hostname, domain) {
    const host = String(hostname || '').toLowerCase();
    const dom = String(domain || '').toLowerCase();
    if (!host || !dom) return false;
    return host === dom || host.endsWith('.' + dom);
  }

  function ruleAppliesToHost(rule, hostname) {
    if (!rule || !Array.isArray(rule.domains)) return false;
    let hasPositive = false;
    let positiveOk = false;
    for (const d of rule.domains) {
      const hit = hostMatchesDomain(hostname, d.name);
      if (d.negate) {
        if (hit) return false; // 命中排除域名 → 整条规则不生效
      } else {
        hasPositive = true;
        if (hit) positiveOk = true;
      }
    }
    if (!hasPositive) return true; // ##selector：通用规则
    return positiveOk;
  }

  /**
   * 当前域名下最终生效的选择器列表：先收集 hide，再用同域名的 #@# 例外抵消。
   * @param {object[]} rules compileAdRules().rules
   * @param {string} hostname location.hostname
   * @returns {string[]} 去重后的选择器
   */
  function selectorsForHost(rules, hostname) {
    const hides = [];
    const hideSet = new Set();
    const allows = new Set();
    for (const rule of Array.isArray(rules) ? rules : []) {
      if (!rule || !ruleAppliesToHost(rule, hostname)) continue;
      if (rule.kind === 'allow') allows.add(rule.selector);
      else if (!hideSet.has(rule.selector)) {
        hideSet.add(rule.selector);
        hides.push(rule.selector);
      }
    }
    return hides.filter((sel) => !allows.has(sel));
  }

  /** 由选择器列表拼出注入用的 CSS（只做隐藏） */
  function buildAdCss(selectors) {
    const list = Array.isArray(selectors) ? selectors : [];
    return list.map((sel) => String(sel).trim()).filter(Boolean).map((sel) => sel + ' { display: none !important; }').join('\n');
  }

  /**
   * 把任意文本（弹窗 textarea）拆成规则行。规则里不会有换行，所以按行拆即可。
   * @returns {string[]}
   */
  function splitRuleText(text) {
    return String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  }

  /** 清理自定义规则文本：去首尾空白、统一换行、丢弃空行与注释、去重（保持原顺序），超长截断 */
  const CUSTOM_RULES_MAX = 8000;
  function normalizeCustomRules(input) {
    const seen = new Set();
    const out = [];
    for (const line of splitRuleText(input)) {
      const t = line.trim();
      if (!t || t.startsWith('!')) continue;
      if (seen.has(t)) continue;
      seen.add(t);
      out.push(t);
    }
    let text = out.join('\n');
    if (text.length > CUSTOM_RULES_MAX) text = text.slice(0, CUSTOM_RULES_MAX);
    return text;
  }

  BF.AD_RULE_CUSTOM_MAX = CUSTOM_RULES_MAX;
  BF.parseAdRuleLine = parseAdRuleLine;
  BF.compileAdRules = compileAdRules;
  BF.hostMatchesDomain = hostMatchesDomain;
  BF.ruleAppliesToHost = ruleAppliesToHost;
  BF.selectorsForHost = selectorsForHost;
  BF.buildAdCss = buildAdCss;
  BF.splitRuleText = splitRuleText;
  BF.normalizeCustomRules = normalizeCustomRules;

  if (typeof module !== 'undefined' && module.exports) module.exports = BF;
})(typeof globalThis !== 'undefined' ? globalThis : window);