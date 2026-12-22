// @ts-nocheck -- 机械移植自旧 core（CJS→ESM），类型检查跳过
'use strict';
/**
 * 敏感信息检测器。
 * 格式类号码使用正则与校验；姓名/地址/机构统一委托 entities.js 的结构规则。
 * 性别、年龄、出生日期、民族不属于本检测器的屏蔽对象。
 */

import { detectEntities, validName, isFieldPhrase, isNonPersonNoun, ORG_SUFFIXES } from './entities';
export { ORG_SUFFIXES, hashName, orgLevelOf, addressLevelOf } from './entities';

const RE = {
  phone: /(?<![\dXx])(?:\+?86[-\s·]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}(?!\d)/g,
  idCard: /(?<!\d)[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
  bank: /(?<![\d\-])(?:62|60|4\d|5[1-5]|3[47]|35(?:2[89]|[3-8]))\d(?:[\s\-—－]?\d){10,18}(?![\d\-])/g,
  email: /[\u4e00-\u9fa5A-Za-z0-9._%+-]+@[\u4e00-\u9fa5A-Za-z0-9-]+(?:\.[\u4e00-\u9fa5A-Za-z0-9-]+)+/g,
  passport: /(?<![A-Za-z0-9])[EGSPD][0-9]{8}(?![0-9A-Za-z])/g,
  // 省份简称 + 发牌机关字母 + 序号；实务排版常在字母与序号间加间隔号/空格
  //（「粤B·88888」「粤B 88888」），分隔符属号牌书写的一部分，一并遮蔽。
  plate: /(?<![A-Za-z0-9])[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵青藏川宁琼使领粤][A-HJ-NP-Z][·•.．\-－\u3000 ]?[A-HJ-NP-Z0-9挂学警港澳]{5,6}(?![A-Za-z0-9])/g,
  // 案号统一从年份括号起匹配（括号后字号/序号整体捕获，{1,16} 覆盖常见文号）；
  // 括号前缀（机关简称 / 省市简称+地市括注）由 extendCasePrefixes 向左补回。
  // 括号形态须覆盖实务排版：全角（）/半角[]/方头【】/六角〔〕（公文与检察文书
  // 的标准案号括号，如「南检刑诉〔2026〕15号」）/兼容﹝﹞。
  caseNo: /[（(\[【［〔﹝]\s*(?:19|20)\d{2}\s*[）)\]】］〕﹞]\s*[\u4e00-\u9fa5A-Za-z0-9]{1,16}\s*号(?:之[一二三四五六七八九十\d]+)?/g,
  landline: /(?<!\d)0\d{2,3}[-—\s]?\d{7,8}(?!\d)/g,
  hotline: /(?<!\d)(?:400|800)[-—\s]?\d{3}[-—\s]?\d{4}(?!\d)/g,
  imWechat: /(?:微信号|微信账号|WX号|wx号|vx号|VX号|威信号|WeChat号)\s*[:：]?\s*([A-Za-z][-_A-Za-z0-9]{5,19})/g,
  // 微信原始 ID 自带「wxid_」前缀，本身就是格式标记，无需「微信号：」标签；
  // 前缀后是大小写字母/数字/下划线/短横，不可能是普通词语，误报面极小。
  imWxid: /(?<![0-9A-Za-z_-])wxid_[0-9A-Za-z_-]{4,24}/gi,
  imQQ: /(?:QQ号|QQ账号|QQ)\s*[:：]?\s*([1-9]\d{4,10})(?!\d)/g,
  uscc: /(?<![0-9A-Z])[159Y][1239]\d{6}[0-9A-HJ-NPQRTUWXY]{10}(?![0-9A-Z])/g,
};

const RE_LICENSE = /(?:律师执业证号|执业证号|执业证书号|执业证|资格证号|法律职业资格证号|公证员执业证号)\s*[:：]?\s*第?\s*([A-Za-z]?\d{15,20})/g;
// 身份证关键词路径额外接受 15 位老身份证（2013 年前签发，旧案卷常见）；
// 裸号仍只认 18 位，避免把 15 位账号/编号误当证件号。
const RE_IDCARD_LOOSE = /(?:公民身份号码|居民身份号码|身份号码|身份证号码|身份证号|身份证|证件号码|证件号)\s*[:：]?\s*((?:[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]|[1-9]\d{5}\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3})(?!\d))/g;
// 关键词路径：文书里常见「交易卡号为“xxxx”」「账号是 xxxx」「银行账号：（xxxx）」。
// 关键词本身即语义证据，不再要求 Luhn——实务中测试号/旧卡号校验位可能不合法，
// 但写在卡号字段里就必须遮蔽。裸号仍走严格校验（另有弱语境兜底，见 scanBankWeak）。
const RE_BANK_KEYWORD = /(?:银行结算账户|交易卡号|银行卡号|银行账号|储蓄卡号|借记卡号|信用卡号|卡号|账号|账户号)\s*(?:为|是)?\s*[:：]?\s*[“"‘'（(\[]?\s*((?:\d[\s\-—－]?){12,20}\d)/g;
// 弱语境兜底：不合法校验位的长卡号，若紧跟银行/交易/转账等语义词，也按卡号处理。
// 只覆盖 16–19 位且落在常见卡组织前缀，避免把模板号/流水号误当卡号。
const BANK_CONTEXT_RE = /(?:银行卡|卡号|账号|账户|银行|交易|转账|转帐|支付|收款|付款|消费|刷卡|储蓄|借记|信用|网银|汇款|工资|流水)/;
const BANK_BIN_RE = /^(?:62|60|4\d|5[1-5]|3[47]|35(?:2[89]|[3-8]))/;
// 手机号关键词路径：字段里明确写了「手机号/电话」时，号码格式容许脏数据（12 位、
// 分隔符等），不再依赖 11 位裸号正则。只捕获号码本身，标签不进屏蔽区间。
const RE_PHONE_KEYWORD = /(?:手机号|手机号码|联系电话|送达电话|电话|手机)\s*(?:为|是)?\s*[:：]?\s*[“"‘'（(\[]?\s*(1[\d\-\s]{9,14})/g;
const normalizePhone = (s) => String(s || '').replace(/[\s\-—－]/g, '');

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'];
const USCC_CHARSET = '0123456789ABCDEFGHJKLMNPQRTUWXY';
const USCC_WEIGHTS = [1, 3, 9, 27, 19, 26, 16, 17, 20, 29, 25, 13, 8, 24, 10, 30, 28];

export function isValidUscc(s) {
  if (!/^[159Y][1239]\d{6}[0-9A-HJ-NPQRTUWXY]{10}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    const ci = USCC_CHARSET.indexOf(s[i]);
    if (ci < 0) return false;
    sum += ci * USCC_WEIGHTS[i];
  }
  return USCC_CHARSET[(31 - (sum % 31)) % 31] === s[17];
}

export function isValidIdCard(s) {
  if (!s || s.length !== 18) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * ID_WEIGHTS[i];
  return ID_CHECK[sum % 11] === s[17].toUpperCase();
}

export function luhnValid(s) {
  let sum = 0;
  let alt = false;
  for (let i = s.length - 1; i >= 0; i--) {
    let d = Number(s[i]);
    if (Number.isNaN(d)) return false;
    if (alt) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const cleanBank = (s) => String(s || '').replace(/[\s\-—－]/g, '');
function isValidBank(raw) {
  const digits = cleanBank(raw);
  return /^\d{13,19}$/.test(digits) && luhnValid(digits);
}

/** 校验位不合法、但处于银行语义语境中的卡号：补足「卡号为xxx」之外的裸号场景 */
function scanBankWeak(text, out) {
  RE.bank.lastIndex = 0;
  let m;
  while ((m = RE.bank.exec(text)) !== null) {
    if (m.index === RE.bank.lastIndex) RE.bank.lastIndex++;
    const raw = m[0];
    const digits = cleanBank(raw);
    if (isValidBank(raw) || !/^\d{16,19}$/.test(digits) || !BANK_BIN_RE.test(digits)) continue;
    const ctx = text.slice(Math.max(0, m.index - 24), Math.min(text.length, m.index + raw.length + 24));
    if (!BANK_CONTEXT_RE.test(ctx)) continue;
    out.push({ type: 'bank', start: m.index, end: m.index + raw.length, value: digits });
  }
}

function detectStrong(text, opts) {
  const out = [];
  const scan = (re, type, validate?, normalize?) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index === re.lastIndex) re.lastIndex++;
      const raw = m[0];
      if (validate && !validate(raw)) continue;
      out.push({ type, start: m.index, end: m.index + raw.length, value: normalize ? normalize(raw) : raw });
    }
  };
  const scanGrouped = (re, type, normalize?) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[1] == null) continue;
      const start = m.index + m[0].lastIndexOf(m[1]);
      const raw = m[1];
      out.push({ type, start, end: start + raw.length, value: normalize ? normalize(raw) : raw });
    }
  };
  if (opts.idCard !== false) {
    scan(RE.idCard, 'idCard');
    scanGrouped(RE_IDCARD_LOOSE, 'idCard');
  }
  if (opts.license !== false) scanGrouped(RE_LICENSE, 'license');
  if (opts.caseNo !== false) scan(RE.caseNo, 'caseNo');
  if (opts.bank !== false) {
    scan(RE.bank, 'bank', isValidBank, cleanBank);
    scanGrouped(RE_BANK_KEYWORD, 'bank', cleanBank);
    scanBankWeak(text, out);
  }
  if (opts.phone !== false) {
    scan(RE.phone, 'phone');
    scanGrouped(RE_PHONE_KEYWORD, 'phone', normalizePhone);
  }
  if (opts.email !== false) scan(RE.email, 'email');
  if (opts.passport !== false) scan(RE.passport, 'passport');
  if (opts.plate !== false) scan(RE.plate, 'plate');
  if (opts.landline === true) { scan(RE.landline, 'landline'); scan(RE.hotline, 'landline'); }
  if (opts.im === true) {
    scanGrouped(RE.imWechat, 'im');
    scan(RE.imWxid, 'im');
    scanGrouped(RE.imQQ, 'im');
  }
  if (opts.uscc === true) scan(RE.uscc, 'uscc', isValidUscc);
  return out;
}

