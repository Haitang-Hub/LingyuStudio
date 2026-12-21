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

console.log('mask-core regression: ALL PASS');
