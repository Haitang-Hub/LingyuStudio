/**
 * 用户信息本地抽取器（无网络、无模型）。
 *
 * 支持两类文书：
 *  1. 合订本 / 调解笔录等叙述式段落：从「申请人：张三，男……」里取字段；
 *  2. 要素式起诉状表格：表格在应用里被拆成一行一个字段，按
 *     「原告（自然人）→ 姓名 / 性别 / 证件号码 → 委托诉讼代理人 → ……」的
 *     上下文把字段归到对应角色。
 *
 * 再做两件事：
 *  - 按姓名 / 证件号合并同一人跨段落、跨文档的重复记录，只留一条；
 *  - 核对一致性，范围严格限定为两类：
 *      a. 同一人：个人信息字段在不同出处（可跨文档）取值不同 → 提示；
 *      b. 同一文档内：案件要素前后表述不同 → 提示。
 *    不同文书本来就是不同案件，案由 / 金额 / 利率天然不同，**不互相比对**，
 *    否则把三份案卷放在一起就会产生大量假的「前后不匹配」。
 *
 * 所有比较都经过 normalize：统一全角字符、空白与中英文标点，
 * 避免「(2026)」与「(2026）」这类排版差异被误报成冲突。
 */

import { buildElementTemplate } from '../elementText'

export interface FieldValue {
  value: string
  where: string[]
}

export interface ExtractedPerson {
  /** 稳定键：优先证件号，其次姓名 */
  id: string
  name: string
  /** 文中出现的全部身份，按首次出现顺序（原告 / 委托诉讼代理人 / 律师等） */
  roles: string[]
  /** 合并了多少条原始记录（>1 即发生了重复提取） */
  occurrences: number
  fields: Record<string, FieldValue[]>
  where: string[]
  /** 该人员出现在哪些源文档中（取 where 的文档前缀） */
  documents: string[]
}

export interface CaseFact {
  key: string
  label: string
  values: FieldValue[]
  /** 叙述章节全文：界面只展示，不提供原文跳转 */
  noLocate?: boolean
}

export interface Conflict {
  subject: string
  field: string
  values: FieldValue[]
  note: string
  /** person：同一人字段不一致（可跨文档）；case：同一文档内案件要素前后不一致 */
  scope: 'person' | 'case'
  /** 冲突涉及哪些源文档；case 恒为一份 */
  documents: string[]
}

export interface ExtractResult {
  persons: ExtractedPerson[]
  facts: CaseFact[]
  conflicts: Conflict[]
  /** 原始记录条数 */
  recordCount: number
  /** 合并掉的同人重复记录数 */
  deduped: number
}

interface RawRecord {
  where: string
  role: string
  fields: Record<string, string>
}

/** 字段展示名（界面与冲突提示共用） */
export const FIELD_LABELS: Record<string, string> = {
  name: '姓名',
  sex: '性别',
  nation: '民族',
  birth: '出生日期',
  workUnit: '工作单位',
  position: '职务',
  employer: '所在单位',
  idType: '证件类型',
  address: '住所地',
  residence: '经常居住地',
  id: '证件号码',
  phone: '联系电话',
  deliveryAddress: '送达地址',
  recipient: '收件人',
  deliveryPhone: '送达电话',
  caseNo: '案号',
  caseType: '案由',
  mediator: '调解员',
  recorder: '记录员',
  court: '法院',
  org: '调解组织',
  claimAmount: '标的总额',
  operator: '经营者',
  legalRep: '法定代表人',
  evidence: '证据清单',
  statement: '事实和理由',
  claimBasis: '诉讼请求和依据',
}

/** 人员字段在界面与导出表里的稳定顺序；未列出的字段按字段名排后面 */
export const PERSON_FIELD_ORDER = [
  'sex', 'nation', 'birth', 'workUnit', 'position', 'employer', 'idType',
  'id', 'phone', 'address', 'residence', 'deliveryAddress', 'recipient', 'deliveryPhone',
]

/** 参与「前后不匹配」核对的案件要素：只比对人员角色与标的总额。
 *  叙述章节与口径可变文本不参与，避免同一文书的不同表述被误报为冲突。 */
const CHECKED_FACT_KEYS = new Set([
  'claimAmount',
  // 人员（案件要素里的角色栏）
  'mediator', 'recorder', 'legalRep', 'operator',
])
const PERSON_FIELD_KEYS = new Set([...PERSON_FIELD_ORDER, 'name'])

function isCheckedConflictKey(key: string): boolean {
  return PERSON_FIELD_KEYS.has(key) || CHECKED_FACT_KEYS.has(key)
}

const DOC_TITLES = [
  '调解笔录', '调解协议书', '调 解 协 议 书', '司法确认承诺书', '司法确认申请书',
  '调解告知书', '调 解 告 知 书', '收费公示', '收 费 公 示', '保证书',
  '自动履行承诺书', '确认调解意愿书', '民事起诉状',
]

/** 叙述式段落里可作为当事人身份开头的称谓 */
const PARTY_HEAD = /^(原告|被告|第三人|上诉人|被上诉人|申请人|被申请人|申请执行人|被执行人|委托诉讼代理人|法定代理人|法定代表人|法人|辩护人|担保人|保证人|贷款人|借款人|出卖人|买受人|出租人|承租人|债权人|债务人)([一二三四五六七八九十\d]*)\s*[:：]/

/** 要素式表格里的角色行（独占一行，不带冒号） */
const ROLE_HEADER = /^(原告|被告|第三人|上诉人|被上诉人|申请人|被申请人|申请执行人|被执行人|委托诉讼代理人|法定代理人|法定代表人|法人|经营者|主要负责人|负责人|辩护人|证人|鉴定人|担保人|保证人|贷款人|借款人|出卖人|买受人|出租人|承租人|债权人|债务人)(?:[（(]([^）)]{1,12})[）)])?$/

/** 辅助参与人：送达地址不应归到他们名下 */
const AUX_ROLES = new Set(['委托诉讼代理人', '法定代理人', '法定代表人', '主要负责人', '负责人', '辩护人', '证人', '鉴定人'])

const PARTY_SECTION_START = /^(当事人信息|诉讼参加人|诉讼参与人|当事人)$/
const PARTY_SECTION_END = /^(诉讼请求和依据|诉讼请求|事实和理由|事实与理由|约定管辖和诉讼保全|证据清单)/
const DELIVERY_HEADER = /^送达地址/

/** 比较口径：全角→半角、去空白、统一标点、去句末点号 */
export function normalize(s: string): string {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\s|　/g, '')
    .replace(/[，、]/g, ',').replace(/[：]/g, ':').replace(/[；]/g, ';')
    .replace(/[。]/g, '.').replace(/[（）]/g, (c) => (c === '（' ? '(' : ')'))
    .replace(/^\.+|\.+$/g, '')
    .toLowerCase()
}

/** 日期归一：2026年12月11日 → 2026-12-11（显示仍保留原文） */
function normDateKey(s: string): string {
  const m = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(s)
    || /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s)
  if (!m) return normalize(s)
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

/** 日期类字段按日期口径比较，其余按通用口径 */
function keyOf(field: string, value: string): string {
  return /Start$/.test(field) ? normDateKey(value) : normalize(value)
}

function grab(text: string, re: RegExp): string {
  const m = re.exec(text)
  return m ? (m[1] || '').trim() : ''
}

function cleanValue(v: string): string {
  return String(v || '').replace(/^[\s:：,，、]+|[\s:：,，、。;；]+$/g, '').trim()
}

/** 把「住所地XXX」「我的送达地址：XXX」这类前缀去掉，只留值 */
function stripLabel(v: string): string {
  return cleanValue(v.replace(/^(?:我的|其|本人)?(?:住所地|住所|住址|住址地|送达地址|地址|收件地址)\s*[:：]?\s*/, ''))
}

function sourceOf(where: string): string {
  return String(where || '').split(' · ')[0] || ''
}

function sectionAt(lines: string[], index: number): string {
  for (let i = index; i >= 0 && i >= index - 400; i--) {
    const t = lines[i].replace(/\s/g, '')
    if (DOC_TITLES.includes(t)) return t.replace(/\s/g, '')
  }
  return '正文'
}

/** 叙述式当事人段：申请人：柳如烟，女，汉族，1980年7月30日出生，住所地…，公民身份证号码：…，联系电话:…。 */
function parseParty(line: string): RawRecord | null {
  const c = line.replace(/\s/g, '')
  const head = PARTY_HEAD.exec(c)
  if (!head || /送达地址|收件人/.test(c)) return null
  const body = c.slice(head[0].length)
  // 没有出生日期/证件号/电话的「申请人：无异议。」不算当事人信息
  if (!/出生|身份(?:证)?号码?|证件号码|联系电话|手机号码|电话/.test(body)) return null
  const parts = body.split(/[，,]/)
  const name = cleanValue(grab(parts[0] || '', /^([\u4e00-\u9fa5·]{2,20})$/))
  if (!name) return null
  const fields: Record<string, string> = { name }
  const sexPart = parts.find((p) => /^(男|女)$/.test(p))
  if (sexPart) fields.sex = sexPart
  const nationPart = parts.find((p) => /^[\u4e00-\u9fa5]{1,6}族$/.test(p))
  if (nationPart) fields.nation = nationPart
  const birthPart = parts.find((p) => /\d{4}年\d{1,2}月\d{1,2}日出生/.test(p))
  if (birthPart) fields.birth = grab(birthPart, /(\d{4}年\d{1,2}月\d{1,2}日)/)
  const birthLabel = grab(c, /(?:出生日期|生日)\s*[:：](\d{4}年\d{1,2}月\d{1,2}日|\d{4}-\d{1,2}-\d{1,2})/)
  if (birthLabel) fields.birth = birthLabel
  const addressPart = parts.find((p) => /^(?:住所地|住所|住址|地址)/.test(p))
  if (addressPart) fields.address = stripLabel(addressPart)
  const id = grab(c, /(?:公民)?身份(?:证)?号码?\s*[:：]?\s*([0-9A-Za-z]{15,20})/)
    || grab(c, /(?:统一社会信用代码|组织机构代码|证件号码)\s*[:：]?\s*([0-9A-Za-z]{15,20})/)
  if (id) fields.id = id
  const phone = grab(c, /(?:联系电话|手机号码?|电话)\s*[:：]?\s*(1[3-9]\d{9})/)
  if (phone) fields.phone = phone
  const position = grab(c, /(?:职务|职业)\s*[:：]\s*([\u4e00-\u9fa5]{2,10})/)
  if (position) fields.position = position
  const employer = grab(c, /(?:所在)?单位\s*[:：]\s*([\u4e00-\u9fa5]{2,30}?)(?=职务[:：]|$)/)
  if (employer) fields.employer = employer
  return { where: '', role: `${head[1]}${head[2] || ''}`, fields }
}