const EXCLUSION_RE = [
  /(?:性别|gender)\s*[:：]?\s*(?:男|女|男性|女性|其它|其他)/gi,
  /(?:年龄|age|岁数)\s*[:：]?\s*\d{1,3}(?:\.\d+)?\s*(?:岁|周岁|岁半)?/gi,
  /\d{1,3}\s*(?:周岁|岁半|岁)/g,
  /(?:出生日期|生日|出生|birth(?:day|date)?)\s*[:：]?\s*\d{2,4}\s*[-/年.]\s*\d{1,2}\s*[-/月.]\s*\d{1,2}\s*日?/gi,
  /民族\s*[:：]?\s*[\u4e00-\u9fa5]{1,8}/g,
];

function exclusionRanges(text) {
  const out = [];
  for (const re of EXCLUSION_RE) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) out.push([m.index, m.index + m[0].length]);
  }
  // 占位符里的类型文字（如〔手机号·ab12cd〕）不是正文，复检不得把「手机号」
  // 再当成姓名；屏蔽稿必须与明文用同一套检测器，因此在这里统一排除。
  TOKEN_LOOK_ALL.lastIndex = 0;
  let tm;
  while ((tm = TOKEN_LOOK_ALL.exec(text)) !== null) out.push([tm.index, tm.index + tm[0].length]);
  return out;
}

