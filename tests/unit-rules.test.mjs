// 纯规则引擎单元测试（无需浏览器）：node tests/unit-rules.test.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

globalThis.chrome = { storage: { local: { get: async () => ({}), set: async () => {} } } };
const require = createRequire(import.meta.url);
const BF = require('../extension/core/rules.js');
require('../extension/core/config.js');

let pass = 0;
let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log('PASS', name); }
  catch (err) { fail += 1; console.log('FAIL', name, '→', err.message); }
}

test('标签：去空格；全半角归一', () => {
  const r = BF.parseTagInput('  原神  ');
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'text');
  assert.equal(r.raw, '原神');
  assert.equal(BF.parseTagInput('ＡＢＣ').value, 'abc');
});

test('标签：/正则/flags 解析、非法正则与不支持的修饰符被拒绝', () => {
  const r = BF.parseTagInput('/创作激励|激励计划/i');
  assert.equal(r.ok, true);
  assert.equal(r.kind, 'regex');
  assert.equal(r.flags, 'i');
  assert.equal(BF.parseTagInput('/[abc/').ok, false);
  assert.equal(BF.parseTagInput('/abc/g').ok, false);
  assert.equal(BF.parseTagInput('').ok, false);
});

test('UP：名称 / UID / 空间链接', () => {
  assert.equal(BF.parseUpInput('明日方舟').kind, 'name');
  assert.equal(BF.parseUpInput('6846030').kind, 'uid');
  const link = BF.parseUpInput('https://space.bilibili.com/6846030/?spm_id_from=333');
  assert.equal(link.kind, 'uid');
  assert.equal(link.value, '6846030');
});

test('匹配：标签精确匹配；/正则/ 可模糊匹配活动激励标签', () => {
  const c = BF.compileConfig({ tags: ['原神', '/创作激励|创作者激励|激励计划/'], ups: [], blockIncentive: false });
  assert.equal(BF.evaluateCard(c, { tags: ['原神'] }).by, 'tag');
  assert.equal(BF.evaluateCard(c, { tags: ['原神手游'] }), null);
  assert.equal(BF.evaluateCard(c, { tags: ['原神UP主激励计划'] }).by, 'tag');
});

test('匹配：创作激励开关（活动标签 / DOM 文案）', () => {
  const c = BF.compileConfig({ tags: [], ups: ['123'], blockIncentive: true });
  assert.equal(BF.evaluateCard(c, { tags: ['原神创作者激励计划'] }).by, 'incentive');
  assert.equal(BF.evaluateCard(c, { tags: ['游戏'], text: '创作激励' }).by, 'incentive');
  assert.equal(BF.evaluateCard(c, { tags: ['游戏'], text: '普通视频' }), null);
  assert.equal(BF.evaluateCard(c, { uid: '123', tags: [] }).by, 'up');
});

test('匹配：UP UID 精确、UP 名称忽略大小写与空白，不做子串误伤', () => {
  const c = BF.compileConfig({ tags: [], ups: ['6846030', '某UP主'], blockIncentive: false });
  assert.equal(BF.evaluateCard(c, { uid: '6846030', upName: 'x' }).by, 'up');
  assert.equal(BF.evaluateCard(c, { uid: '1', upName: ' 某up主 ' }).by, 'up');
  assert.equal(BF.evaluateCard(c, { uid: '1', upName: '某UP主二号' }), null);
});

test('配置清洗：去重、丢弃非法项、uid 链接归一', () => {
  const n = BF.normalizeConfig({
    tags: ['原神', ' 原神 ', '/bad[/', '/abc/i', '/abc/i'],
    ups: ['123', 'space.bilibili.com/123', '某UP', '某up'],
    blockIncentive: 1,
  });
  assert.deepEqual(n.tags, ['原神', '/abc/i']);
  assert.deepEqual(n.ups, ['123', '某UP']);
  assert.equal(n.blockIncentive, true);
  assert.deepEqual(BF.normalizeConfig(null).tags, []);
});

test('匹配：创作激励开关扩展到扶持计划 / 有奖 / 征文 / 激励金', () => {
  const c = BF.compileConfig({ tags: [], ups: [], blockIncentive: true });
  for (const name of ['鸣潮优质攻略扶持计划', '原神7.3征稿有奖', '年度征文活动', '创作激励金发放']) {
    assert.equal(BF.evaluateCard(c, { tags: [name] }).by, 'incentive', name);
  }
  // 话题标签名（即使不在 tags 里）也能被激励关键词命中
  const r = BF.evaluateCard(c, { tags: [], topicTags: ['绝区零UP主激励计划'] });
  assert.equal(r.by, 'incentive');
  assert.equal(r.label, '绝区零UP主激励计划');
});

