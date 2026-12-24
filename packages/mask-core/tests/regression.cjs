'use strict';
/**
 * mask-core 回归用例（无需构建，直接转译源码运行）：
 * pnpm -C packages/mask-core test:regression
 *
 * 覆盖《解码.docx》中发现的问题：字段标签误判、异常手机号漏屏、角色姓名漏屏、
 * 姓名整值截断、机构吞字、模板案号漏屏、信用代码分支保留、「驻」前缀保留、
 * 正文完整性闸口。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const src = path.resolve(__dirname, '..', 'src');
require.extensions['.ts'] = (mod, filename) => {
  const source = fs.readFileSync(filename, 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  mod._compile(output, filename);
};

const { detect } = require(path.join(src, 'detector.ts'));
const { Vault, maskText } = require(path.join(src, 'masker.ts'));
const { residualGate } = require(path.join(src, 'residual.ts'));

const toggles = {
  phone: true, idCard: true, bank: true, email: true, passport: true,
  name: true, address: true, plate: true, caseNo: true, license: true,
  org: true, landline: true, im: false, native: true, uscc: true,
};
const knownEntities = {
  name: new Set(),
  org: new Set(['阜阳市颍东区智普民商事调解中心']),
  address: new Set(),
};

const text = [
  '申请人1手机号：127045210150',
  '申请人1送达电话：127045210150',
  '记录员：李飞',
  '代理人1单位：安徽鑫源律师事务所',
  '申请人2姓名：肥西区苗庆峰家具厂',
  '申请人3姓名：李家睦',
  '被申请人1姓名：李家和',
  '案号：(2026)调00000000号',
  '统一社会信用代码：92341204MA2TW8RQ8A(1-1)',
].join('\n');

const spans = detect(text, { toggles }).items.map((it) => ({ type: it.type, value: text.slice(it.start, it.end) }));
const has = (type, value) => spans.some((it) => it.type === type && it.value === value);

assert.ok(has('phone', '127045210150'), '手机号字段的 12 位号码应被识别');
assert.ok(has('name', '李飞'), '记录员字段的值应作为姓名识别');
assert.ok(has('org', '安徽鑫源律师事务所'), '单位字段应整值识别为机构');
assert.ok(has('org', '肥西区苗庆峰家具厂'), '姓名栏里的经营主体应按机构整值识别');
assert.ok(has('name', '李家睦'), '显式姓名栏应保留末字，不再被虚词守卫截断');
assert.ok(has('name', '李家和'), '显式姓名栏的「和」不得被虚词守卫截断');
assert.ok(has('caseNo', '(2026)调00000000号'), '模板案号也应按案号屏蔽');
assert.ok(!spans.some((it) => ['手机号', '记录员', '代理人', '单位', '申请人2姓名'].includes(it.value)), '字段标签不得参与实体识别');
assert.ok(!spans.some((it) => it.value.includes('(1-1)')), '信用代码分支标识不应被吞入屏蔽区间');

const { masked } = maskText(text, new Vault('regression'), { toggles, maskStyle: 'generic' });
assert.ok(masked.includes('记录员：〔姓名·'), '记录员姓名应整体替换为占位符');
assert.ok(masked.includes('被申请人1姓名：〔姓名·'), '李家和应整体替换为占位符');
assert.ok(!masked.includes('〕和'), '姓名占位符后不得残留「和」');
assert.ok(masked.includes('代理人1单位：'), '非敏感字「代理人」不得被吞掉');
assert.ok(masked.includes('案号：〔案号·'), '模板案号应被替换为占位符');
assert.ok(!masked.includes('00000000'), '模板案号原文不得残留');
assert.ok(masked.includes('(1-1)'), '信用代码分支标识应保留');
assert.ok(!masked.includes('127045210150'), '异常手机号不得残留在产物中');
assert.equal(detect(masked, { toggles }).items.length, 0, '屏蔽稿复检不得把占位符类型文字误认成姓名');

// Word 段落里的 <w:br/> 不进入文本节点，同一块内字段会直接首尾相接。
const joinedBlock = '记录员：李飞申请人1姓名：黄子涛法人1姓名：李维嘉代理人1姓名：张康代理人1单位：安徽鑫源律师事务所被申请人1姓名：李家和';
const joinedSpans = detect(joinedBlock, { toggles, knownEntities }).items
  .map((it) => `${it.type}:${joinedBlock.slice(it.start, it.end)}`);
assert.ok(joinedSpans.includes('name:李飞'), '块内第二字段之前的角色姓名也要识别');
assert.ok(joinedSpans.includes('name:张康'), '块内「代理人1姓名」值要识别');
assert.ok(joinedSpans.includes('org:安徽鑫源律师事务所'), '块内「代理人1单位」整值识别为机构');
assert.ok(joinedSpans.includes('name:李家和'), '块内末字段的「和」不得残留');
const joinedMasked = maskText(joinedBlock, new Vault('joined'), { toggles, knownEntities, maskStyle: 'generic' }).masked;
for (const label of ['记录员：〔姓名·', '代理人1姓名：〔姓名·', '代理人1单位：〔机构·', '被申请人1姓名：〔姓名·']) {
  assert.ok(joinedMasked.includes(label), `块内字段标签应完整保留：${label}`);
}
assert.ok(!joinedMasked.includes('李飞') && !joinedMasked.includes('李家和'), '块内姓名不得残留');

const tail = '--驻颍泉区人民法院阜阳市颍东区智普民商事调解中心';
const tailSpans = detect(tail, { toggles, knownEntities }).items;
assert.ok(!tailSpans.some((it) => tail.slice(it.start, it.end).includes('驻')), '派驻关系的「驻」不得并入机构区间');
const tailMasked = maskText(tail, new Vault('tail'), { toggles, knownEntities, maskStyle: 'generic' }).masked;
assert.ok(tailMasked.startsWith('--驻〔机构·'), '「驻」应保留在两个机构占位符之前');
assert.equal((tailMasked.match(/〔机构·[0-9a-f]+〕/g) || []).length, 2, '末行两个机构都应被屏蔽');

let removed = false;
const gate = residualGate('', toggles, {
  integrity: { code: 'text-integrity', block: 0, index: 7, expected: '代理人1单位', actual: '人1单位' },
  removeArtifact: () => { removed = true; },
}, 'fake-output.docx');
assert.equal(gate.ok, false, '正文缺字时应阻断交付');
assert.equal(gate.skipped, 'text-integrity');
assert.ok(removed, '阻断时应移除本次生成的产物');

// 字段行里「机构2/3/4名称」带序号的复合标签必须识别：否则上一字段（记录员）的值
// 一路吞到文末，被当成以「人民法院」结尾的超长机构，吞掉机构2/3/4 和记录员姓名。
const orgFieldText = [
  '机构1名称：阜阳市颍东区智普民商事调解中心',
  '案号：(2026)调00000000号',
  '案由：买卖合同纠纷',
  '年份：2026',
  '地点：驻颍泉法院诉讼服务中心调解室',
  '调解员：张小凡',
  '记录员：李悦',
  '机构2名称：阜阳市颍东区人民法院诉调对接中心',
  '机构3名称：颍泉区人民法院',
  '机构4名称：阜阳市颍东区人民法院',
].join('\n');
const orgFieldSpans = detect(orgFieldText, { toggles }).items
  .map((it) => `${it.type}:${orgFieldText.slice(it.start, it.end)}`);
assert.ok(!orgFieldSpans.some((s) => s.includes('\n')), '不得出现跨行的超长实体吞掉多个字段');
for (const nm of ['张小凡', '李悦']) {
  assert.ok(orgFieldSpans.includes('name:' + nm), `记录员/调解员姓名应单独识别：${nm}`);
}
for (const org of [
  '阜阳市颍东区智普民商事调解中心', '阜阳市颍东区人民法院诉调对接中心',
  '颍泉区人民法院', '阜阳市颍东区人民法院',
]) {
  assert.ok(orgFieldSpans.includes('org:' + org), `带序号机构名称字段应各自识别：${org}`);
}
assert.ok(orgFieldSpans.includes('address:驻颍泉法院诉讼服务中心调解室'), '地点字段的值应按地址识别并屏蔽');
const orgFieldMasked = maskText(orgFieldText, new Vault('orgfield'), { toggles, maskStyle: 'generic' }).masked;
for (const nm of ['李悦', '张小凡', '颍泉法院诉讼服务中心调解室']) {
  assert.ok(!orgFieldMasked.includes(nm), `屏蔽结果不得残留：${nm}`);
}
for (const keep of ['机构1名称：', '机构2名称：', '机构3名称：', '机构4名称：', '地点：', '记录员：']) {
  assert.ok(orgFieldMasked.includes(keep), `屏蔽结果应保留字段标签：${keep}`);
}

// 目录一致性：屏蔽后不能用 inferOutline 对页文本重推目录——Word→PDF 预览的文本层
// 会把「一、…」「二、…」条款行当成标题，灌进一堆与原文不符的伪目录项，
// matchOutline 又据此把正文误判为标题，目录与阅读排版会一起漂移。
// 正确做法是在打开时识别的目录上，按同一套编辑只增量替换 title。
const { inferOutline } = require(path.resolve(__dirname, '..', '..', 'engine', 'src', 'outline.ts'));
const { consumeEditsInParts } = require(path.join(src, 'selection.ts'));
const outlineEdits = [{ from: '阜阳博樽', to: '〔姓名·8e6005〕' }];
const pdfLikePage = {
  text: [
    '调解笔录',
    '申请人：〔姓名·8e6005〕与被申请人买卖合同纠纷',
    '一、被申请人应支付申请人货款7696元',
    '二、如被申请人未按期履行支付义务',
  ].join('\n'),
};
const reInferred = inferOutline([pdfLikePage]);
assert.ok(reInferred.some((o) => /^[一二]、/.test(o.title)), '重推目录确实会把条款行误判为标题（故不可用于屏蔽后目录）');
const baseOutline = [
  { id: 'ol-0', title: '调解笔录', pageIndex: 0, top: 0.12, level: 1 },
  { id: 'ol-1', title: '阜阳博樽保证书', pageIndex: 2, top: 0.3, level: 1 },
];
const synced = baseOutline.map((o) => ({
  ...o, title: consumeEditsInParts([o.title], outlineEdits.map((e) => ({ ...e })))[0] ?? o.title,
}));
assert.deepEqual(
  synced.map((o) => [o.id, o.level, o.pageIndex, o.top]),
  baseOutline.map((o) => [o.id, o.level, o.pageIndex, o.top]),
  '屏蔽后目录条目数/层级/页码/定位必须保持不变',
);
assert.equal(synced[1].title, '〔姓名·8e6005〕保证书', '标题内被屏蔽文字应与正文同步替换');

// 解码模板日期推算：执行时间默认按「距 28 号不足一周写下月，否则本月」，
// 还款期限/首期/尾期按执行时间所在月 + 分期期数推算，均可手改。
const extractSrc = path.resolve(__dirname, '..', '..', '..', 'apps', 'lingyu', 'src', 'studio', 'userinfo', 'extract.ts');
const { defaultExecuteTime, deriveRepayDates } = require(extractSrc);
for (const [d, expected] of [
  [new Date(2026, 11, 20), '2026年12月'], // 差 8 天 → 本月
  [new Date(2026, 11, 21), '2026年12月'], // 整 7 天 → 本月
  [new Date(2026, 11, 22), '2027年1月'],  // 差 6 天 → 下月
  [new Date(2026, 11, 29), '2027年1月'],  // 已过 28 → 下月
]) {
  assert.equal(defaultExecuteTime(d), expected, `执行时间默认值：${d.getMonth() + 1}/${d.getDate()}`);
}
assert.deepEqual(
  deriveRepayDates({ executeTime: '2026年11月', installments: '2300元分16期，每月2000元，最后尾期1224元' }),
  { firstTime: '2026年11月', lastTime: '2028年2月', repayTerm: '2026年11月至2028年2月' },
  '16 期：首期在 2026 年 11 月，尾期为 +15 个月',
);
assert.deepEqual(deriveRepayDates({ executeTime: '2027-1', installments: '分6期' }), {
  firstTime: '2027年1月', lastTime: '2027年6月', repayTerm: '2027年1月至2027年6月',
}, '支持 2027-1 写法与纯期数文本');
assert.deepEqual(deriveRepayDates({ executeTime: '2027年1月' }), { firstTime: '2027年1月' }, '没有期数时只填首期时间');
assert.deepEqual(deriveRepayDates({ installments: '分6期' }), {}, '没有执行时间时不推算');

// 前后不匹配只核对人员角色与标的总额；借款细项 / 利率 / 时间 / 叙述章节一律不参与
const { detectFactConflicts, detectPersonConflicts, hasConflict } = require(extractSrc);
const fv = (value) => ({ value, where: ['测试 · 第1段'] });
const checkFacts = [
  { key: 'interestRate', label: '约定利率', values: [fv('12%/年'), fv('月利率2%')] },
  { key: 'statement', label: '事实和理由', values: [fv('合同签订情况'), fv('签订时间、地点等')] },
  { key: 'claimBasis', label: '诉讼请求和依据', values: [fv('甲'), fv('乙')] },
  { key: 'evidence', label: '证据清单', values: [fv('1.《借条》'), fv('2.《收据》')] },
  { key: 'interestMethod', label: '利息计算方式', values: [fv('按LPR四倍'), fv('按月息2%')] },
  { key: 'principal', label: '借款本金', values: [fv('9000'), fv('9500')] },
  { key: 'interestStart', label: '利息起算日', values: [fv('2026年6月13日'), fv('2026年7月1日')] },
  { key: 'timeNode', label: '时间节点', values: [fv('2026年9月12日'), fv('2026年9月13日')] },
  { key: 'claimAmount', label: '标的总额', values: [fv('9000'), fv('9500')] },
  { key: 'mediator', label: '调解员', values: [fv('张小凡'), fv('李悦')] },
];
assert.deepEqual(
  detectFactConflicts(checkFacts).map((c) => c.field),
  ['标的总额', '调解员'],
  '只保留标的总额与人员角色冲突，其余字段不报',
);
assert.equal(hasConflict('statement', checkFacts[1].values), false, '叙述章节不标文书内不一致');
assert.equal(hasConflict('interestRate', checkFacts[0].values), false, '约定利率不标文书内不一致');
assert.equal(hasConflict('principal', checkFacts[5].values), false, '借款本金不标文书内不一致');
assert.equal(hasConflict('interestStart', checkFacts[6].values), false, '利息起算日不标文书内不一致');
assert.equal(hasConflict('timeNode', checkFacts[7].values), false, '时间节点不标文书内不一致');
assert.equal(hasConflict('name', [fv('李小龙'), fv('广亮')]), true, '人员姓名冲突仍保留');
assert.equal(detectPersonConflicts([{
  id: 'x', name: '李小龙', roles: [], occurrences: 2,
  fields: { name: [fv('李小龙')], phone: [fv('13955806699'), fv('13955806698')] },
  where: [], documents: [],
}]).length, 1, '人员字段冲突仍保留');

// 案件要素：叙述章节整章合成单条完整文本，不跳转；PDF 表格跨行标签归位
const joinSrc = fs.readFileSync(extractSrc, 'utf8').match(/function joinNarrativeLines\(lines: string\[\]\): string \{[\s\S]*?\n\}/)[0];
const joinMod = { exports: {} };
new Function('module', 'exports', ts.transpileModule(joinSrc + '\nmodule.exports = joinNarrativeLines;', {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(joinMod, joinMod.exports);
for (const [input, expected] of [
  [['合同签订情况（名称、编号、2026年6月13日，被告向原告借款9000元。被告向原告出具借条一份，收', '签订时间、地点等）条一份。'],
    '合同签订情况（名称、编号、签订时间、地点等）2026年6月13日，被告向原告借款9000元。被告向原告出具借条一份，收条一份。'],
  [['本金截至2026年10月8日止，尚欠本金9000元（依法判令被告向原告偿还借款', '本金9000元）；'],
    '本金截至2026年10月8日止，尚欠本金9000元（依法判令被告向原告偿还借款本金9000元）；'],
  [['是否请求支付至实际清偿之日止：是□否□（1、依法判令被告自借款之日起，按照全国银行间同业拆借中心公布的一年期贷款市场报价利率的四倍计', '算至款清之日止）；'],
    '是否请求支付至实际清偿之日止：是□否□（1、依法判令被告自借款之日起，按照全国银行间同业拆借中心公布的一年期贷款市场报价利率的四倍计算至款清之日止）；'],
  [['其他需要说明的内容（可另附', '页）'], '其他需要说明的内容（可另附页）'],
  [['是否签订物的担保（抵押、质是□签订时间：年月日', '押）合同'],
    '是否签订物的担保（抵押、质押）合同是□签订时间：年月日'],
]) {
  assert.equal(joinMod.exports(input), expected, 'PDF 表格跨行标签应归位到完整文本');
}

// 借款细项 / 利率 / 时间 / 信用代码等字段不再抽取，也不进入三种导出
const { extractUserInfo, buildUserInfoExport } = require(extractSrc);
const removedLabels = [
  '借款本金', '约定利率', '利息计算方式', '利息起算日', '后续利息起算日', '时间节点',
  '合同总价', '律师费', '法律咨询/诉讼指导费', '统一社会信用代码', '原告与被告关系',
];
const sampleText = [
  '案由：民间借贷纠纷',
  '标的总额：9350元',
  '尚欠借款本金9000元',
  '约定利率：月利率2%',
  '利息起算日：2026年6月13日',
  '时间节点：2026年9月12日',
  '合同总价：1000元',
  '律师费：200元',
  '法律咨询及诉讼指导费用100元',
  '统一社会信用代码：91340100MA2N1234X',
  '原告与被告关系：借贷关系',
].join('\n');
const sampleResult = extractUserInfo(sampleText, '测试文档');
for (const label of removedLabels) {
  assert.equal(sampleResult.facts.some((f) => f.label === label), false, `抽取结果不应再含 ${label}`);
}
assert.equal(sampleResult.facts.some((f) => f.key === 'claimAmount'), true, '标的总额仍应保留');
for (const format of ['csv', 'txt']) {
  const out = buildUserInfoExport([{ name: '测试文档', result: sampleResult }], format);
  for (const label of removedLabels) {
    assert.equal(out.includes(label), false, `${format} 导出不应含 ${label}`);
  }
}
// 调解要素采集模板按空白槽位列出部分可留空字段，但不得带入已停止抽取的值
const tplSample = buildUserInfoExport([{ name: '测试文档', result: sampleResult }], 'template');
for (const label of removedLabels) {
  const line = tplSample.split('\r\n').find((l) => l.startsWith(`${label}：`));
  assert.equal(line, line ? `${label}：` : undefined, `template 导出不应写入 ${label} 的抽取值`);
}

// 解码模板与《调解要素采集.txt》槽位一致；未填写的人员整块不导出，法人与代理人同段不插空行
const fv0 = (value) => ({ value, where: [] });
const tplResult = {
  persons: [
    { id: 'p1', name: '黄子涛', roles: ['原告'], occurrences: 1, where: [], documents: [],
      fields: { sex: [fv0('男')], nation: [fv0('汉族')], birth: [fv0('2000年12月10日')],
        address: [fv0('甲地址')], id: [fv0('341225200012100542')], phone: [fv0('127045210150')],
        deliveryAddress: [fv0('甲地址')], recipient: [fv0('黄子涛')], deliveryPhone: [fv0('127045210150')] } },
    { id: 'p2', name: '白芷', roles: ['经营者'], occurrences: 1, where: [], documents: [],
      fields: { sex: [fv0('女')], nation: [fv0('汉族')], birth: [fv0('1989年2月9日')],
        address: [fv0('乙地址')], id: [fv0('34122519890209114X')], phone: [fv0('13542021429')] } },
    { id: 'p3', name: '李家和', roles: ['被告'], occurrences: 1, where: [], documents: [],
      fields: { phone: [fv0('13845121002')] } },
  ],
  facts: [
    { key: 'caseType', label: '案由', values: [fv0('买卖合同纠纷')] },
    { key: 'claimAmount', label: '标的总额', values: [fv0('31224')] },
    { key: 'evidence', label: '证据清单', values: [fv0('1.《借条》')] },
    { key: 'statement', label: '事实和理由', values: [fv0('（详见起诉状）')] },
    { key: 'claimBasis', label: '诉讼请求和依据', values: [fv0('（详见起诉状）')] },
  ],
  conflicts: [], recordCount: 3, deduped: 0,
};
const tpl = buildUserInfoExport([{ name: '示例', result: tplResult }], 'template', {
  org1: '机构一', org2: '机构二', org3: '机构三', org4: '机构四',
  caseNo: '(2026)调00000000号', year: '2026', location: '调解室',
  mediator: '张小凡', recorder: '李飞', mediationFee: '290',
});
assert.equal(tpl.includes('\uFEFF'), false, '调解要素采集模板不带 BOM');
assert.equal(tpl.endsWith('\r\n'), false, '调解要素采集模板末尾无多余空行');
assert.equal(tpl.includes('申请人2姓名'), false, '未填写的申请人2不应导出');
assert.equal(tpl.includes('申请人3姓名'), false, '未填写的申请人3不应导出');
assert.deepEqual(
  tpl.split('\r\n').map((line) => line.split('：')[0]),
  [
    '机构1名称', '机构2名称', '机构3名称', '机构4名称', '案号', '案由', '年份', '地点', '调解员', '记录员', '',
    '申请人1姓名', '申请人1性别', '申请人1民族', '申请人1出生', '申请人1地址',
    '申请人1身份证', '申请人1手机号', '申请人1送达地址', '申请人1收件人', '申请人1送达电话', '',
    '经营者1姓名', '经营者1性别', '经营者1民族', '经营者1出生', '经营者1地址',
    '经营者1身份证', '经营者1手机号', '',
    '被申请人1姓名', '被申请人1性别', '被申请人1民族', '被申请人1出生', '被申请人1地址',
    '被申请人1身份证', '被申请人1手机号', '被申请人1送达地址', '被申请人1收件人', '被申请人1送达电话', '',
    '标的总额', '时间节点', '执行时间', '分期', '首期', '尾期', '每期还款', '每月还款日',
    '还款期限', '首期时间', '尾期时间', '调解费', '',
    '【从起诉状中获取（部分可留空）】', '原告与被告关系', '交付方式', '催要经过',
    '证据清单', '事实和理由', '诉讼请求和依据', '利息计算方式', '达成意见', '其他',
  ],
  '调解要素采集模板字段标签与顺序应与《调解要素采集.txt》一致，并跳过空人员槽位',
);

// 要素式起诉状的「诉讼请求和依据 / 事实和理由」应整理成连贯段落，而非表单逐行罗列。
const saleComplaint = [
  '（买卖合同纠纷）',
  '原告（自然人）',
  '姓名：陆小果',
  '被告（自然人）',
  '姓名：李玄策',
  '诉讼请求和依据',
  '1.给付价款（元）',
  '14700元',
  '2.迟延给付价款的利息（违约金）',
  '截至2026年8月22日止，迟延给付价款的利息730.57元，以14700元为基数按照一年期全国银行间同业拆借中心公布的贷款市场报价利率标准计算；',
  '7.是否主张实现债权的费用',
  '是 费用明细：判令本案法律咨询及诉讼指导费用3042元由被告承担',
  '8.其他请求',
  '判令被告承担本案诉讼费',
  '9.标的总额',
  '18472.57元',
  '10.请求依据',
  '合同约定：口头买卖合同、欠条；',
  '法律规定：《中华人民共和国民事诉讼法》第一百二十二条',
  '事实与理由',
  '原告与被告于2024年达成口头买卖协议，约定原告向被告出售活牛2头，总价款为人民币29700元。双方当场签订欠条。原告依约将2头活牛交付给被告，被告仅支付13000元。原告多次向被告催讨，被告均以各种理由推脱，至今未付。',
  '原告认为，原告与被告之间的买卖合同关系合法有效，原告已按约履行了交付活牛的义务。因此，被告依法应当承担支付剩余全部货款的责任。',
].join('\n');
const saleRes = extractUserInfo(saleComplaint, '买卖');
const saleClaim = saleRes.facts.find((f) => f.key === 'claimBasis');
const saleState = saleRes.facts.find((f) => f.key === 'statement');
assert.ok(saleClaim && saleClaim.values.length === 1, '诉讼请求和依据应为单条段落');
assert.ok(!saleClaim.values[0].value.includes('1.给付价款'), '不应保留表单标签');
assert.ok(/货款14700元/.test(saleClaim.values[0].value), '应填入给付价款');
assert.ok(/逾期付款利息（截至2026年8月22日为730\.57元/.test(saleClaim.values[0].value), '应填入逾期利息');
assert.ok(/标的额合计18472\.57元/.test(saleClaim.values[0].value), '标的总额应完整（非57元）');
assert.ok(saleState && saleState.values.length === 1, '事实和理由应为单条段落');
assert.ok(/原告认为双方的买卖合同关系合法有效/.test(saleState.values[0].value), '法理段应润色为连贯表述');

const loanComplaint = [
  '（民间借贷纠纷）',
  '原告（自然人）',
  '姓名：广亮',
  '被告（自然人）',
  '姓名：李小龙',
  '诉讼请求和依据',
  '1.本金',
  '截至2026年10月8日止，尚欠本金9000元；',
  '2.利息',
  '截至2026年10月8日止，欠利息350元；计算方式：自借款之日起，按照全国银行间同业拆借中心公布的一年期贷款市场报价利率的四倍计算至款清之日止',
  '6.其他请求',
  '本案一切诉讼费用由被告承担',
  '7.标的总额',
  '9350元',
  '8.请求依据',
  '合同约定：被告出具借条、收条各一份，向原告借款9000元，借款期限2026年6月13日至2026年9月12日，约定月利率2%；',
  '法律规定：《中华人民共和国民法典》第六百六十七条；《最高人民法院关于审理民间借贷案件适用法律若干问题的规定》第二十五条',
  '事实和理由',
  '其他需要说明的内容（可另附页）',
  '2026年6月13日，被告向原告借款9000元。被告出具借条一份、收条一份，双方约定借款期限为2026年6月13日至2026年9月12日，利息为月息2%。',
].join('\n');
const loanRes = extractUserInfo(loanComplaint, '借贷');
const loanClaim = loanRes.facts.find((f) => f.key === 'claimBasis');
const loanState = loanRes.facts.find((f) => f.key === 'statement');
assert.ok(loanClaim && loanClaim.values.length === 1 && /本金9000元/.test(loanClaim.values[0].value), '借贷诉求成段并填入本金');
assert.ok(/贷款市场报价利率的四倍计算至实际清偿之日止/.test(loanClaim.values[0].value), '借贷诉求填入利息计算方式');
assert.ok(/借期自2026年6月13日至2026年9月12日/.test(loanClaim.values[0].value), '借贷诉求填入借期');
assert.ok(/《中华人民共和国民法典》第六百六十七条及《最高人民法院/.test(loanClaim.values[0].value), '多部法条用「及」连接');
assert.ok(loanState && loanState.values.length === 1, '借贷事实和理由应为单条段落');
assert.ok(/被告李小龙向原告广亮借款9000元/.test(loanState.values[0].value), '借贷事实段填入当事人姓名');
assert.ok(/借款期限自2026年6月13日至2026年9月12日，月利率2%，未设担保/.test(loanState.values[0].value), '借贷事实段填入期限/利率/担保');

// PDF 文本层（按 y 坐标重建）里左列角色标题会落到姓名行之后：
// 「姓名：广亮 … 原告（自然人）」这种顺序也应正确抽出三名当事人及各自角色。
const pdfOrder = [
  '当事人信息',
  '姓名：广亮 性别：男 女',
  '出生日期：1972年10月16日 民族：汉族',
  '工作单位：无 职务：无 联系电话：13955806699',
  '原告（自然人）',
  '住所地：安徽省临安市广上区中南大道129号中京花苑4幢505室',
  '证件类型：居民身份证',
  '证件号码：342101197210162027',
  '有 姓名：张军',
  '委托诉讼代理人',
  '单位：临安弘大律师事务所 职务：律师 联系电话：13955806699',
  '送达地址（所填信息等）及收件人、电话',
  '地址：临安市广上区中南大道129号中京花苑4幢505室',
  '收件人：广亮',
  '电话：13955806699',
  '姓名：李小龙 性别：男 女',
  '出生日期：1986年11月28日出生 民族：汉族',
  '被告（自然人）',
  '工作单位：无 职务：无 联系电话：18269994455',
  '住所地：临安市颍泉区循环经济园区潘寨居委会冯庄1号1户',
  '证件号码：341204198611282233',
  '诉讼请求和依据',
].join('\n');
const pdfOrderRes = extractUserInfo(pdfOrder, 'PDF顺序');
assert.deepEqual(
  pdfOrderRes.persons.map((p) => p.name).sort(),
  ['广亮', '张军', '李小龙'].sort(),
  '姓名先于角色标题的 PDF 文本层也应抽出全部三人',
);
const roleByName = Object.fromEntries(pdfOrderRes.persons.map((p) => [p.name, p.roles.join('/')]));
assert.ok(/原告/.test(roleByName['广亮'] || ''), '广亮应识别为原告');
assert.ok(/委托诉讼代理人|律师/.test(roleByName['张军'] || ''), '张军应识别为代理人');
assert.ok(/被告/.test(roleByName['李小龙'] || ''), '李小龙应识别为被告');

// 纯图片 PDF 的 OCR 文本：按视觉行排序后，右列字段仍会跨多行，
// 左列标签残片（「页)」等）与落款碎片（「2026年叁月」「日」）会夹进叙述章节。
const ocrComplaint = [
  '民事起诉状',
  '(民间借贷纠纷)',
  '当事人信息',
  '姓名：广亮性别：男女口',
  '原告(自然人)',
  '姓名：张军',
  '委托诉讼代理人',
  '姓名：李小龙性别：男女口',
  '被告(自然人)',
  '诉讼请求和依据',
  '1.本金',
  '截至2026年10月8日止，尚欠本金9000元（依法判令被告向原告偿还借款',
  '本金9000元）；',
  '2.利息',
  '截至2026年10月8日止，欠利息350元；计算方式：自借款之日起，按照',
  '全国银行间同业拆借中心公布的一年期贷款市场报价利率的四倍计算至款清',
  '之日止',
  '6.其他请求',
  '本案一切诉讼费用由被告承担',
  '7.标的总额',
  '9350元',
  '8.请求依据',
  '合同约定：被告出具借条、收条各一份，向原告借款9000元，借款期限2026',
  '年6月13日至2026年9月12日，约定月利率2%；',
  '法律规定：《中华人民共和国民法典》第六百六十七条、第六百七十四条、',
  '第六百七十六条；《最高人民法院关于审理民间借贷案件适用法律若干问题',
  '的规定》第二十五条。',
  '约定管辖和诉讼保全',
  '事实和理由',
  '17.其他需要说明的内容（可另附',
  '2026年6月13日，被告向原告借款9000元。被告出具借条一份、收条',
  '页)',
  '一份，双方约定借款期限为2026年6月13日至2026年9月12日，利息为',
  '月息2%。',
  '18.证据清单（可另附页）',
  '1.．《借条》一份；2《收条》一份；。',
  '具状人：',
  '2026年叁月',
  '日',
].join('\n');
const ocrRes = extractUserInfo(ocrComplaint, '图片PDF');
const ocrClaim = ocrRes.facts.find((f) => f.key === 'claimBasis')?.values[0]?.value || '';
const ocrState = ocrRes.facts.find((f) => f.key === 'statement')?.values[0]?.value || '';
const ocrEvidence = ocrRes.facts.find((f) => f.key === 'evidence')?.values[0]?.value || '';
assert.ok(/借期自2026年6月13日至2026年9月12日，约定月利率2%/.test(ocrClaim), 'OCR 跨行合同约定应完整拼回');
assert.ok(/第六百七十六条及《最高人民法院关于审理民间借贷案件适用法律若干问题的规定》第二十五条/.test(ocrClaim), 'OCR 跨行法条应完整拼回');
assert.ok(/借条、收条各一份/.test(ocrState) && !/页\)/.test(ocrState), 'OCR 事实段不应在句中截断或混入左列标签残片');
assert.ok(/《借条》一份/.test(ocrEvidence) && !/2026年叁月|^日$/.test(ocrEvidence), 'OCR 证据清单应取到证据正文且不含落款碎片');

console.log('mask-core regression: ALL PASS');