// 规范性文件文号不是案件案号：「中办发〔2015〕60号」「法发〔2016〕14号」
// 「涟政发〔2026〕5号」是机关发文编号，不含案件当事人信息，项目自检文档
// 明确列为「未变化」。案号模式的括号本身无法区分两者，因此按左侧发文代字
// 做封闭类排除（政发/办发/法发/厅发…），不改案号正则、不放宽检察文书案号。
// 「南检刑诉〔2026〕15号」等检刑诉案号仍按案号屏蔽。
const DOC_ISSUE_PREFIX_RE = /(?:政发|办发|法发|厅发|委发|部发|会发|署发|局发|院发)$/;
function isDocumentNumber(text, it) {
  if (it.type !== 'caseNo') return false;
  // 正则从年份括号起匹配，取括号左侧 8 字判断发文代字。
  const before = text.slice(Math.max(0, it.start - 8), it.start);
  return DOC_ISSUE_PREFIX_RE.test(before);
}

const PRIORITY = {
  caseNo: 0, idCard: 1, license: 2, uscc: 2, bank: 3, phone: 4,
  landline: 4, passport: 5, email: 6, im: 6, plate: 7,
  org: 8, address: 9, native: 9, name: 10,
};

/**
 * 案号前缀补回：正则从括号年份起匹配，「南检刑诉[2026]Z25号」中机关简称会被留下，
 * 「苏淮（涟）援刑指字【2026】…」中省市简称+地市括注也会被留下。
 * 这里只对已检出的案号向左补回紧邻的「[简称+（括注）] + 类别词」，且不吞进已被识别为
 * 机构/地址/姓名的部分，避免把「临江市望湖区人民检察院南检刑诉…」整体吞成案号。
 */