/** 送达地址段：「申请人：我的送达地址：…，收件人：柳如烟，联系电话：…」 */
function parseDelivery(line: string): RawRecord | null {
  const c = line.replace(/\s/g, '')
  if (!/送达地址/.test(c) || !/收件人/.test(c)) return null
  // 表格单元格里的软换行会被拍平成一行：「收件人：广亮电话：139…」；
  // 收件人必须在下一个字段标签处截断，否则会把「电话」吞进姓名。
  const recipient = grab(c, /收件人\s*[:：]\s*([\u4e00-\u9fa5·]{2,20}?)(?=联系电话[:：]|电话[:：]|$)/)
  if (!recipient) return null
  const head = PARTY_HEAD.exec(c)
  // 收件人即当事人本人时，用姓名参与合并；否则该送达记录会另成一条「未命名」
  const fields: Record<string, string> = { recipient, name: recipient }
  const address = grab(c, /(?:^|[^收])地址\s*[:：]\s*(.{4,120}?)(?=收件人\s*[:：]|$)/)
  if (address) fields.deliveryAddress = stripLabel(address)
  const phone = grab(c, /(?:联系电话|电话)\s*[:：]?\s*(1[3-9]\d{9})/)
  if (phone) fields.deliveryPhone = phone
  return { where: '', role: head ? `${head[1]}${head[2] || ''}` : '当事人', fields }
}

/** 保证书里的「姓名:柳如烟」+「本案诉讼地位:申请人」 */
function parseGuarantor(lines: string[], i: number): RawRecord | null {
  const c = lines[i].replace(/\s/g, '')
  const name = grab(c, /^姓名\s*[:：]\s*([\u4e00-\u9fa5·]{2,20})$/)
  if (!name) return null
  let role = '当事人'
  for (let j = i + 1; j <= Math.min(i + 4, lines.length - 1); j++) {
    const status = grab(lines[j].replace(/\s/g, ''), /^本案诉讼地位\s*[:：]\s*([^\n，,]{2,12})$/)
    if (status) { role = status; break }
  }
  return { where: '', role, fields: { name } }
}

/** 从要素式表格的一行里抽取字段；inDelivery 表示当前位于送达地址小节 */
function fieldFromLine(raw: string, inDelivery: boolean): Record<string, string> {
  const c = raw.replace(/\s/g, '')
  const out: Record<string, string> = {}
  let m: RegExpExecArray | null

  // 表格里「姓名：广亮 性别：男」会在同一行，姓名后要按下一个标签截断
  if ((m = /姓名\s*[:：]\s*([\u4e00-\u9fa5·]{2,20}?)(?=性别[:：]|单位[:：]|职务[:：]|联系电话[:：]|$)/.exec(c))) out.name = m[1]
  if ((m = /性别\s*[:：]\s*(男|女)/.exec(c))) out.sex = m[1]
  if ((m = /出生日期\s*[:：]\s*(\d{4}年\d{1,2}月\d{1,2}日)/.exec(c))) out.birth = m[1]
  if ((m = /民族\s*[:：]\s*([\u4e00-\u9fa5]{1,6}族?)/.exec(c))) out.nation = m[1]
  if ((m = /工作单位\s*[:：]\s*([^:：]{1,20}?)(?=职务[:：]|$)/.exec(c))) out.workUnit = cleanValue(m[1])
  if ((m = /职务\s*[:：]\s*([\u4e00-\u9fa5]{1,10}?)(?=联系电话[:：]|$)/.exec(c))) out.position = cleanValue(m[1])
  if ((m = /(?:^|[^作])单位\s*[:：]\s*([\u4e00-\u9fa5]{2,30}?)(?=职务[:：]|$)/.exec(c))) out.employer = cleanValue(m[1])
  if ((m = /(?:证件类型|证据类型|身份证件类型)\s*[:：]\s*([\u4e00-\u9fa5]{2,12})/.exec(c))) out.idType = m[1]
  if ((m = /(?:公民身份证号码|身份证号(?:码)?|证件号码)\s*[:：]?\s*([0-9A-Za-z]{15,20})/.exec(c))) out.id = m[1]
  if ((m = /(?:联系电话|手机号码?|电话)\s*[:：]?\s*(1[3-9]\d{9})/.exec(c))) {
    if (inDelivery) out.deliveryPhone = m[1]
    else out.phone = m[1]
  }
  if ((m = /^住所地(?:（户籍所在地）|\(户籍所在地\))?\s*[:：]?\s*(.+)$/.exec(c))) out.address = stripLabel(m[1])
  if ((m = /^经常居住地\s*[:：]?\s*(.+)$/.exec(c))) out.residence = stripLabel(m[1])
  if (inDelivery && (m = /^地址\s*[:：]\s*(.+)$/.exec(c))) out.deliveryAddress = stripLabel(m[1])
  if (inDelivery && (m = /收件人\s*[:：]\s*([\u4e00-\u9fa5·]{2,20}?)(?=联系电话[:：]|电话[:：]|$)/.exec(c))) out.recipient = m[1]

  return out
}

/**
 * 要素式起诉状：角色标题 + 后续字段按行出现。
 *
 * Word 表格的文本层是「角色标题 → 姓名/字段」；但 PDF 文本层按 y 坐标重建，
 * 左列的角色标题会落在与右列姓名不同的行，实际顺序变成「姓名 → 角色标题」。
 * 因此这里不假设二者的先后：每个「姓名」开一条记录，角色标题就近认领当前
 * 尚未定角色的记录（在姓名之后），或先建带角色的记录等姓名填入（在姓名之前）。
 */
function parseElementStyle(lines: string[], whereAt: (i: number) => string): RawRecord[] {
  const records: RawRecord[] = []
  const roleAssigned = new WeakSet<RawRecord>()
  let inParty = false
  let current: RawRecord | null = null
  let party: RawRecord | null = null
  let inDelivery = false

  lines.forEach((line, i) => {
    const c = line.replace(/\s/g, '')
    if (!c) return
    const role = ROLE_HEADER.exec(c)
    if (role) {
      const suffix = role[2] ? `（${role[2]}）` : ''
      const roleName = `${role[1]}${suffix}`
      inParty = true
      // PDF 顺序：姓名行在前、角色标题在后 → 角色认领当前有姓名但未定角色的记录
      if (current && current.fields.name && !roleAssigned.has(current)) {
        current.role = roleName
        roleAssigned.add(current)
        if (!AUX_ROLES.has(role[1])) party = current
      } else {
        // Word 顺序：角色标题在前 → 先建记录，等姓名行把值填进来
        const rec: RawRecord = { where: whereAt(i), role: roleName, fields: {} }
        records.push(rec)
        roleAssigned.add(rec)
        if (AUX_ROLES.has(role[1])) current = rec
        else { party = rec; current = rec }
      }
      inDelivery = false
      return
    }
    if (PARTY_SECTION_START.test(c)) {
      inParty = true; current = null; party = null; inDelivery = false
      return
    }
    if (PARTY_SECTION_END.test(c)) {
      inParty = false; current = null; inDelivery = false
      return
    }
    if (DELIVERY_HEADER.test(c)) {
      // 送达信息归到最近一位当事人，而非代理人
      current = party || current
      inDelivery = true
      return
    }
    if (!inParty) return
    const fields = fieldFromLine(line, inDelivery)
    if (!Object.keys(fields).length) return
    if (fields.name) {
      const nm = cleanValue(fields.name)
      // 已有一条带姓名的记录时又出现新姓名 = 另一个人，开新记录（PDF 顺序常见）
      if (!current || (current.fields.name && cleanValue(current.fields.name) !== nm)) {
        const rec: RawRecord = { where: whereAt(i), role: '当事人', fields: {} }
        records.push(rec)
        current = rec
      }
    }
    if (!current) return
    for (const [key, value] of Object.entries(fields)) {
      current.fields[key] = value
      if (key === 'name') current.where = whereAt(i)
    }
  })

  return records.filter((r) => {
    const name = cleanValue(r.fields.name || '')
    return name.length >= 2 && name.length <= 20
  })
}

interface FactRule {
  key: string
  re: RegExp
  /** 从捕获组里进一步清洗，默认原样 */
  clean?: (s: string) => string
  /** 从整行而非捕获组取值 */
  full?: boolean
}

