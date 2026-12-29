// 去广告版规则与配置单元测试（无需浏览器）：node tests/unit-rules-adblock.test.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } } };
const require = createRequire(import.meta.url);
const BF = require('../extension-adblock/core/rules.js');
require('../extension-adblock/core/adfilters.js');
require('../extension-adblock/core/adblock-rules.js');
require('../extension-adblock/core/config.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (err) { fail += 1; console.log('FAIL', name, '→', err.message); }
}

test('去广告版默认配置：广告拦截总开关与三个分类默认开启，其余屏蔽开关默认关闭', () => {
  const n = BF.normalizeConfig(null);
  assert.equal(n.enabled, true);
  assert.equal(BF.DEFAULT_CONFIG.enabled, true);
  assert.equal(BF.normalizeConfig({ enabled: false }).enabled, false);
  assert.equal(BF.normalizeConfig({ enabled: 0 }).enabled, false);
  assert.equal(BF.normalizeConfig({ enabled: 'yes' }).enabled, true);
  assert.equal(n.adblock, true);
  assert.equal(n.adsFeed, true);
  assert.equal(n.adsWatch, true);
  assert.equal(n.adsFloat, true);
  assert.equal(n.blockIncentive, false);
  assert.equal(n.blockAllTopics, false);
  assert.equal(n.blockPromo, false);
  assert.deepEqual(n.tags, []);
  assert.deepEqual(n.ups, []);
  assert.equal(BF.DEFAULT_CONFIG.adblock, true);
});

test('去广告版配置清洗：显式关闭的分类保留 false，缺失字段取默认值', () => {
  const n = BF.normalizeConfig({ adblock: true, adsFeed: false, adsWatch: 0, tags: ['原神'] });
  assert.equal(n.adblock, true);
  assert.equal(n.adsFeed, false);
  assert.equal(n.adsWatch, false);
  assert.equal(n.adsFloat, true);
  assert.deepEqual(n.tags, ['原神']);
  const off = BF.normalizeConfig({ adblock: false });
  assert.equal(off.adblock, false);
});

test('广告拦截编译：总开关与分类开关联动', () => {
  const all = BF.compileConfig({ adblock: true, adsFeed: true, adsWatch: true, adsFloat: true });
  assert.equal(all.adblock, true);
  assert.equal(all.adsFeed, true);
  assert.equal(all.adsWatch, true);
  assert.equal(all.adsFloat, true);
  const off = BF.compileConfig({ adblock: false, adsFeed: true, adsWatch: true, adsFloat: true });
  assert.equal(off.adblock, false);
  assert.equal(off.adsFeed, false);
  assert.equal(off.adsWatch, false);
  assert.equal(off.adsFloat, false);
  const partial = BF.compileConfig({ adblock: true, adsFeed: false, adsWatch: true, adsFloat: false });
  assert.equal(partial.adsFeed, false);
  assert.equal(partial.adsWatch, true);
  assert.equal(partial.adsFloat, false);
});

test('去广告版同样支持分区引流 / 标签 / UP / 创作激励', () => {
  const c = BF.compileConfig({ tags: ['原神'], ups: ['6846030'], blockIncentive: true, blockPromo: true, adblock: true });
  assert.equal(BF.evaluateCard(c, { promoBadge: '课堂' }).by, 'promo');
  assert.equal(BF.evaluateCard(c, { uid: '6846030' }).by, 'up');
  assert.equal(BF.evaluateCard(c, { tags: ['原神'] }).by, 'tag');
  assert.equal(BF.evaluateCard(c, { tags: ['原神UP主激励计划'] }).by, 'incentive');
});

test('去广告版选择器登记表：广告选择器存在且主版本与去广告版共用同一套选择器', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  require('../extension-adblock/core/selectors.js');
  assert.ok(BF.AD_SELECTORS && Array.isArray(BF.AD_SELECTORS.feedMarks) && BF.AD_SELECTORS.feedMarks.length >= 3);
  assert.ok(BF.AD_SELECTORS.watch.includes('#slide_ad'));
  assert.ok(BF.AD_SELECTORS.float.includes('.palette-button-adcard'));
  assert.ok(BF.SELECTORS.promoBadgeSelectors.length > 0);
  const a = fs.readFileSync(path.join(root, 'extension', 'core', 'selectors.js'), 'utf8');
  const b = fs.readFileSync(path.join(root, 'extension-adblock', 'core', 'selectors.js'), 'utf8');
  assert.equal(a, b);
  const ra = fs.readFileSync(path.join(root, 'extension', 'core', 'rules.js'), 'utf8');
  const rb = fs.readFileSync(path.join(root, 'extension-adblock', 'core', 'rules.js'), 'utf8');
  assert.equal(ra, rb);
});