// 可选「省市简称 + （地市/区县括注）」段：如 苏淮（涟）
const CASE_PREFIX_LOCALITY = '(?:[\\u4e00-\\u9fa5]{0,6}[（(][\\u4e00-\\u9fa5]{1,3}[）)])?';
const CASE_PREFIX_RE = new RegExp(
  CASE_PREFIX_LOCALITY
  + '[\\u4e00-\\u9fa5]{0,2}(?:检|刑|民|行|政|执|他)(?:刑诉|民诉|行诉|刑初|民初|民终|刑终|指字|刑指|检字|政发|执字|他字)$'
);
// 机关类别字（院/局/委/所…）不属于案号简称，前缀补回遇到它们即停。
// 机关整体不脱敏后不再有 org item 充当 blocker，这里必须自己识别边界，
// 否则「人民检察院南检刑诉…」会吞成「院南检刑诉…」。
const CASE_ORG_TAIL_RE = /^(?:人民法院|检察院|委员会|监察委|公安局|公安厅|派出所|司法局|司法厅|司法所|人民政府|中心|法院|院|局|厅|处|署|庭|所|部|委|会)/;
function extendCasePrefixes(text, items) {
  for (const it of items) {
    if (it.type !== 'caseNo') continue;
    const before = text.slice(Math.max(0, it.start - 12), it.start);
    const m = CASE_PREFIX_RE.exec(before);
    if (!m) continue;
    let prefix = m[0].replace(/^[以在向由给经为与和及对从当被把了新的]+/, '');
    // 去掉吞入的机关类别字（「院南检刑诉」→「南检刑诉」）；若整段都是类别字则不补。
    const orgTail = CASE_ORG_TAIL_RE.exec(prefix);
    if (orgTail) {
      prefix = prefix.slice(orgTail[0].length);
      if (!prefix) continue;
    }
    const prefixStart = it.start - prefix.length;
    const blockers = items.filter((o) => o !== it && o.start < it.start && o.end > prefixStart);
    if (blockers.length) {
      const coverEnd = Math.max(...blockers.map((o) => o.end));
      if (coverEnd >= it.start) continue;
      it.start = coverEnd;
    } else {
      it.start = prefixStart;
    }
    it.value = text.slice(it.start, it.end);
  }
  return items;
}

function dedupe(items) {
  const sorted = items.slice().sort((a, b) => {
    const exact = (a.start - b.start) || (a.end - b.end) || (PRIORITY[a.type] - PRIORITY[b.type]);
    if (exact) return exact;
    return a.type === b.type ? 0 : a.type.localeCompare(b.type);
  });
  const unique = [];
  for (const it of sorted) {
    const prev = unique[unique.length - 1];
    if (prev && prev.start === it.start && prev.end === it.end && prev.type === it.type) continue;
    unique.push(it);
  }
  unique.sort((a, b) => (a.start - b.start) || (PRIORITY[a.type] - PRIORITY[b.type]) || ((b.end - b.start) - (a.end - a.start)));
  const out = [];
  for (const it of unique) {
    const last = out[out.length - 1];
    if (last && it.start < last.end) {
      // 完全包含关系：保留覆盖范围更大的一方（遮大必遮小），不再按类型优先级裁剪。
      // 否则「汉东省渡溪县湖田镇湖滨居委会裴庄46号」会被已命中的机构
      // 「…湖滨居委会」整段吃掉，地址尾「裴庄46号」漏遮。
      if (it.start <= last.start && it.end > last.end) {
        out[out.length - 1] = it;
        continue;
      }
      if (it.start >= last.start && it.end <= last.end) continue;
      const better = PRIORITY[it.type] < PRIORITY[last.type]
        || (PRIORITY[it.type] === PRIORITY[last.type] && (it.end - it.start) > (last.end - last.start));
      if (better) out[out.length - 1] = it;
    } else {
      out.push(it);
    }
  }
  return out;
}