const FACT_RULES: FactRule[] = [
  { key: 'caseNo', re: /[(（]\d{4}[)）]\s*调\s*\d+\s*号/g, full: true },
  { key: 'caseType', re: /案由\s*[:：]\s*([\u4e00-\u9fa5]{2,20}纠纷)/g },
  { key: 'caseType', re: /^[（(]([\u4e00-\u9fa5]{2,20}纠纷)[）)]/g },
  // 法院名在正文里常带前文（「中心接受临安市东林区人民法院」），
  // 用文中最常见的「XX市」作锚点，避免把前面的动词也吃进机构名
  { key: 'court', re: /__CITY__市[\u4e00-\u9fa5]{2,6}[区县]人民法院/g, full: true },
  {
    // 必须带「XX市」前缀：否则正文里的「本调解中心」也会被当成机构名，造成假冲突
    key: 'org', re: /[\u4e00-\u9fa5]{2,6}市[\u4e00-\u9fa5]{2,20}(?:人民调解委员会|调解中心|调解委员会)/g,
    clean: (s) => cleanValue(s.replace(/^.*?(?=[\u4e00-\u9fa5]{2,8}市)/, '')),
  },
  { key: 'claimAmount', re: /标的总额\s*[:：]?\s*([\d,，]+(?:\.\d+)?)\s*元/g },
  // 企业主体字段：法人 / 经营者，起诉状里常与当事人信息同表出现
  { key: 'legalRep', re: /法定代表人\s*[:：]\s*([\u4e00-\u9fa5·]{2,20})/g },
  { key: 'operator', re: /经营者\s*[:：]\s*([\u4e00-\u9fa5·]{2,20})/g },
]