test('外观过滤规则解析：domain##selector / 通用 / 例外 / 排除域名 / #?# / :-abp-has / 注释', () => {
  const p1 = BF.parseAdRuleLine('bilibili.com##.ad-report');
  assert.equal(p1.kind, 'hide');
  assert.deepEqual(p1.domains, [{ name: 'bilibili.com', negate: false }]);
  assert.equal(p1.selector, '.ad-report');
  const p2 = BF.parseAdRuleLine('##.ad-box');
  assert.equal(p2.kind, 'hide');
  assert.deepEqual(p2.domains, []);
  const p3 = BF.parseAdRuleLine('www.bilibili.com#@#.ad-report');
  assert.equal(p3.kind, 'allow');
  assert.equal(p3.selector, '.ad-report');
  const p4 = BF.parseAdRuleLine('a.com, ~b.a.com##.x');
  assert.deepEqual(p4.domains.map((d) => [d.name, d.negate]), [['a.com', false], ['b.a.com', true]]);
  const p5 = BF.parseAdRuleLine('search.bilibili.com#?#.video-list > div:has(a[href*="cm"])');
  assert.equal(p5.kind, 'hide');
  assert.equal(p5.selector, '.video-list > div:has(a[href*="cm"])');
  const p6 = BF.parseAdRuleLine('bilibili.com##div:-abp-has(.ad)');
  assert.equal(p6.selector, 'div:has(.ad)');
  assert.equal(BF.parseAdRuleLine('! 注释').kind, 'ignore');
  assert.equal(BF.parseAdRuleLine('   ').kind, 'ignore');
});

test('外观过滤规则解析：不支持的写法给出明确错误（网络规则 / scriptlet / 扩展写法 / 危险选择器）', () => {
  const bad = [
    '||api.bilibili.com/x/ad/',
    'example.com##.x:upward(2)',
    'bilibili.com##.x:has-text(广告)',
    'bilibili.com##.x:remove()',
    'bilibili.com##body',
    '##html',
    '##*',
    'bilibili.com##',
    '*.bilibili.com##.x',
    '##.x { color: red }',
    'bilibili.com#%#//scriptlet("json-prune", "a")',
    '##.bfa-hidden',
    '##.bfa-hidden',
    '##.bfa-picker',
  ];
  for (const line of bad) {
    const r = BF.parseAdRuleLine(line);
    assert.equal(r.kind, 'error', line + ' 应当是 error，实际：' + JSON.stringify(r));
    assert.ok(typeof r.error === 'string' && r.error.length > 0, line + ' 缺少错误提示');
  }
});

test('外观过滤规则：域名匹配（含子域名、精确边界）与 #@# 例外抵消、~ 排除', () => {
  assert.equal(BF.hostMatchesDomain('www.bilibili.com', 'bilibili.com'), true);
  assert.equal(BF.hostMatchesDomain('bilibili.com', 'bilibili.com'), true);
  assert.equal(BF.hostMatchesDomain('search.bilibili.com', 'bilibili.com'), true);
  assert.equal(BF.hostMatchesDomain('notbilibili.com', 'bilibili.com'), false);
  assert.equal(BF.hostMatchesDomain('bilibili.com.evil.com', 'bilibili.com'), false);
  assert.equal(BF.hostMatchesDomain('WWW.Bilibili.COM', 'bilibili.com'), true);
  const compiled = BF.compileAdRules([
    'bilibili.com##.ad',
    'bilibili.com##.ad2',
    'search.bilibili.com##.only-search',
    'bilibili.com#@#.ad',
    '~www.bilibili.com##.no-www',
    '##.generic',
  ]);
  assert.equal(compiled.errors.length, 0);
  const s = BF.selectorsForHost(compiled.rules, 'search.bilibili.com');
  assert.ok(!s.includes('.ad') && s.includes('.ad2') && s.includes('.only-search') && s.includes('.no-www') && s.includes('.generic'));
  const s2 = BF.selectorsForHost(compiled.rules, 'www.bilibili.com');
  assert.ok(!s2.includes('.ad') && s2.includes('.ad2') && !s2.includes('.only-search') && !s2.includes('.no-www') && s2.includes('.generic'));
  const s3 = BF.selectorsForHost(compiled.rules, 'example.com');
  assert.ok(!s3.includes('.ad2') && s3.includes('.only-search') === false && s3.includes('.no-www') && s3.includes('.generic'));
});