/** 检测项中文标签（与工作室「检测项」面板一致），供提示文案使用 */
export const DETECT_LABELS: Record<string, string> = {
  phone: '手机号', idCard: '身份证号', bank: '银行卡号', email: '电子邮箱',
  name: '中文姓名', address: '通讯地址', passport: '护照号', plate: '车牌号',
  caseNo: '案号', license: '执业证号', org: '机构名称',
  landline: '固定电话', im: '社交账号', native: '籍贯', uscc: '信用代码',
};

/** 默认关闭的检测项：不参与「检测项已关闭」提示（社交账号默认就不检测） */
const DETECT_DEFAULT_OFF = new Set(['im', 'hkmt']);

/**
 * 列出被用户关掉（默认应开启）的检测项中文名。
 * 用于屏蔽完成提示 / 历史摘要的透明化：避免「只屏蔽了一部分」却不知道
 * 是开关没开造成的。全开或只关默认关闭项时返回空数组。
 */
export function disabledDetectLabels(toggles: Record<string, boolean> | undefined | null): string[] {
  return Object.keys(DETECT_LABELS)
    .filter((k) => !DETECT_DEFAULT_OFF.has(k) && toggles && toggles[k] === false)
    .map((k) => DETECT_LABELS[k]);
}

/* ---------------- 字段标签前置解析 ----------------
 * 形如「申请人1手机号：138…」的字段行，左侧是结构标签、不是实体。
 * 先把标签区间保护起来（绝不进检测器），再把右侧整值按标签类型作为强制项。
 * 这样字段标签不会被误认成姓名，姓名/机构也不会只遮住前半截。
 */
type FieldType = 'phone' | 'idCard' | 'uscc' | 'address' | 'caseNo' | 'name' | 'org' | 'none';

// Word 段落内的换行是 <w:br/>，不会进入文本节点；同一逻辑块里多个字段会
// 直接首尾相接。因此字段定位不能依赖 ^...$，要按「已知标签 + 冒号」扫描。
// 长标签排前面，避免「地址」先于「送达地址」截断。
const FIELD_KEY_SUFFIXES = [
  '统一社会信用代码', '公民身份号码', '身份证号码', '手机号码', '联系电话', '送达电话',
  '诉讼请求和依据', '利息计算方式', '事实和理由', '每月还款日', '首期时间', '尾期时间',
  '时间节点', '标的总额', '调解组织', '机构名称', '单位名称', '送达地址', '通讯地址',
  '家庭地址', '身份证号', '证件号码', '出生日期', '还款期限', '每期还款', '证据清单',
  '达成意见', '执行时间', '首期', '尾期', '分期', '调解费', '年龄', '性别', '民族',
  '案由', '地点', '金额', '标的额', '手机号', '手机', '电话', '证件号', '身份证',
  '信用代码', '住所地', '住所', '住址', '地址', '案号', '调号', '收件人', '联系人',
  '姓名', '记录员', '调解员', '审判员', '代理人', '负责人', '当事人', '被申请人',
  '申请人', '机构', '单位', '组织', '公司', '出生', '生日',
  // 「机构2名称 / 单位1名称」这类带序号的复合标签：OWNER_PREFIX 已吞掉
  // 「机构 + 序号」，此处补一个裸「名称」让后缀接上，否则整行识别不到，
  // 上一个字段的值会一路吞到文末（李悦 + 机构2/3/4 整段被当成一个机构）。
  '名称',
].sort((a, b) => b.length - a.length);
const FIELD_OWNER_PREFIX = '(?:申请人|被申请人|经营者|法人|代理人|收件人|联系人|当事人|负责人|调解员|记录员|审判员|机构|单位)?\\d{0,2}';
const FIELD_KEY_RE = new RegExp(FIELD_OWNER_PREFIX + '(?:' + FIELD_KEY_SUFFIXES.join('|') + ')[：:]', 'g');