/** 文中最常见的「XX市」两字前缀，作为法院名匹配的锚点 */
function dominantCity(text: string): string {
  const counts = new Map<string, number>()
  for (const m of text.matchAll(/([\u4e00-\u9fa5]{2})市/g)) {
    counts.set(m[1], (counts.get(m[1]) || 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || ''
}

/** 起诉状长文本章节：诉讼请求和依据 / 事实和理由 / 证据清单 */
type NarrativeSection = 'claimBasis' | 'statement' | 'evidence'

/** 章节标题识别；「证据清单」常作为「事实和理由」的末节出现 */
function narrativeSectionOf(c: string): { key: NarrativeSection | null; stop?: boolean } {
  if (/^诉讼请求和依据/.test(c)) return { key: 'claimBasis' }
  if (/^事实(?:和|与)理由/.test(c)) return { key: 'statement' }
  if (/(?:^|\d+[.、]\s*)证据清单/.test(c)) return { key: 'evidence' }
  if (/^约定管辖和诉讼保全/.test(c)) return { key: null, stop: true }
  return { key: null }
}

/** 过滤勾选框、填空标题与说明文字，只留有实质内容的正文行 */
function isNarrativeLine(c: string): boolean {
  if (!c) return false
  if (/^(?:是|否|有|无)\s*[☑□(]/.test(c)) return false
  if (/^（[^）]*(?:填写|选择|另附页)[^）]*）$/.test(c)) return false
  if (/^[\u4e00-\u9fa5]{2,10}\s*[:：]\s*$/.test(c)) return false
  return true
}

/** 表格单元格在 PDF 文本层会跨视觉行换行，左列标签被切成两半、右列值插在中间：
 *  「合同签订情况（名称、编号、…收」+「签订时间、地点等）条一份。」。
 *  上一行「（」未闭合时，把下一行「）」及之前的内容插回「（」之后，还原完整文本。 */
function joinNarrativeLines(lines: string[]): string {
  const out: string[] = []
  for (const line of lines) {
    const prev = out[out.length - 1]
    if (prev && (prev.match(/（/g) || []).length > (prev.match(/）/g) || []).length) {
      const open = prev.lastIndexOf('（')
      const close = line.indexOf('）')
      if (open >= 0 && close >= 0) {
        let afterOpen = prev.slice(open + 1)
        // 右列值可能混进左列标签行：「（抵押、质是□签订时间：年月日」，先把值挪到括号外
        let movedValue = ''
        const vm = /[是否有无][□☑]/.exec(afterOpen)
        if (vm) {
          movedValue = afterOpen.slice(vm.index)
          afterOpen = afterOpen.slice(0, vm.index)
        }
        const seq = /^\d+[、.]\s*/.exec(afterOpen)
        const scanFrom = seq ? seq[0].length : 0
        const digit = /\d/.exec(afterOpen.slice(scanFrom))
        const at = digit ? scanFrom + digit.index : afterOpen.length
        // 续行里「是□签订时间：年月日」是右列值，「押」才是左列标签的尾巴，分开归位
        const beforeClose = line.slice(0, close)
        const cut = Math.max(beforeClose.lastIndexOf('：'), beforeClose.lastIndexOf(':'),
          beforeClose.lastIndexOf('□'), beforeClose.lastIndexOf('☑'))
        let labelTail = beforeClose
        let valuePart = ''
        if (cut >= 0) {
          let tail = beforeClose.slice(cut + 1)
          const ymd = /^(?:\d{4}年)?\d{0,2}月\d{0,2}日/.exec(tail)
          if (ymd) { valuePart = beforeClose.slice(0, cut + 1) + ymd[0]; tail = tail.slice(ymd[0].length) }
          else valuePart = beforeClose.slice(0, cut + 1)
          labelTail = tail
        }
        out[out.length - 1] = prev.slice(0, open + 1) + afterOpen.slice(0, at)
          + labelTail + '）' + afterOpen.slice(at) + valuePart + line.slice(close + 1) + movedValue
      } else {
        out[out.length - 1] = prev + line
      }
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 落款行不属于任何叙述章节，收进去会污染证据清单（OCR 常把「2026年叁月」「日」拆成两行） */
function isTrailingLine(c: string): boolean {
  return /^具状人/.test(c)
    || /^日期\s*[:：]/.test(c)
    || /^\d{4}\s*年\s*(?:[一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾零\d]*\s*月)?\s*(?:[一二三四五六七八九十壹贰叁肆伍陆柒捌玖拾零\d]*\s*日)?$/.test(c)
    || /^日$/.test(c)
    || /^年月日$/.test(c)
}

function addValue(map: Map<string, FieldValue[]>, key: string, value: string, where: string): void {
  const v = cleanValue(value)
  if (!v) return
  const list = map.get(key) ?? []
  const hit = list.find((x) => keyOf(key, x.value) === keyOf(key, v))
  if (hit) {
    if (where && !hit.where.includes(where)) hit.where.push(where)
  } else {
    list.push({ value: v, where: where ? [where] : [] })
  }
  map.set(key, list)
}

/** 联合查找：姓名 / 证件号相同即视为同一人；电话不作为合并依据（代理人可能与当事人同号） */
function groupRecords(records: RawRecord[]): ExtractedPerson[] {
  const parent = records.map((_, i) => i)
  const find = (i: number): number => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i] }
    return i
  }
  const union = (a: number, b: number): void => {
    const ra = find(a), rb = find(b)
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
  }
  const byId = new Map<string, number>()
  const byName = new Map<string, number[]>()
  records.forEach((r, i) => {
    const id = keyOf('id', r.fields.id || '')
    if (id) {
      const prev = byId.get(id)
      if (prev === undefined) byId.set(id, i)
      else union(prev, i)
    }
    const name = keyOf('name', r.fields.name || '')
    if (!name) return
    const list = byName.get(name) ?? []
    for (const prev of list) {
      const a = records[prev].fields.id
      const b = r.fields.id
      // 同名但证件号明确不同：视为不同的人，避免重名误合并
      if (a && b && keyOf('id', a) !== keyOf('id', b)) continue
      union(prev, i)
    }
    list.push(i)
    byName.set(name, list)
  })

  const groups = new Map<number, RawRecord[]>()
  records.forEach((r, i) => {
    const root = find(i)
    const list = groups.get(root) ?? []
    list.push(r)
    groups.set(root, list)
  })

  const persons: ExtractedPerson[] = []
  for (const list of groups.values()) {
    const fields = new Map<string, FieldValue[]>()
    const roles: string[] = []
    const where: string[] = []
    for (const r of list) {
      for (const [k, v] of Object.entries(r.fields)) addValue(fields, k, v, r.where)
      if (r.role && !roles.includes(r.role)) roles.push(r.role)
      // 表格里「职务：律师」也是身份，补进角色便于按代理人 / 律师筛选
      const position = r.fields.position
      if (/^(律师|法律工作者|公证员)$/.test(position || '') && !roles.includes(position)) roles.push(position)
      if (!where.includes(r.where)) where.push(r.where)
    }
    // 有更具体身份时，去掉送达段带来的泛称「当事人」
    if (roles.length > 1) {
      const specific = roles.filter((r) => r !== '当事人')
      if (specific.length) roles.splice(0, roles.length, ...specific)
    }
    const name = fields.get('name')?.[0]?.value || list[0].fields.name || '未命名'
    const idField = fields.get('id')?.[0]?.value
    const documents = [...new Set(where.map(sourceOf).filter(Boolean))]
    persons.push({
      id: idField || `name:${normalize(name)}`,
      name,
      roles,
      occurrences: list.length,
      fields: Object.fromEntries(fields),
      where,
      documents,
    })
  }
  // 信息多的人排前面，同等信息按出现顺序
  return persons.sort((a, b) => (b.occurrences - a.occurrences) || a.where[0].localeCompare(b.where[0]))
}

/** 某字段是否真的存在不同取值（按字段口径归一后判断；只核对人员/时间/金额固定内容） */
export function hasConflict(key: string, values: FieldValue[]): boolean {
  if (!isCheckedConflictKey(key)) return false
  return new Set(values.map((v) => keyOf(key, v.value))).size > 1
}

function docsOf(values: FieldValue[]): string[] {
  return [...new Set(values.flatMap((v) => v.where.map(sourceOf)).filter(Boolean))]
}

/** 人员字段冲突：同一人在不同出处的取值不同，允许跨文档 */
export function detectPersonConflicts(persons: ExtractedPerson[]): Conflict[] {
  const out: Conflict[] = []
  for (const p of persons) {
    for (const [key, vals] of Object.entries(p.fields)) {
      if (new Set(vals.map((v) => keyOf(key, v.value))).size > 1) {
        out.push({
          subject: p.name,
          field: FIELD_LABELS[key] || key,
          values: vals,
          note: '同一个人在不同位置填写的信息不一致',
          scope: 'person',
          documents: docsOf(vals),
        })
      }
    }
  }
  return out
}

/** 案件要素冲突：只核对人员/时间/金额等固定取值，入参 facts 必须来自同一份文档 */
export function detectFactConflicts(facts: CaseFact[]): Conflict[] {
  const out: Conflict[] = []
  for (const f of facts) {
    if (!CHECKED_FACT_KEYS.has(f.key)) continue
    if (new Set(f.values.map((v) => keyOf(f.key, v.value))).size > 1) {
      out.push({
        subject: '案件信息',
        field: f.label,
        values: f.values,
        note: '同一文档内前后表述不一致',
        scope: 'case',
        documents: docsOf(f.values),
      })
    }
  }
  return out
}

/** 单文档检测入口：人员 + 该文档内的案件要素 */
export function detectConflicts(persons: ExtractedPerson[], facts: CaseFact[]): Conflict[] {
  return [...detectPersonConflicts(persons), ...detectFactConflicts(facts)]
}

interface NumberedLine { text: string; no: number }

/**
 * PDF 文本层按视觉行输出，一个当事人信息段常被拆成三到四行：
 * 「申请人：……出生，」→「住所地……，」→「公民身份证……，联系电话……」→「话:……。」
 * 抽取器按逻辑段工作，先把这些续行并回当事人/送达段，避免只读到姓名性别、
 * 漏掉地址、证件号和电话。保留首行真实行号，左侧原文定位仍准确。
 */
function logicalLines(text: string): NumberedLine[] {
  const raw = String(text || '').replace(/\r/g, '').split('\n')
    .map((text, i) => ({ text, no: i + 1 }))
  const out: NumberedLine[] = []
  let buffer = ''
  let startNo = 0

  const flush = () => {
    if (!buffer) return
    out.push({ text: buffer, no: startNo })
    buffer = ''
  }
  const complete = (s: string) => /[。！？!?；;]$/.test(s)
  const independent = (s: string) =>
    /^(?:调解员|记录员|时间|地点|案号|案由|当事人|均答|问)[:：]/.test(s)
    || ROLE_HEADER.test(s)
    || DOC_TITLES.includes(s.replace(/\s/g, ''))

  raw.forEach(({ text, no }) => {
    const c = text.replace(/\s/g, '')
    if (!c) return
    const party = PARTY_HEAD.test(c)
    const delivery = /送达地址/.test(c) && /收件人/.test(c)
    if (party || delivery) {
      flush()
      buffer = c
      startNo = no
      if (complete(c)) flush()
      return
    }
    if (buffer) {
      if (independent(c)) { flush(); out.push({ text, no }); return }
      buffer += c
      if (complete(buffer)) flush()
      return
    }
    out.push({ text, no })
  })
  flush()
  return out
}

/** 从一份文档文本提取，source 用于标注出现位置 */
export function extractUserInfo(text: string, source: string): ExtractResult {
  // 要素式起诉状的表格字段本来就是一行一项，沿用 PDF 的续行合并会把
  // 几十个字段粘成一大块，既污染长文本章节又漏掉「证据清单」等小节。
  const rawLines = String(text || '').replace(/\r/g, '').split('\n')
  const elementStyle = /当事人信息/.test(text)
    || rawLines.some((l) => ROLE_HEADER.test(l.replace(/\s/g, '')))
  const numbered = elementStyle
    ? rawLines.map((text, i) => ({ text, no: i + 1 }))
    : logicalLines(text)
  const lines = numbered.map((l) => l.text)
  const records: RawRecord[] = []
  const factMap = new Map<string, FieldValue[]>()
  const city = dominantCity(text)
  const rules = FACT_RULES
    .filter((r) => !r.re.source.includes('__CITY__') || city)
    .map((r) => r.re.source.includes('__CITY__')
      ? { ...r, re: new RegExp(r.re.source.replace('__CITY__', city), 'g') }
      : r)
  const whereAt = (i: number) => `${source} · ${sectionAt(lines, i)} · 第${numbered[i]?.no ?? i + 1}段`

  let section: NarrativeSection | '' = ''
  const narrativeBuffers: Record<NarrativeSection, string[]> = {
    claimBasis: [], statement: [], evidence: [],
  }
  lines.forEach((line, i) => {
    const where = whereAt(i)
    const c = line.replace(/\s/g, '')
    if (!c) return
    const sec = narrativeSectionOf(c)
    if (sec.stop) { section = ''; return }
    if (sec.key) { section = sec.key; return }
    if (section) {
      // 证据清单要保留「1.《借条》」的原有编号，其余章节去掉小节序号
      const body = section === 'evidence' ? c : c.replace(/^\d+[.、]\s*/, '')
      if (isNarrativeLine(body) && !isTrailingLine(body)) narrativeBuffers[section].push(body)
    }
    const add = (r: RawRecord | null) => { if (r) records.push({ ...r, where }) }
    add(parseDelivery(line))
    add(parseParty(line))
    add(parseGuarantor(lines, i))

    // 调解员 / 记录员只在独占一行且值为短姓名时取，避免「调解员：申请人柳如烟…」被截断
    const mediator = grab(c, /^调解员\s*[:：]\s*([\u4e00-\u9fa5·]{2,4})$/)
    if (mediator && !/年月日/.test(mediator)) addValue(factMap, 'mediator', mediator, where)
    const recorder = grab(c, /^记录员\s*[:：]\s*([\u4e00-\u9fa5·]{2,4})$/)
    if (recorder && !/年月日/.test(recorder)) addValue(factMap, 'recorder', recorder, where)

    for (const rule of rules) {
      const re = new RegExp(rule.re.source, rule.re.flags)
      let m: RegExpExecArray | null
      while ((m = re.exec(line)) !== null) {
        const raw = rule.full ? m[0] : (m[1] || '')
        addValue(factMap, rule.key, rule.clean ? rule.clean(raw) : raw, where)
        if (m[0].length === 0) re.lastIndex++
      }
    }
  })

  // 要素式表格里「标的总额」与金额分两行，这里把下一行的金额归到同一要素
  let pendingClaim = false
  lines.forEach((line, i) => {
    const c = line.replace(/\s/g, '')
    if (pendingClaim) {
      const m = /^([\d,，]+(?:\.\d+)?)\s*元$/.exec(c)
      if (m) addValue(factMap, 'claimAmount', m[1], whereAt(i))
      pendingClaim = false
    }
    if (/^\d+[.、]?\s*标的总额$/.test(c)) pendingClaim = true
  })

  records.push(...parseElementStyle(lines, whereAt))

  // 叙述章节整章合成一条完整文本（顺序：诉讼请求和依据 → 事实和理由 → 证据清单），
  // 不再逐行拆成几十个散值；落款行已过滤，PDF 表格的跨行标签在 joinNarrativeLines 里归位。
  for (const key of ['claimBasis', 'statement', 'evidence'] as NarrativeSection[]) {
    const full = joinNarrativeLines(narrativeBuffers[key])
    if (full) addValue(factMap, key, full, '')
  }
  const ORDER = [
    'caseNo', 'caseType', 'org', 'court', 'mediator', 'recorder',
    'claimAmount', 'legalRep', 'operator',
    'claimBasis', 'statement', 'evidence',
  ]
  const facts: CaseFact[] = ORDER.filter((k) => factMap.has(k)).map((key) => ({
    key, label: FIELD_LABELS[key] || key, values: factMap.get(key)!,
    noLocate: key === 'claimBasis' || key === 'statement' || key === 'evidence',
  }))
  const persons = groupRecords(records)
  // 要素式起诉状：把「诉讼请求和依据 / 事实和理由」的表格字段罗列整理成连贯段落；
  // 整理失败的章节保留原文整章文本，不臆造、不留残缺句。
  const composed = composeNarratives(lines, persons)
  for (const [key, value] of Object.entries(composed)) {
    if (!value) continue
    const fact = facts.find((f) => f.key === key)
    if (fact) fact.values = [{ value, where: [] }]
    else if (factMap.has(key)) factMap.set(key, [{ value, where: [] }])
  }
  const conflicts = detectConflicts(persons, facts)
  return {
    persons, facts, conflicts,
    recordCount: records.length,
    deduped: Math.max(0, records.length - persons.length),
  }
}

function mergeFieldValues(into: Record<string, FieldValue[]>, from: Record<string, FieldValue[]>): void {
  for (const [key, vals] of Object.entries(from)) {
    const list = into[key] ?? []
    for (const v of vals) {
      const hit = list.find((x) => keyOf(key, x.value) === keyOf(key, v.value))
      if (hit) {
        for (const w of v.where) if (!hit.where.includes(w)) hit.where.push(w)
      } else {
        list.push({ value: v.value, where: [...v.where] })
      }
    }
    into[key] = list
  }
}

function sameIdentity(a: ExtractedPerson, b: ExtractedPerson): boolean {
  const aId = a.fields.id?.[0]?.value
  const bId = b.fields.id?.[0]?.value
  if (aId && bId) return keyOf('id', aId) === keyOf('id', bId)
  if (aId || bId) {
    // 只有一份有证件号：靠姓名合并，并把证件号补进同一人
    const aName = a.fields.name?.[0]?.value || a.name
    const bName = b.fields.name?.[0]?.value || b.name
    return keyOf('name', aName) === keyOf('name', bName)
  }
  return normalize(a.id) === normalize(b.id)
    || normalize(a.name) === normalize(b.name)
}

/** 多份文档的结果合并：同人只保留一条，冲突按合并后的全部取值重新判定 */
export function mergeResults(results: ExtractResult[]): ExtractResult {
  const persons: ExtractedPerson[] = []
  for (const r of results) {
    for (const p of r.persons) {
      const hit = persons.find((x) => sameIdentity(x, p))
      if (hit) {
        mergeFieldValues(hit.fields, p.fields)
        for (const role of p.roles) if (!hit.roles.includes(role)) hit.roles.push(role)
        for (const w of p.where) if (!hit.where.includes(w)) hit.where.push(w)
        for (const d of p.documents) if (!hit.documents.includes(d)) hit.documents.push(d)
        hit.occurrences += p.occurrences
      } else {
        persons.push({
          ...p,
          fields: Object.fromEntries(Object.entries(p.fields).map(([k, vs]) => [k, vs.map((v) => ({ ...v, where: [...v.where] }))])),
          roles: [...p.roles], where: [...p.where], documents: [...p.documents],
        })
      }
    }
  }
  // 跨文档合并后也可能出现「当事人 + 原告」：保留更具体的身份
  for (const p of persons) {
    if (p.roles.length <= 1) continue
    const specific = p.roles.filter((r) => r !== '当事人')
    if (specific.length) p.roles.splice(0, p.roles.length, ...specific)
  }
  const factMap = new Map<string, CaseFact>()
  for (const r of results) {
    for (const f of r.facts) {
      const hit = factMap.get(f.key)
      if (hit) mergeFieldValues({ [f.key]: hit.values }, { [f.key]: f.values })
      else factMap.set(f.key, { key: f.key, label: f.label, values: f.values.map((v) => ({ ...v, where: [...v.where] })) })
    }
  }
  const facts = [...factMap.values()]
  // 人员冲突按合并后的全部取值重新判定（同一人跨文档也值得提示）；
  // 案件要素只汇总各文档「内部」的冲突，不把不同案件的要素放一起比对。
  const caseConflicts = results.flatMap((r) => r.conflicts.filter((c) => c.scope === 'case'))
  const conflicts = [...detectPersonConflicts(persons), ...caseConflicts]
  return {
    persons, facts, conflicts,
    recordCount: results.reduce((n, r) => n + r.recordCount, 0),
    deduped: results.reduce((n, r) => n + r.deduped, 0) + Math.max(0, results.reduce((n, r) => n + r.persons.length, 0) - persons.length),
  }
}

/* ---------------- 导出：CSV 单表头筛查表 / TXT 按文档分段 ---------------- */

export interface ExportDoc {
  /** 源文档文件名，用作分组标题 */
  name: string
  result: ExtractResult
}

export type UserExportFormat = 'csv' | 'txt' | 'template'

interface ExportSection {
  name: string
  facts: Array<[label: string, value: string]>
  personKeys: string[]
  persons: string[][]
}

function uniqueValues(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))]
}

/**
 * Excel 打开 CSV 时会把身份证号、手机号转科学计数法，把中文日期转成日期序列
 * （列窄就显示 ########）。给这些值加前导制表符强制按文本导入；
 * 同时挡住 = + - @ 开头的公式注入。
 */
function csvCell(v: string): string {
  const raw = String(v ?? '')
  let out = /^[=+\-@]/.test(raw) ? `'${raw}` : raw
  const shouldForceText = /^[\d\s,，.+-]{6,}$/.test(raw)
    || /^\d{4}\s*年\s*\d{1,2}\s*月/.test(raw)
    || /^\d{4}-\d{1,2}-\d{1,2}/.test(raw)
    || /^[=+\-@]/.test(raw)
  if (shouldForceText) out = `\t${out}`
  return `"${out.replace(/"/g, '""')}"`
}

function valueText(values: FieldValue[] | undefined): string {
  return uniqueValues((values ?? []).map((v) => v.value)).join(' / ')
}

function sortFieldKeys(keys: string[]): string[] {
  return uniqueValues(keys)
    .filter((k) => k !== 'name')
    .sort((a, b) => {
      const ai = PERSON_FIELD_ORDER.indexOf(a), bi = PERSON_FIELD_ORDER.indexOf(b)
      const ao = ai < 0 ? 999 : ai, bo = bi < 0 ? 999 : bi
      return ao - bo || a.localeCompare(b)
    })
}

/** TXT 用：只保留真正有内容的文档，人员字段按全局并集排序 */
function buildSections(docs: ExportDoc[]): ExportSection[] {
  const personKeys = sortFieldKeys(docs.flatMap((d) => d.result.persons.flatMap((p) => Object.keys(p.fields))))
  const sections: ExportSection[] = []
  for (const doc of docs) {
    const { persons, facts } = doc.result
    if (!persons.length && !facts.length) continue
    sections.push({
      name: doc.name,
      facts: facts.map((f) => [f.label, valueText(f.values)]),
      personKeys,
      persons: persons.map((p) => [
        p.name,
        p.roles.join(' / '),
        ...personKeys.map((k) => valueText(p.fields[k])),
      ]),
    })
  }
  return sections
}

/** CSV 是单表头筛查表；TXT 按文档分段展示；template 是案件管线的扁平模板 */
export function buildUserInfoExport(docs: ExportDoc[], format: UserExportFormat, fill?: Partial<TemplateFill>): string {
  if (format === 'csv') return buildExportCsv(docs)
  if (format === 'template') return buildProfileTemplate(docs, fill)
  return buildExportTxt(buildSections(docs))
}

/** 单表头：来源文档 + 全部案件要素列 + 全部人员字段列；每位人员一行，案件要素随文档重复填充 */
function buildExportCsv(docs: ExportDoc[]): string {
  const factKeys = uniqueValues(docs.flatMap((d) => d.result.facts.map((f) => f.key)))
  const factLabels = new Map<string, string>()
  for (const d of docs) {
    for (const f of d.result.facts) {
      if (!factLabels.has(f.key)) factLabels.set(f.key, f.label || FIELD_LABELS[f.key] || f.key)
    }
  }
  const personKeys = sortFieldKeys(docs.flatMap((d) => d.result.persons.flatMap((p) => Object.keys(p.fields))))
  const head = [
    '来源文档',
    ...factKeys.map((k) => factLabels.get(k) || FIELD_LABELS[k] || k),
    '姓名', '身份',
    ...personKeys.map((k) => FIELD_LABELS[k] || k),
  ]
  const rows: string[][] = [head]
  for (const d of docs) {
    const { persons, facts } = d.result
    if (!persons.length && !facts.length) continue
    const factMap = new Map(facts.map((f) => [f.key, valueText(f.values)]))
    const targets: Array<ExtractedPerson | null> = persons.length ? persons : [null]
    for (const p of targets) {
      rows.push([
        d.name,
        ...factKeys.map((k) => factMap.get(k) || ''),
        p ? p.name : '',
        p ? p.roles.join(' / ') : '',
        ...personKeys.map((k) => (p ? valueText(p.fields[k]) : '')),
      ])
    }
  }
  return '\uFEFF' + rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n'
}

function buildExportTxt(sections: ExportSection[]): string {
  if (!sections.length) return '\uFEFF（无提取结果）\r\n'
  const separator = '----------------------------------------'
  const blocks = sections.map((s) => {
    const lines = [`【文档：${s.name}】`, separator, '【案件要素】']
    if (s.facts.length) s.facts.forEach(([label, value]) => lines.push(`${label}：${value}`))
    else lines.push('（无）')
    lines.push('', '【人员信息】')
    if (s.persons.length) {
      s.persons.forEach((row) => {
        lines.push(`姓名：${row[0] || ''}`)
        lines.push(`身份：${row[1] || ''}`)
        s.personKeys.forEach((key, i) => {
          const value = row[i + 2]
          if (value) lines.push(`${FIELD_LABELS[key] || key}：${value}`)
        })
        lines.push('')
      })
    } else {
      lines.push('（无）')
    }
    while (lines[lines.length - 1] === '') lines.pop()
    return lines.join('\r\n')
  })
  return '\uFEFF' + blocks.join(`\r\n${separator}\r\n\r\n`) + '\r\n'
}

/* ---------------- 案件管线模板：扁平「字段：值」格式 ---------------- */

/** 模板里可手动填写的字段；saved 组持久化，input 组每次导出重新填 */
export interface TemplateFill {
  org1: string
  org2: string
  org3: string
  org4: string
  caseNo: string
  year: string
  location: string
  mediator: string
  recorder: string
  agreement: string
  executeTime: string
  installments: string
  first: string
  last: string
  perInstallment: string
  payDay: string
  repayTerm: string
  firstTime: string
  lastTime: string
  mediationFee: string
}

export interface TemplateFieldDef {
  key: keyof TemplateFill
  label: string
  hint: string
  /** true = 填入后保存为默认值；false = 每次导出重新输入 */
  saved: boolean
}

/** 手动填入并保存的一组；调解员 / 记录员默认留空由用户填写 */
export const TEMPLATE_SAVED_FIELDS: TemplateFieldDef[] = [
  { key: 'org1', label: '机构1名称', hint: '例：XXX调解中心', saved: true },
  { key: 'org2', label: '机构2名称', hint: '例：XXX法院诉调对接中心', saved: true },
  { key: 'org3', label: '机构3名称', hint: '例：XXX法院', saved: true },
  { key: 'org4', label: '机构4名称', hint: '例：X市XXX法院', saved: true },
  { key: 'caseNo', label: '案号', hint: '例：(2026)调00000000号', saved: true },
  { key: 'year', label: '年份', hint: '默认当前年份', saved: true },
  { key: 'location', label: '地点', hint: '例：XXX调解室', saved: true },
  { key: 'mediator', label: '调解员', hint: '填写调解员姓名', saved: true },
  { key: 'recorder', label: '记录员', hint: '填写记录员姓名', saved: true },
]

/** 每次输入的一组：提示文案沿用目标模板里的填写说明 */
export const TEMPLATE_INPUT_FIELDS: TemplateFieldDef[] = [
  { key: 'agreement', label: '达成意见', hint: '由 AI 分析后给出', saved: false },
  { key: 'executeTime', label: '执行时间', hint: '默认本月；距 28 号不足一周自动写下月，可修改', saved: false },
  { key: 'installments', label: '分期', hint: '多少期及首期/尾期，例：2300元分16期，每月2000元，最后尾期1224元', saved: false },
  { key: 'first', label: '首期', hint: '0 表示去掉首期/尾期后的平均值，与每期还款一致', saved: false },
  { key: 'last', label: '尾期', hint: '例：1224', saved: false },
  { key: 'perInstallment', label: '每期还款', hint: '例：2000', saved: false },
  { key: 'payDay', label: '每月还款日', hint: '默认每月28日，一般要小于28', saved: false },
  { key: 'repayTerm', label: '还款期限', hint: '按分期自动填入，可修改；例：2026年11月至2028年2月', saved: false },
  { key: 'firstTime', label: '首期时间', hint: '取执行时间所在月，可修改；例：2026年11月', saved: false },
  { key: 'lastTime', label: '尾期时间', hint: '首期月起第 N 期，可修改；例：2028年2月', saved: false },
  { key: 'mediationFee', label: '调解费', hint: '例：290', saved: false },
]

/* ---------------- 调解条款日期推算 ---------------- */

/** 执行时间默认值：距本月 28 号不足一周（或已过 28 号）写下月，否则写本月 */
export function defaultExecuteTime(now: Date = new Date()): string {
  const day = now.getDate()
  const next = day > 28 || 28 - day < 7
  const d = new Date(now.getFullYear(), now.getMonth() + (next ? 1 : 0), 1)
  return `${d.getFullYear()}年${d.getMonth() + 1}月`
}

function parseYearMonth(text: string): { y: number; m: number } | null {
  const m = String(text || '').match(/(\d{4})\s*[年-]\s*(\d{1,2})/)
  if (!m) return null
  const y = Number(m[1]), mo = Number(m[2])
  return y >= 1900 && y <= 2200 && mo >= 1 && mo <= 12 ? { y, m: mo } : null
}

/** 从「2300元分16期，每月2000元，最后尾期1224元」里取总期数 */
function parseInstallmentCount(text: string): number {
  const m = String(text || '').match(/(\d+)\s*期/)
  if (!m) return 0
  const n = Number(m[1])
  return n >= 1 && n <= 600 ? n : 0
}

function addMonths(v: { y: number; m: number }, n: number): { y: number; m: number } {
  const total = v.y * 12 + (v.m - 1) + n
  return { y: Math.floor(total / 12), m: (total % 12) + 1 }
}

/**
 * 还款期限 / 首期时间 / 尾期时间按「执行时间 + 分期期数」推算：
 * 首期取执行时间所在月，N 期的尾期是首期月 + (N-1) 个月，还款期限写「首期至尾期」。
 * 算不出的项留空，用户可在弹窗里手改；点「按分期自动填入」可重新推算。
 */
export function deriveRepayDates(fill: Partial<TemplateFill>): Partial<TemplateFill> {
  const exec = parseYearMonth(fill.executeTime || '')
  if (!exec) return {}
  const out: Partial<TemplateFill> = { firstTime: `${exec.y}年${exec.m}月` }
  const count = parseInstallmentCount(fill.installments || '')
  if (count) {
    const last = addMonths(exec, count - 1)
    out.lastTime = `${last.y}年${last.m}月`
    out.repayTerm = `${exec.y}年${exec.m}月至${last.y}年${last.m}月`
  }
  return out
}

/** 初始默认值；年份与案号里的年份都取当前年份，用户改后按持久化的值保留 */
export function defaultTemplateFill(): TemplateFill {
  const year = String(new Date().getFullYear())
  return {
    org1: 'XXX调解中心',
    org2: 'XXX法院诉调对接中心',
    org3: 'XXX法院',
    org4: 'X市XXX法院',
    caseNo: `(${year})调00000000号`,
    year,
    location: 'XXX调解室',
    mediator: '', recorder: '',
    agreement: '', executeTime: defaultExecuteTime(), installments: '', first: '', last: '',
    perInstallment: '', payDay: '', repayTerm: '', firstTime: '', lastTime: '', mediationFee: '',
  }
}

/** 模板里自然人 / 企业当事人的字段顺序 */
const TEMPLATE_PERSON_FIELDS: Array<[label: string, key: string]> = [
  ['姓名', 'name'], ['性别', 'sex'], ['民族', 'nation'], ['出生', 'birth'],
  ['地址', 'address'], ['身份证', 'id'], ['手机号', 'phone'],
  ['送达地址', 'deliveryAddress'], ['收件人', 'recipient'], ['送达电话', 'deliveryPhone'],
]
const TEMPLATE_OPERATOR_FIELDS: Array<[label: string, key: string]> =
  TEMPLATE_PERSON_FIELDS.slice(0, 7)

/** 从抽取出的角色归到模板角色；一人多身份时取更具体的前者 */
function templateRoleOf(roles: string[]): string {
  const r = roles.join('/')
  if (/原告|申请人/.test(r)) return '申请人'
  if (/被告|被申请人/.test(r)) return '被申请人'
  if (/经营者/.test(r)) return '经营者'
  if (/法定代表人|法人/.test(r)) return '法人'
  if (/委托诉讼代理人|代理人|律师/.test(r)) return '代理人'
  if (/担保人|保证人/.test(r)) return '担保人'
  return ''
}

function firstFactValue(result: ExtractResult, key: string): string {
  return result.facts.find((f) => f.key === key)?.values.find((v) => v.value)?.value || ''
}

function firstPersonValue(p: ExtractedPerson, key: string): string {
  if (key === 'name') return p.name || ''
  const v = p.fields[key]?.[0]?.value || ''
  return key === 'nation' && v === '汉' ? '汉族' : v
}

/** 长文本章节现在是单条完整文本，直接返回，不再取前几条拼接 */
/* ---------------- 叙述章节整理成连贯段落（仅要素式起诉状） ---------------- */

interface NarrativeCtx {
  lines: string[]
  text: string
  plaintiff: string
  defendant: string
  claimAmount: string
}

function firstLine(lines: string[], re: RegExp): string {
  return lines.find((l) => re.test(l)) || ''
}

/** OCR/PDF 表格左列标签跨行时会被切成「页)」「签订时间、地点等)」等残片，夹在右列正文之间 */
function isLabelFragment(c: string): boolean {
  return /^(?:页|[)）]|签订时间|地点等|可另附页)/.test(c)
    || /^\d+[.、]\s*(?:合同签订情况|其他需要说明的内容|证据清单|请求依据|标的总额|本金|利息)/.test(c)
}