test('外观过滤规则：compileAdRules 汇报错误行号 / 忽略注释与空行；buildAdCss 生成 display:none!important', () => {
  const c = BF.compileAdRules(['', '! hi', 'bilibili.com##.a', '||foo.com^', '##.b']);
  assert.equal(c.rules.length, 2);
  assert.equal(c.ignored, 2);
  assert.equal(c.errors.length, 1);
  assert.equal(c.errors[0].line, 3);
  assert.ok(/只支持隐藏元素/.test(c.errors[0].error));
  assert.equal(BF.buildAdCss(['.a', '.b']), '.a { display: none !important; }\n.b { display: none !important; }');
  assert.equal(BF.buildAdCss([]), '');
});

test('内置规则表：三个分类齐全、全部能编译、每条都限定在 bilibili 域名', () => {
  assert.deepEqual(Object.keys(BF.ADBLOCK_RULES).sort(), ['feed', 'float', 'watch']);
  let total = 0;
  for (const cat of ['feed', 'watch', 'float']) {
    const list = BF.ADBLOCK_RULES[cat];
    assert.ok(list.length >= 8, cat + ' 规则太少：' + list.length);
    const r = BF.compileAdRules(list);
    assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
    assert.equal(r.rules.length, list.length);
    for (const rule of r.rules) {
      assert.ok(rule.domains.some((d) => d.name.endsWith('bilibili.com')), '未限定 B 站域名：' + rule.raw);
    }
    const hits = BF.selectorsForHost(r.rules, 'www.bilibili.com');
    assert.ok(hits.length >= 4, cat + ' 在 www.bilibili.com 生效规则太少：' + hits.length);
    total += list.length;
  }
  assert.ok(total >= 30, '内置规则总数：' + total);
});

test('自定义规则清洗：去空行 / 注释 / 重复，保持顺序，超长截断', () => {
  const text = '##.a\n\n! note\nbilibili.com##.b\n##.a\n';
  assert.equal(BF.normalizeCustomRules(text), '##.a\nbilibili.com##.b');
  assert.equal(BF.normalizeCustomRules('##.' + 'x'.repeat(9000)).length, BF.AD_RULE_CUSTOM_MAX);
  assert.equal(BF.normalizeCustomRules(null), '');
});

test('配置新增 customAdRules：默认空字符串，保留并规整文本，非字符串置空', () => {
  assert.equal(BF.normalizeConfig(null).customAdRules, '');
  assert.equal(BF.DEFAULT_CONFIG.customAdRules, '');
  assert.equal(BF.normalizeConfig({ customAdRules: '##.a\n##.a\n' }).customAdRules, '##.a');
  assert.equal(BF.normalizeConfig({ customAdRules: 123 }).customAdRules, '');
});