function fieldTypeOf(rawKey: string): FieldType | null {
  const k = String(rawKey || '').replace(/[\s\d]/g, '');
  if (!k) return null;
  if (/(?:手机号|手机号码|联系电话|送达电话|电话|手机)$/.test(k)) return 'phone';
  if (/(?:身份证号|身份证号码|公民身份号码|证件号码|证件号|身份证)$/.test(k)) return 'idCard';
  if (/(?:统一社会信用代码|信用代码)$/.test(k)) return 'uscc';
  if (/(?:送达地址|通讯地址|家庭地址|住址|地址|住所地|住所|地点)$/.test(k)) return 'address';
  if (/(?:案号|调号)$/.test(k)) return 'caseNo';
  if (/(?:收件人|联系人|姓名|记录员|调解员|审判员|代理人|负责人|当事人|被申请人|申请人)$/.test(k)) return 'name';
  if (/(?:机构名称|单位名称|调解组织|机构|单位|组织|公司)$/.test(k)) return 'org';
  // 已知的非敏感结构标签：只保护标签本身，不遮字段值。
  if (/(?:出生|生日|出生日期|年龄|性别|民族|案由|时间节点|标的总额|标的额|金额|利息计算方式|证据清单|事实和理由|诉讼请求和依据|达成意见|执行时间|分期|首期|尾期|每期还款|每月还款日|还款期限|首期时间|尾期时间|调解费)$/.test(k)) return 'none';
  return null;
}

const TOKEN_LOOK = /〔[\u4e00-\u9fa5]{1,6}·[0-9a-f]{6,12}〕|〔已屏蔽〕/;
const TOKEN_LOOK_ALL = /〔[\u4e00-\u9fa5]{1,6}·[0-9a-f]{6,12}〕|〔已屏蔽〕/g;
// 显式姓名/收件人字段：整值即人名，不再套用叙述句的虚词收尾守卫
// （「李家和」的「和」会被通用姓名守卫误拒，导致只遮「李家」）。
const FIELD_NAME_RE = /^[\u4e00-\u9fa5·]{2,6}$/;
const FIELD_SPEECH_START_RE = /^(?:现在|当时|目前|请|是否|能否|可以|应当|应该|必须|需要|同意|如实|自愿|首先|其次|最后|上述|本案|双方|经本|要求|陈述|无异议|核对)/;