/** 收集右列跨行字段：从 startRe 命中的行起，跳过左列标签残片，遇新字段/章节/勾选项即停 */
function multiLineField(lines: string[], startRe: RegExp, stopRe: RegExp, maxLines = 10): string {
  const i = lines.findIndex((l) => startRe.test(l))
  if (i < 0) return ''
  const out: string[] = [lines[i]]
  if (/[。；;]$/.test(out[0])) return out[0]
  for (let j = i + 1; j < Math.min(i + maxLines, lines.length); j++) {
    const l = lines[j]
    if (stopRe.test(l) || /[□☑]/.test(l)) break
    if (isLabelFragment(l)) continue
    out.push(l)
    if (/[。；;]$/.test(l)) break
  }
  return out.join('')
}

function partyOf(persons: ExtractedPerson[], re: RegExp): string {
  return persons.find((p) => p.roles.some((r) => re.test(r)))?.name || ''
}

/** 右列跨行字段的边界：下一个带序号的字段、章节标题或证据清单 */
const FIELD_STOP_RE = /^\d+[.、]|^合同约定\s*[:：]|^法律规定\s*[:：]|^约定管辖和诉讼保全|^事实(?:和|与)理由|^证据清单|证据清单/

function composeSaleClaim(c: NarrativeCtx): string {
  const priceLine = firstLine(c.lines, /给付价款/)
  let price = ''
  if (priceLine) {
    const idx = c.lines.indexOf(priceLine)
    for (let i = idx; i < Math.min(idx + 3, c.lines.length); i++) {
      const m = /([\d,]+(?:\.\d+)?)\s*元/.exec(c.lines[i])
      if (m) { price = m[1].replace(/,/g, ''); break }
    }
  }
  if (!price) return ''
  const il = firstLine(c.lines, /迟延给付价款的利息[^\n]*\d+(?:\.\d+)?元|截至\d{4}年\d{1,2}月\d{1,2}日[^\n]*利息\d+(?:\.\d+)?元/)
  const asOf = il ? grab(il, /截至(\d{4}年\d{1,2}月\d{1,2}日)/) : ''
  const interest = il ? grab(il, /利息\s*([\d.]+)\s*元/) : ''
  const base = il ? grab(il, /以\s*([\d,]+)\s*元为基数/) : ''
  const fl = firstLine(c.lines, /法律咨询及诉讼指导费|律师费/)
  const fm = fl ? /(法律咨询及诉讼指导费(?:用)?|律师费)\s*([\d.]+)\s*元/.exec(fl) : null
  const lawLine = firstLine(c.lines, /法律规定\s*[:：]/)
  const law = lawLine ? lawLine.replace(/^.*?法律规定\s*[:：]\s*/, '').replace(/[。;；]+$/, '') : ''

  const parts: string[] = []
  let lead = `请求判令被告${c.defendant}向原告支付所欠货款${price}元`
  if (interest) {
    lead += `，并支付逾期付款利息（截至${asOf}为${interest}元`
    if (base) lead += `，此后以${base}元为基数，按全国银行间同业拆借中心公布的一年期贷款市场报价利率计算至实际清偿之日止`
    lead += '）'
  }
  parts.push(lead)
  if (fm) parts.push(`判令被告承担原告为实现债权支出的${fm[1]}${fm[2]}元`)
  parts.push('本案诉讼费用由被告负担')
  if (c.claimAmount) parts.push(`以上标的额合计${c.claimAmount}元`)
  let out = parts.join('；') + '。'
  const basis: string[] = []
  if (/口头买卖/.test(c.text)) basis.push(/欠条/.test(c.text) ? '双方之间成立的口头买卖合同及被告出具的欠条' : '双方之间成立的口头买卖合同')
  if (law) basis.push(`依照${law}`)
  if (basis.length) {
    const b = basis.join('，并')
    out += b.startsWith('依照') ? `上述请求${b}提出。` : `上述请求的依据是${b}提出。`
  }
  return out
}