test('去广告版 manifest：v0.4.2，中英文本地化（default_locale=zh_CN），内容脚本加载 adfilters / adblock-rules；弹窗不显示自定义规则界面但保留底层能力，右上角有总开关图标', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const m = JSON.parse(fs.readFileSync(path.join(root, 'extension-adblock', 'manifest.json'), 'utf8'));
  assert.equal(m.version, '0.4.2');
  // 本地化：默认简体中文，商店包才能被 Partner Center 识别为 Chinese (Simplified)，中文搜索才会有中文列表
  assert.equal(m.default_locale, 'zh_CN');
  assert.equal(m.name, '__MSG_extensionName__');
  assert.equal(m.description, '__MSG_extensionDescription__');
  assert.equal(m.homepage_url, 'https://github.com/shilibushiyang/bilibili-tag-up-blocker');
  const zh = JSON.parse(fs.readFileSync(path.join(root, 'extension-adblock', '_locales', 'zh_CN', 'messages.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(root, 'extension-adblock', '_locales', 'en', 'messages.json'), 'utf8'));
  assert.equal(zh.extensionName.message, 'B站标签与UP主屏蔽·去广告版');
  assert.ok(zh.extensionShortName.message.length > 0 && zh.extensionShortName.message.length <= 12);
  assert.ok(zh.extensionDescription.message.length > 0 && zh.extensionDescription.message.length <= 132);
  assert.ok(zh.extensionDescription.message.includes('广告拦截') && zh.extensionDescription.message.includes('哔哩哔哩'));
  // 简介不再声称弹窗里已隐藏的「自定义规则 / 点选页面元素」
  assert.ok(!/自定义规则|点选|选取页面元素/.test(zh.extensionDescription.message));
  assert.ok(en.extensionName.message && en.extensionDescription.message.length <= 132 && en.extensionShortName.message.length <= 12);
  assert.ok(m.content_scripts[0].js.includes('core/adfilters.js'));
  assert.ok(m.content_scripts[0].js.includes('core/adblock-rules.js'));
  assert.ok(m.content_scripts[0].js.indexOf('core/adfilters.js') < m.content_scripts[0].js.indexOf('core/config.js'));
  const html = fs.readFileSync(path.join(root, 'extension-adblock', 'popup', 'popup.html'), 'utf8');
  // 总开关图标在 header 里（右上角）
  const headerHtml = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  assert.ok(headerHtml.includes('id="masterToggle"'));
  assert.ok(headerHtml.includes('id="headerSub"'));
  // 弹窗界面不再出现「自定义规则」「选取页面元素」
  assert.ok(!html.includes('customRules'));
  assert.ok(!html.includes('pickElement'));
  assert.ok(!html.includes('自定义规则'));
  assert.ok(!html.includes('选取页面元素'));
  assert.ok(!html.includes('../core/adfilters.js'));
  // 底层能力还在：配置文件、引擎、内置规则、内容脚本的拾取器
  const config = fs.readFileSync(path.join(root, 'extension-adblock', 'core', 'config.js'), 'utf8');
  assert.ok(config.includes('customAdRules'));
  const content = fs.readFileSync(path.join(root, 'extension-adblock', 'content', 'content.js'), 'utf8');
  assert.ok(content.includes("'bf:pickerStart'"));
  assert.ok(content.includes('applyAdCss'));
  assert.ok(content.includes('selectorsForHost'));
  // 弹窗不加载 adfilters.js 时 normalizeConfig 仍可用（原样保留 customAdRules 文本，不能抛错）
  const savedN = BF.normalizeCustomRules;
  delete BF.normalizeCustomRules;
  const nNoEngine = BF.normalizeConfig({ adblock: false, customAdRules: 'bilibili.com##.ad-box' });
  BF.normalizeCustomRules = savedN;
  assert.equal(nNoEngine.adblock, false);
  assert.equal(nNoEngine.customAdRules, 'bilibili.com##.ad-box');
  // 主版本（无广告拦截）本轮未动：弹窗与版本保持 v0.2.4
  const mainManifest = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8'));
  assert.equal(mainManifest.version, '0.2.4');
  const mainHtml = fs.readFileSync(path.join(root, 'extension', 'popup', 'popup.html'), 'utf8');
  assert.ok(mainHtml.includes('首页带「课堂」「电影」「综艺」「直播」'));
});

test('DOM 标记隔离：去广告版只用 bfa- 命名空间，不再与主版共享 .bf-hidden / data-bf-owned（防止两版同装时互相拆台导致页面闪烁）', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const content = fs.readFileSync(path.join(root, 'extension-adblock', 'content', 'content.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'extension-adblock', 'content', 'content.css'), 'utf8');
  // 去广告版：不再写入主版的 DOM 标记
  assert.ok(!content.includes('bf-hidden'));
  assert.ok(!content.includes('data-bf-owned'));
  assert.ok(!content.includes('data-bf-ad-'));
  // 只允许只读探测主版提示条（getElementById('bf-watch-notice')），不允许出现 #bf- 选择器字面量
  assert.ok(!content.includes("'#bf-") && !content.includes('"#bf-') && !content.includes('`#bf-'));
  assert.ok(!/#bf-/.test(css));
  assert.ok(!content.includes('bf-adblock-style'));
  assert.ok(!css.includes('.bf-hidden'));
  // 去广告版：使用自己的命名空间
  assert.ok(content.includes("const HIDDEN_CLASS = 'bfa-hidden'"));
  assert.ok(content.includes('bfaOwned'));
  assert.ok(content.includes('bfaAdOwned'));
  assert.ok(content.includes("const AD_STYLE_ID = 'bfa-adblock-style'"));
  assert.ok(content.includes("const NOTICE_ID = 'bfa-watch-notice'"));
  assert.ok(css.includes('.bfa-hidden'));
  assert.ok(css.includes('#bfa-watch-notice'));
  // 主版文件保持 v0.2.4 的 bf- 标记不变（主版仍未改动）
  const mainContent = fs.readFileSync(path.join(root, 'extension', 'content', 'content.js'), 'utf8');
  const mainCss = fs.readFileSync(path.join(root, 'extension', 'content', 'content.css'), 'utf8');
  assert.ok(mainContent.includes("const HIDDEN_CLASS = 'bf-hidden'"));
  assert.ok(mainContent.includes('root.dataset.bfOwned'));
  assert.ok(!mainContent.includes('bfa-hidden'));
  assert.ok(mainCss.includes('.bf-hidden'));
  assert.ok(!mainCss.includes('.bfa-hidden'));
  // core/rules.js、core/selectors.js 两版必须仍逐字节相同
  for (const rel of ['core/rules.js', 'core/selectors.js']) {
    assert.equal(
      fs.readFileSync(path.join(root, 'extension', rel), 'utf8'),
      fs.readFileSync(path.join(root, 'extension-adblock', rel), 'utf8'),
      rel + ' 两版必须逐字节相同'
    );
  }
});

test('内容脚本自带「孤儿自停」保护（v0.3.4）：扩展重载 / 停用后旧实例的 chrome.runtime.id 变成 undefined，各入口直接 retire() 不再动页面', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const content = fs.readFileSync(path.join(root, 'extension-adblock', 'content', 'content.js'), 'utf8');
  // 检测手段：chrome.runtime.id 还在不在
  assert.ok(content.includes('function isContextAlive()'));
  assert.ok(/chrome\.runtime\s*&&\s*chrome\.runtime\.id/.test(content));
  // 退役动作：清定时器 / 断开观察者 / 摘监听器
  assert.ok(content.includes('function retire()'));
  assert.ok(content.includes('mo.disconnect()'));
  assert.ok(content.includes('io.disconnect()'));
  assert.ok(content.includes('clearInterval(urlTimer)'));
  // 关键入口都要先过一遍 isContextAlive（少了任何一个，孤儿实例又能把新实例隐藏的广告还原掉）
  for (const fn of ['scan', 'scheduleScan', 'onStorageChanged', 'onUrlChange']) {
    const m = new RegExp('function ' + fn + '\\([^)]*\\) \\{[\\s\\S]{0,400}?isContextAlive\\(\\)', 'm');
    assert.ok(m.test(content), fn + ' 入口缺少 isContextAlive 检查');
  }
  assert.ok(content.includes('isContextAlive()) { retire(); return; }'));
  // 调试入口暴露 retired 状态，便于排障与测试
  assert.ok(/retired,\s*\n\s*scans: scanCount/.test(content));
  // 主版本（v0.2.4）本轮未动，不应带这组新函数
  const mainContent = fs.readFileSync(path.join(root, 'extension', 'content', 'content.js'), 'utf8');
  assert.ok(!mainContent.includes('isContextAlive'));
});

test('新首页信息流广告卡（v0.3.5）：没有 bili-video-card__info--ad 专用 class 时，靠 stats 区结构 / 广告推荐语 / 广告主链接识别', () => {
  require('../extension-adblock/core/selectors.js');
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  // 1) CSS 规则：新首页广告卡的标记（stats 直接子元素 stats--text / stats--icon；rcmd-text；owner.disable-hover）
  const feed = BF.ADBLOCK_RULES.feed;
  const expectRules = [
    'bilibili.com##.bili-feed-card:has(.bili-video-card__stats > .bili-video-card__stats--text)',
    'bilibili.com##.feed-card:has(.bili-video-card__stats > .bili-video-card__stats--text)',
    'bilibili.com##.bili-feed-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)',
    'bilibili.com##.feed-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)',
    'bilibili.com##.bili-feed-card:has(.bili-video-card__info--rcmd-text)',
    'bilibili.com##.feed-card:has(.bili-video-card__info--rcmd-text)',
    'bilibili.com##.bili-feed-card:has(.bili-video-card__info--owner.disable-hover)',
    'bilibili.com##.feed-card:has(.bili-video-card__info--owner.disable-hover)',
    'bilibili.com##.bili-video-card:has(.bili-video-card__stats > .bili-video-card__stats--text)',
    'bilibili.com##.bili-video-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)',
    'bilibili.com##.bili-video-card:has(.bili-video-card__info--rcmd-text)',
    'bilibili.com##.bili-video-card:has(.bili-video-card__info--owner.disable-hover)',
    'search.bilibili.com##.video-list > div:has(.bili-video-card__stats > .bili-video-card__stats--text)',
  ];
  for (const r of expectRules) assert.ok(feed.includes(r), 'ADBLOCK_RULES.feed 缺少：' + r);
  // 全部能编译，且在 www.bilibili.com / search.bilibili.com 生效
  const compiled = BF.compileAdRules(feed);
  assert.equal(compiled.errors.length, 0, JSON.stringify(compiled.errors));
  const onWww = BF.selectorsForHost(compiled.rules, 'www.bilibili.com');
  const onSearch = BF.selectorsForHost(compiled.rules, 'search.bilibili.com');
  assert.ok(onWww.includes('.bili-feed-card:has(.bili-video-card__stats > .bili-video-card__stats--text)'));
  assert.ok(onWww.includes('.bili-video-card:has(.bili-video-card__stats > .bili-video-card__stats--icon)'));
  assert.ok(onSearch.includes('.video-list > div:has(.bili-video-card__stats > .bili-video-card__stats--text)'));
  // 不误伤普通卡：不能有「只按 .bili-video-card__stats--text / .bili-video-card__stats--icon / .bili-video-card__stats 本身」就隐藏的规则
  // （普通卡的播放 / 弹幕数字也用 .bili-video-card__stats--text，只是嵌在 .stats--left > .stats--item 里）
  for (const r of feed) {
    const sel = r.slice(r.indexOf('##') + 2);
    assert.ok(!/^(\.bili-video-card__stats|\.bili-video-card__stats--text|\.bili-video-card__stats--icon|\.bili-video-card__stats > \.bili-video-card__stats--icon\s*$)/.test(sel.trim()), '疑似误伤普通卡的规则：' + r);
    if (sel.includes('.bili-video-card__stats--text') || sel.includes('.bili-video-card__stats--icon')) {
      assert.ok(/\.bili-video-card__stats > \.bili-video-card__stats--(text|icon)/.test(sel), 'stats 标记必须限定为 .bili-video-card__stats 的直接子元素：' + r);
    }
  }
  // 2) DOM 逻辑的 mark 同步补齐
  const marks = BF.AD_SELECTORS.feedMarks;
  for (const s of ['.bili-video-card__stats > .bili-video-card__stats--text', '.bili-video-card__stats > .bili-video-card__stats--icon', '.bili-video-card__info--rcmd-text', '.bili-video-card__info--owner.disable-hover']) {
    assert.ok(marks.includes(s), 'AD_SELECTORS.feedMarks 缺少：' + s);
  }
});

test('首页「滚动大屏」活动轮播（v0.3.6）：.recommended-swipe 由内置信息流规则隐藏，且不碰推荐卡片单元', () => {
  require('../extension-adblock/core/selectors.js');
  const feed = BF.ADBLOCK_RULES.feed;
  // 1) 规则存在、能编译、在 www.bilibili.com 生效
  assert.ok(feed.includes('bilibili.com##.recommended-swipe'), 'ADBLOCK_RULES.feed 缺少 .recommended-swipe 规则');
  const compiled = BF.compileAdRules(feed);
  assert.equal(compiled.errors.length, 0, JSON.stringify(compiled.errors));
  const onWww = BF.selectorsForHost(compiled.rules, 'www.bilibili.com');
  assert.ok(onWww.includes('.recommended-swipe'));
  // 2) 生成的 CSS 就是整块 display:none（.recommended-swipe 是首页轮播外壳，内部 .carousel-item / .vui_carousel 一并隐藏）
  const css = BF.buildAdCss(onWww);
  assert.ok(css.includes('.recommended-swipe { display: none !important; }'));
  // 3) 只隐藏轮播外壳，不能按 .carousel / .carousel-item 这类通用类隐藏（其它页面也可能有同名结构）
  for (const sel of onWww) {
    assert.ok(!/^(\.carousel|\.carousel-container|\.carousel-item|\.carousel-area|\.vui_carousel|\.vui_carousel__slide)$/.test(sel.trim()), '不该按通用轮播类隐藏：' + sel);
  }
  // 4) 不能波及推荐卡片单元（.feed-card / .bili-feed-card / .bili-video-card）与分区引流卡片
  for (const sel of onWww) {
    assert.ok(!/^\.(feed-card|bili-feed-card|bili-video-card|floor-single-card)$/.test(sel.trim()), '不该隐藏普通卡片：' + sel);
  }
  // 5) 规则总数（34 → 47 → 48 → 50）与分类归属：归在「信息流广告」（首页推广位）
  assert.equal(feed.filter((r) => /##\.recommended-swipe\s*$/.test(r)).length, 1);
  const total = ['feed', 'watch', 'float'].reduce((n, k) => n + BF.ADBLOCK_RULES[k].length, 0);
  assert.equal(total, 50);
});

test('播放页视频下方推广横幅（v0.4.1）：.promo-banner 与 .video-resource-list:has(.promo-banner) 由内置播放页规则整条隐藏', () => {
  require('../extension-adblock/core/selectors.js');
  const watch = BF.ADBLOCK_RULES.watch;
  // 1) 规则存在、能编译、在 www.bilibili.com 生效
  for (const r of ['bilibili.com##.promo-banner', 'bilibili.com##.video-resource-list:has(.promo-banner)']) {
    assert.ok(watch.includes(r), 'ADBLOCK_RULES.watch 缺少：' + r);
  }
  const compiled = BF.compileAdRules(watch);
  assert.equal(compiled.errors.length, 0, JSON.stringify(compiled.errors));
  const onWww = BF.selectorsForHost(compiled.rules, 'www.bilibili.com');
  assert.ok(onWww.includes('.promo-banner'));
  assert.ok(onWww.includes('.video-resource-list:has(.promo-banner)'));
  // 2) 生成的 CSS 把推广横幅和外层列表容器都 display:none（外层带 margin:24px 0，只藏横幅会留空白）
  const css = BF.buildAdCss(onWww);
  assert.ok(css.includes('.promo-banner { display: none !important; }'));
  assert.ok(css.includes('.video-resource-list:has(.promo-banner) { display: none !important; }'));
  // 3) 不能按通用容器类一刀切隐藏（只在外层列表里出现 promo-banner 时才隐藏整条列表）
  for (const sel of onWww) {
    assert.ok(!/^(\.video-resource-list|\.video-resource-list__item|\.video-resource-card)$/.test(sel.trim()), '不该按通用容器类隐藏：' + sel);
  }
  // 4) 分类归属：只在「播放页广告」里，且各 1 条
  assert.equal(watch.filter((r) => /##\.promo-banner\s*$/.test(r)).length, 1);
  assert.equal(watch.filter((r) => /##\.video-resource-list:has\(\.promo-banner\)\s*$/.test(r)).length, 1);
  for (const cat of ['feed', 'float']) {
    assert.ok(!BF.ADBLOCK_RULES[cat].some((r) => r.includes('promo-banner')), cat + ' 不该包含 promo-banner 规则');
  }
});

console.log(`\n==== 去广告版单元测试：PASS ${pass} / FAIL ${fail} ====`);
if (fail > 0) process.exitCode = 1;