test('匹配：蓝色话题活动开关（blockAllTopics）', () => {
  const off = BF.compileConfig({ tags: [], ups: [], blockIncentive: true });
  assert.equal(BF.evaluateCard(off, { tags: ['游戏杂谈'], topicTags: ['鸣潮4.0版本杂谈'] }), null);
  assert.equal(off.needsTags, true);

  const on = BF.compileConfig({ tags: [], ups: [], blockIncentive: false, blockAllTopics: true });
  const r = BF.evaluateCard(on, { tags: ['游戏杂谈', '鸣潮4.0版本杂谈'], topicTags: ['鸣潮4.0版本杂谈'] });
  assert.equal(r.by, 'topic');
  assert.equal(r.label, '鸣潮4.0版本杂谈');
  assert.equal(BF.evaluateCard(on, { tags: ['游戏杂谈'], topicTags: [] }), null);
  assert.equal(on.needsTags, true);

  // 用户自己的标签规则优先于「所有话题」
  const both = BF.compileConfig({ tags: ['游戏杂谈'], ups: [], blockAllTopics: true });
  assert.equal(BF.evaluateCard(both, { tags: ['游戏杂谈'], topicTags: ['鸣潮4.0版本杂谈'] }).by, 'tag');
});

test('配置清洗：blockAllTopics 默认 false，布尔化保留', () => {
  assert.equal(BF.normalizeConfig(null).blockAllTopics, false);
  assert.equal(BF.normalizeConfig({ blockAllTopics: 1 }).blockAllTopics, true);
  assert.equal(BF.normalizeConfig({ blockAllTopics: 0 }).blockAllTopics, false);
});

test('匹配：分区引流卡片（blockPromo）按角标命中：课堂 / 电影 / 综艺 / 直播 / 番剧等', () => {
  const on = BF.compileConfig({ tags: [], ups: [], blockPromo: true });
  for (const badge of ['课堂', '电影', '综艺', '直播', '番剧', '国创', '电视剧', '纪录片', '漫画']) {
    const r = BF.evaluateCard(on, { promoBadge: badge });
    assert.equal(r && r.by, 'promo', badge);
    assert.equal(r.label, badge);
  }
  // 角标不在名单里 / 普通卡片不误伤
  assert.equal(BF.evaluateCard(on, { promoBadge: '动画' }), null);
  assert.equal(BF.evaluateCard(on, { promoBadge: '', uid: '1', tags: ['游戏'] }), null);
  // 空白角标被忽略
  assert.equal(BF.evaluateCard(on, { promoBadge: '  课堂  ' }).by, 'promo');
  // 开关关闭时不命中
  const off = BF.compileConfig({ tags: [], ups: [], blockPromo: false });
  assert.equal(BF.evaluateCard(off, { promoBadge: '课堂' }), null);
  assert.equal(off.blockPromo, false);
  assert.equal(off.needsTags, false); // 分区引流不依赖标签接口
});

test('匹配：分区引流开关不影响其它规则，开关打开后 UP / 标签 / 激励照常命中', () => {
  const both = BF.compileConfig({ tags: ['原神'], ups: ['6846030'], blockIncentive: true, blockPromo: true });
  assert.equal(BF.evaluateCard(both, { promoBadge: '直播' }).by, 'promo');
  assert.equal(BF.evaluateCard(both, { uid: '6846030', tags: [] }).by, 'up');
  assert.equal(BF.evaluateCard(both, { tags: ['原神'] }).by, 'tag');
  assert.equal(BF.evaluateCard(both, { tags: ['原神激励计划'] }).by, 'incentive');
});

test('配置清洗：blockPromo 默认 false，布尔化保留', () => {
  assert.equal(BF.normalizeConfig(null).blockPromo, false);
  assert.equal(BF.normalizeConfig({ blockPromo: 1 }).blockPromo, true);
  assert.equal(BF.normalizeConfig({ blockPromo: 0 }).blockPromo, false);
  assert.equal(BF.DEFAULT_CONFIG.blockPromo, false);
});

console.log(`\n==== 单元测试：PASS ${pass} / FAIL ${fail} ====`);
if (fail > 0) process.exitCode = 1;