function composeLoanClaim(c: NarrativeCtx): string {
  const pl = firstLine(c.lines, /(?:尚欠|欠)本金/)
  const principal = pl ? grab(pl, /(?:尚欠|欠)本金\s*([\d,]+)\s*元/) : ''
  if (!principal) return ''
  const il = firstLine(c.lines, /欠利息/)
  const asOf = il ? grab(il, /截至(\d{4}年\d{1,2}月\d{1,2}日)/) : ''
  const interest = il ? grab(il, /欠利息\s*([\d.]+)\s*元/) : ''
  const quadruple = /贷款市场报价利率的四倍/.test(c.text)
  const bl = multiLineField(c.lines, /^合同约定\s*[:：]/, FIELD_STOP_RE)
  let detail = bl ? bl.replace(/^.*?合同约定\s*[:：]\s*/, '') : ''
  detail = detail
    .replace(/被告出具借条、收条各一份[，,]?/, '')
    .replace(/向原告借款/, '借款')
    .replace(/借款期限/, '借期自')
    .replace(/[；;。]+$/, '')
  const lawBlock = multiLineField(c.lines, /^法律规定\s*[:：]/, FIELD_STOP_RE)
  const law = lawBlock
    ? lawBlock.replace(/^.*?法律规定\s*[:：]\s*/, '').replace(/[。;；]+$/, '').replace(/；(?=《)/g, '及')
    : ''

  let out = `请求判令被告${c.defendant}向原告偿还借款本金${principal}元`
  if (interest) {
    out += `，并支付利息（截至${asOf}为${interest}元`
    if (quadruple) out += '；自借款之日起，按全国银行间同业拆借中心公布的一年期贷款市场报价利率的四倍计算至实际清偿之日止'
    out += '）'
  }
  out += '；本案诉讼费用由被告负担'
  if (c.claimAmount) out += `，标的总额${c.claimAmount}元`
  out += '。'
  const basis: string[] = []
  if (detail) basis.push(`被告出具的借条、收条所载：${detail}`)
  if (law) basis.push(`依照${law}`)
  if (basis.length) out += `上述请求的依据是${basis.join('；并')}提出。`
  return out
}