/** 按字段标签校验整值；返回用于编码的规范值与用于定位的原始片段。 */
function fieldValueOf(type: FieldType, rawValue: string): any {
  const v = String(rawValue || '').trim().replace(/^[“"'‘']+|[”"'’']+$/g, '');
  if (!v || TOKEN_LOOK.test(v) || v.length > 120) return false;
  switch (type) {
    case 'phone': {
      const digits = normalizePhone(v);
      return /^1\d{9,12}$/.test(digits) || /^0\d{2,3}\d{7,8}$/.test(digits)
        ? { type: 'phone', value: digits, span: v } : false;
    }
    case 'idCard': {
      const digits = v.replace(/\s/g, '').toUpperCase();
      return /^\d{15}$|^\d{17}[\dX]$/.test(digits)
        ? { type: 'idCard', value: digits, span: v } : false;
    }
    case 'uscc': {
      const m = /([0-9A-Z]{18}(?:\([0-9-]+\))?)/.exec(v.toUpperCase());
      // 只遮 18 位主体；「(1-1)」分支标识不是信用代码的一部分，保留原文。
      return m ? { type: 'uscc', value: m[1].slice(0, 18), span: m[1].slice(0, 18) } : false;
    }
    case 'address':
      return v.length >= 6 ? { type: 'address', value: v, span: v } : false;
    case 'caseNo':
      // 模板号（如「(2026)调00000000号」）也按案号屏蔽：文书里的字段值一律视为案件信息。
      return /[（(\[【［〔﹝]\s*(?:19|20)\d{2}/.test(v)
        ? { type: 'caseNo', value: v, span: v } : false;
    case 'org':
      return v.length >= 4 && ORG_SUFFIXES.some((s) => v.endsWith(s))
        ? { type: 'org', value: v, span: v } : false;
    case 'name':
      // 企业名写进「姓名」字段时按机构处理，不再截成 2~3 字人名。
      if (v.length >= 5 && ORG_SUFFIXES.some((s) => v.endsWith(s))) {
        return { type: 'org', value: v, span: v };
      }
      // 显式姓名栏不再套用叙述句的「末字虚词」守卫：「李家和」必须整值识别。
      return FIELD_NAME_RE.test(v) && v.length <= 8 && !isFieldPhrase(v)
        ? { type: 'name', value: v, span: v } : false;
    default:
      return false;
  }
}

/** 收集字段标签保护区间与强制项；值截止到下一个字段标签或块尾。 */
export function fieldHits(text: string) {
  const labelRanges: Array<[number, number]> = [];
  const forced: any[] = [];
  const marks: Array<{ keyStart: number; labelEnd: number; colonEnd: number }> = [];
  FIELD_KEY_RE.lastIndex = 0;
  let km: RegExpExecArray | null;
  while ((km = FIELD_KEY_RE.exec(text)) !== null) {
    const colonEnd = km.index + km[0].length;
    marks.push({ keyStart: km.index, labelEnd: colonEnd - 1, colonEnd });
  }
  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i];
    const key = text.slice(cur.keyStart, cur.labelEnd);
    const type = fieldTypeOf(key);
    if (!type) continue;
    labelRanges.push([cur.keyStart, cur.labelEnd]);
    if (type === 'none') continue;
    // 值取到下一个已知字段标签之前。Word 的 <w:br/> 不进入文本节点，
    // 所以同一段落里的「记录员：李飞申请人1姓名：黄子涛」也能正确切分。
    const valueEnd = i + 1 < marks.length ? marks[i + 1].keyStart : text.length;
    const raw = text.slice(cur.colonEnd, valueEnd);
    const got = fieldValueOf(type, raw);
    if (!got) continue;
    const pos = raw.indexOf(got.span);
    if (pos < 0) continue;
    const start = cur.colonEnd + pos;
    forced.push({ type: got.type, start, end: start + got.span.length, value: got.value });
  }
  return { labelRanges, forced };
}

/**
 * @param {string} text
 * @param {{toggles?:Record<string,boolean>, knownEntities?:{name:Set,org:Set,address:Set},
 *   knownNames?:Set<string>, knownPlaces?:Set<string>, knownNameHashes?:Set<string>}} [options]
 */
export function detect(text, options: any = {}) {
  const source = String(text || '');
  const toggles = {
    phone: true, idCard: true, bank: true, email: true,
    passport: true, name: true, address: true, plate: true,
    caseNo: true, license: true, org: true,
    landline: true, im: false, native: true, uscc: true,
    ...(options.toggles || {}),
  };
  const { labelRanges, forced } = fieldHits(source);
  const forcedSpans = forced.map((f) => [f.start, f.end] as [number, number]);
  const items = detectStrong(source, toggles);
  items.push(...detectEntities(source, { ...options, toggles }));
  const excluded = exclusionRanges(source);
  const filtered = items.filter((it) => !excluded.some(([a, b]) => it.start >= a && it.end <= b)
    && !labelRanges.some(([a, b]) => it.start < b && it.end > a)
    && !forcedSpans.some(([a, b]) => it.start < b && it.end > a)
    && !isDocumentNumber(source, it));
  const accepted = filtered.concat(forced.filter((f) => toggles[f.type] !== false));
  const deduped = extendCasePrefixes(source, dedupe(accepted));
  const counts = {};
  for (const it of deduped) counts[it.type] = (counts[it.type] || 0) + 1;
  return { items: deduped, counts };
}