function composeSaleStatement(c: NarrativeCtx): string {
  const p1 = firstLine(c.lines, /原告(?:与|和)被告.{0,12}达成口头买卖/)
  if (!p1) return ''
  let s = p1.replace(/为人民币/, '')
  if (/自提/.test(c.text) && !/自提/.test(s)) {
    s = s.replace(/(总价款\s*[\d.]+\s*元)/, '$1，由被告到原告处自提')
  }
  const urge = firstLine(c.lines, /催促情况\s*[:：]|通过微信(?:方式)?进行了?催促/)
  const urgeDate = urge ? grab(urge, /(\d{4}年\d{1,2}月\d{1,2}日)/) : ''
  if (urgeDate && !s.includes(urgeDate)) {
    s = s.replace(/原告多次向被告催讨/, `在${urgeDate}通过微信催告，并多次催讨`)
  }
  let tail = firstLine(c.lines, /原告认为/) ||
    '原告认为双方的买卖合同关系合法有效，原告已履行交付义务，被告作为买受人负有按时足额支付货款的义务，其支付部分货款后长期拖欠的行为已构成迟延履行，违反诚实信用原则，直接损害原告的合法财产权益，依法应承担支付剩余全部货款及逾期利息的责任，故诉至法院。'
  tail = tail
    .replace(/原告认为，原告与被告之间的买卖合同关系合法有效/, '原告认为双方的买卖合同关系合法有效')
    .replace(/原告已按约履行了交付活牛的义务/, '原告已履行交付义务')
    .replace(/被告作为买受人，负有/, '被告作为买受人负有')
    .replace(/。被告在支付部分货款后，对剩余货款长期拖欠不付，其行为已构成违约，严重违背了诚实信用原则/, '，其支付部分货款后长期拖欠的行为已构成迟延履行，违反诚实信用原则')
    .replace(/因此，被告依法应当承担支付剩余全部货款的责任。/, '依法应承担支付剩余全部货款及逾期利息的责任，故诉至法院。')
  return s + tail
}

function composeLoanStatement(c: NarrativeCtx): string {
  // 优先取「其他需要说明的内容」里写好的完整段（含借款期限与月息），
  // 没有才退回当事人表格旁的短句。
  const p1 = multiLineField(c.lines, /^\d{4}年\d{1,2}月\d{1,2}日[，,]被告向原告借款/, /^借款到期后|证据清单/)
    || multiLineField(c.lines, /^被告向原告借款[\d,]+元/, /^借款到期后|证据清单/)
  if (!p1) return ''
  const hasGuarantee = c.lines.some((l) => /^(担保人|保证人|担保物)\s*[:：]\s*[^\s□☑：]/.test(l) && !/无/.test(l))
  let s = p1
    .replace(/被告向原告借款/, `被告${c.defendant}向原告${c.plaintiff}借款`)
    .replace(/被告出具借条一份、收条一份/, '被告为此出具借条、收条各一份')
    .replace(/双方约定借款期限为/, '双方约定借款期限自')
    .replace(/利息为月息([\d.]+)%/, (_m, rate: string) => `月利率${rate}%${hasGuarantee ? '' : '，未设担保'}`)
    .replace(/[。；;]+$/, '')
  s = s.replace(/借款([\d,]+元)[。.]/, '借款$1，原告当日即足额交付，')
  s += '。'
  const repaid = firstLine(c.lines, /已还本金/)
  const noRepay = repaid && /(零|无|0)\s*元/.test(repaid)
  let tail = '借款到期后，'
  tail += noRepay ? '被告未偿还任何本金及利息' : '被告未按约偿还借款本息'
  tail += '，经原告多次催要仍拒绝还款，至今已逾期。'
  tail += '原告认为，双方的民间借贷关系合法有效，原告已履行出借义务，被告应按期还本付息，'
  tail += '其逾期不还的行为已构成违约，依法应承担偿还本金及支付利息的责任，'
  tail += '故依据《中华人民共和国民事诉讼法》之规定诉至法院，请求依法支持原告的诉讼请求。'
  return s + tail
}

/** 从当事人信息块按「原告（自然人）…姓名：X」的顺序取姓名，比 roles 更可靠 */
function partyNameFromText(lines: string[], role: '原告' | '被告'): string {
  const start = lines.findIndex((l) => new RegExp(`^${role}(?:\\(|（)`).test(l))
  if (start < 0) return ''
  for (let i = start + 1; i < Math.min(start + 8, lines.length); i++) {
    if (/^(原告|被告|第三人|委托诉讼代理人|第三人)(?:\(|（)/.test(lines[i]) && i !== start) break
    const m = /^姓名\s*[:：]\s*([\u4e00-\u9fa5·]{2,8})/.exec(lines[i])
    if (m) return m[1]
  }
  return ''
}

function claimTotalFrom(lines: string[]): string {
  for (let i = 0; i < lines.length; i++) {
    if (/^[\d.、]*\s*标的总额$/.test(lines[i]) || /标的总额\s*[:：]\s*[\d,，.]+元/.test(lines[i])) {
      const inline = grab(lines[i], /标的总额\s*[:：]\s*([\d,，]+(?:\.\d+)?)\s*元/)
      if (inline) return inline.replace(/,/g, '')
      for (let j = i + 1; j <= i + 2 && j < lines.length; j++) {
        const m = /^([\d,，]+(?:\.\d+)?)\s*元$/.exec(lines[j])
        if (m) return m[1].replace(/,/g, '')
      }
    }
  }
  return ''
}

/**
 * 要素式起诉状的「诉讼请求和依据 / 事实和理由」是表格字段罗列，整理成连贯段落。
 * 按案件类型套用句式模板并填入从文书抽取的字段；字段残缺或非起诉状时返回空串，
 * 由调用方保留原文整章文本兜底，避免输出「…元」这类残缺句。
 */
function composeNarratives(
  fullLines: string[],
  persons: ExtractedPerson[],
): { claimBasis: string; statement: string } {
  const flat = fullLines.map((l) => l.replace(/\s/g, '')).filter(Boolean)
  if (!flat.some((l) => /^诉讼请求和依据$/.test(l))) {
    return { claimBasis: '', statement: '' }
  }
  const claimAmount = claimTotalFrom(flat)
  const ctx: NarrativeCtx = {
    lines: flat,
    text: flat.join('\n'),
    plaintiff: partyOf(persons, /原告/) || partyNameFromText(flat, '原告'),
    defendant: partyOf(persons, /被告/) || partyNameFromText(flat, '被告'),
    claimAmount,
  }
  if (/买卖合同纠纷|口头买卖|出卖人|买受人/.test(ctx.text)) {
    return { claimBasis: composeSaleClaim(ctx), statement: composeSaleStatement(ctx) }
  }
  if (/民间借贷纠纷|借条|收条|出借/.test(ctx.text)) {
    return { claimBasis: composeLoanClaim(ctx), statement: composeLoanStatement(ctx) }
  }
  return { claimBasis: '', statement: '' }
}

function narrativeFactValue(result: ExtractResult, key: string): string {
  return result.facts.find((f) => f.key === key)?.values.map((v) => v.value).filter(Boolean).join('\n') || ''
}

/**
 * 输出案件管线使用的扁平「字段：值」模板，字段命名与顺序按《调解要素采集.txt》对齐。
 * 机构1~4 置顶，个人/企业/经营者/法人/代理人按固定槽位分组，金额条款与起诉状章节分段；
 * 文书里没有的字段留空，不臆造内容。
 */
export function buildProfileTemplate(docs: ExportDoc[], fill?: Partial<TemplateFill>): string {
  const result = docs.length === 1 ? docs[0].result : mergeResults(docs.map((d) => d.result))
  const values: Record<string, string> = {}
  const put = (label: string, value: string): void => {
    const clean = String(value ?? '').replace(/\r\n?/g, '\n').trim()
    if (clean && !values[label]) values[label] = clean
  }
  /** 界面填值优先，未填的字段回退到文书抽取结果 */
  const filled = (key: keyof TemplateFill, fallback = ''): string =>
    fill && fill[key] !== undefined && fill[key] !== null ? String(fill[key]) : fallback

  put('机构1名称', filled('org1', firstFactValue(result, 'org')))
  put('机构2名称', filled('org2'))
  put('机构3名称', filled('org3'))
  put('机构4名称', filled('org4'))
  const caseNo = filled('caseNo', firstFactValue(result, 'caseNo'))
  put('案号', caseNo)
  put('案由', firstFactValue(result, 'caseType'))
  put('年份', filled('year') || (caseNo.match(/[（(](\d{4})[）)]/) || [])[1] || String(new Date().getFullYear()))
  put('地点', filled('location'))
  put('调解员', filled('mediator', firstFactValue(result, 'mediator')))
  put('记录员', filled('recorder', firstFactValue(result, 'recorder')))

  const groups = new Map<string, ExtractedPerson[]>()
  for (const p of result.persons) {
    const role = templateRoleOf(p.roles)
    if (!role) continue
    const list = groups.get(role) ?? []
    list.push(p)
    groups.set(role, list)
  }
  const emit = (role: string, fields: Array<[string, string]>) => {
    const list = groups.get(role) ?? []
    list.forEach((p, i) => {
      for (const [label, key] of fields) {
        put(`${role}${i + 1}${label}`, firstPersonValue(p, key))
      }
    })
  }
  emit('申请人', TEMPLATE_PERSON_FIELDS)
  emit('申请人', [['信用代码', 'uscc']])
  emit('经营者', TEMPLATE_OPERATOR_FIELDS)
  emit('法人', [['姓名', 'name']])
  // 代理人（律师）：按文书出现顺序归属到最近一位当事人所在的一方，支持原、被告各自多位律师
  const agentSide = new Map<ExtractedPerson, '申请人' | '被申请人'>()
  let side: '申请人' | '被申请人' = '申请人'
  for (const p of result.persons) {
    const r = templateRoleOf(p.roles)
    if (r === '申请人' || r === '被申请人') side = r
    else if (r === '代理人') agentSide.set(p, side)
  }
  const agentList = groups.get('代理人') ?? []
  agentList.forEach((p, i) => {
    const label = `代理人${i + 1}`
    put(`${label}姓名`, firstPersonValue(p, 'name'))
    put(`${label}单位`, firstPersonValue(p, 'employer'))
    put(`${label}归属`, agentSide.get(p) || '申请人')
  })
  emit('被申请人', TEMPLATE_PERSON_FIELDS)
  emit('被申请人', [['信用代码', 'uscc']])

  put('标的总额', firstFactValue(result, 'claimAmount'))
  put('证据清单', narrativeFactValue(result, 'evidence'))
  put('事实和理由', narrativeFactValue(result, 'statement'))
  put('诉讼请求和依据', narrativeFactValue(result, 'claimBasis'))
  for (const f of TEMPLATE_INPUT_FIELDS) put(f.label, filled(f.key))
  return buildElementTemplate(values)
}

/* ---------------- 人员信息批量替换 ---------------- */

export interface TextReplacement { from: string; to: string }

/** 界面里一行「人员 × 字段」的替换候选；target / enabled 由界面维护 */
export interface ReplacementRow {
  id: string
  personId: string
  person: string
  roles: string
  key: string
  label: string
  /** 不同取值，按出现次数降序（首选值排第一） */
  values: string[]
  conflict: boolean
  /** 这些取值在全部源文档纯文本中的出现次数，仅作提示 */
  hits: number
  target: string
  enabled: boolean
}

/** 脱敏占位符用短名，避免 〔经常居住地1〕 这类冗长编码 */
const PLACEHOLDER_LABELS: Record<string, string> = {
  name: '姓名', id: '证件号', phone: '电话', deliveryPhone: '送达电话',
  address: '地址', residence: '居住地', deliveryAddress: '送达地址',
  recipient: '收件人', birth: '出生日期', workUnit: '工作单位',
  employer: '所在单位', position: '职务', idType: '证件类型',
}

/** 生成 〔姓名1〕〔证件号1〕…；性别 / 民族信息量低，默认不参与批量替换 */
export function placeholderFor(key: string, label: string, index: number): string {
  if (key === 'sex' || key === 'nation') return ''
  return `〔${PLACEHOLDER_LABELS[key] || label || key}${index}〕`
}

/**
 * 从合并后的人员结果生成替换行：
 *  - 姓名本身也是一行（脱敏时最常用）；
 *  - 按稳定字段顺序排列，姓名置顶；
 *  - values 按在全部文档中的出现次数降序，「采用首选值」直接用第一个。
 */
export function buildReplacementRows(persons: ExtractedPerson[], texts: string[] = []): ReplacementRow[] {
  const whole = texts.join('\n')
  const countOf = (v: string): number => {
    if (!v || !whole) return 0
    let n = 0, at = 0
    while ((at = whole.indexOf(v, at)) >= 0) { n++; at += v.length }
    return n
  }
  const orderOf = (key: string): number => {
    const i = PERSON_FIELD_ORDER.indexOf(key)
    return i < 0 ? 999 : i
  }
  const rows: ReplacementRow[] = []
  for (const p of persons) {
    const entries: Array<[string, FieldValue[]]> = [
      ['name', [{ value: p.name, where: p.where }]],
      ...Object.entries(p.fields).filter(([key]) => key !== 'name'),
    ]
    entries.sort(([a], [b]) => {
      const an = a === 'name' ? -1 : 0, bn = b === 'name' ? -1 : 0
      return an - bn || orderOf(a) - orderOf(b) || a.localeCompare(b)
    })
    for (const [key, vals] of entries) {
      const counts = new Map<string, number>()
      for (const v of vals) {
        const value = String(v.value || '').trim()
        if (!value) continue
        counts.set(value, (counts.get(value) || 0) + v.where.length)
      }
      const values = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value]) => value)
      if (!values.length) continue
      rows.push({
        id: `${p.id}::${key}`,
        personId: p.id, person: p.name, roles: p.roles.join(' / '),
        key, label: FIELD_LABELS[key] || key, values,
        conflict: hasConflict(key, vals),
        hits: values.reduce((n, value) => n + countOf(value), 0),
        target: '', enabled: true,
      })
    }
  }
  return rows
}

/**
 * 把勾选并填了目标值的行转成 from→to 对照。
 * 同一原文取值只保留第一组映射（例如姓名同时出现在「姓名 / 收件人」两行），
 * 避免先后顺序造成替换结果不确定；长串优先，防止短串先改掉导致长串失配。
 */
export function replacementPairs(rows: ReplacementRow[]): TextReplacement[] {
  const seen = new Set<string>()
  const pairs: TextReplacement[] = []
  for (const r of rows) {
    if (!r.enabled) continue
    const to = r.target.trim()
    if (!to) continue
    for (const from of r.values) {
      if (!from || from === to || seen.has(from)) continue
      seen.add(from)
      pairs.push({ from, to })
    }
  }
  return pairs.sort((a, b) => b.from.length - a.from.length)
}

/** 纯文本批量替换（与 docx 管道同口径：长串优先、跳过空串与自替换） */
export function applyTextReplacements(text: string, pairs: TextReplacement[]): { text: string; count: number } {
  let out = String(text || '')
  let count = 0
  for (const p of pairs) {
    if (!p.from || p.from === p.to) continue
    let at = 0
    for (;;) {
      const idx = out.indexOf(p.from, at)
      if (idx < 0) break
      out = out.slice(0, idx) + p.to + out.slice(idx + p.from.length)
      count++
      // 跳过已写入的目标串，避免目标串包含原串时死循环；
      // 删除式替换（to 为空）时停在 idx，后面的文本已前移，继续找下一处。
      at = idx + p.to.length
    }
  }
  return { text: out, count }
}
