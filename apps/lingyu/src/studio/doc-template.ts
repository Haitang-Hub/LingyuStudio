import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { collectBlocks, replaceXmlText } from '@lingyu/mask-core'
import {
  BUSINESS_FIELDS, COMMON_HEAD, ELEMENT_SECTION_TITLE, MONEY_FIELDS,
  NARRATIVE_FIELDS, OPERATOR_FIELDS, PERSON_FIELDS, joinElementSections,
} from './elementText'

export { COMMON_HEAD } from './elementText'
export { BUSINESS_FIELDS, OPERATOR_FIELDS, PERSON_FIELDS }

export interface DecodedField {
  label: string
  value: string
}

export interface DocxFillResult {
  bytes: Uint8Array
  replacements: number
  filledFields: number
  remainingFields: string[]
}

export type PartyRole = 'applicant' | 'respondent'
/** person 自然人 / individual 个体工商户（含经营者）/ company 公司（含法人） */
export type PartyType = 'person' | 'individual' | 'company'
/** 键为「申请人1」「被申请人1」等，值为主体类型；auxOwner 记录经营者/法人归属的当事人 */
export interface PartyMeta {
  types: Record<string, PartyType>
  auxOwner: Record<string, string>
  /** 代理人（律师）独立于当事人：键为「代理人1」，值为其代理的一方 */
  agents: Record<string, PartyRole>
}

export function emptyPartyMeta(): PartyMeta {
  return { types: { 申请人1: 'person', 被申请人1: 'person' }, auxOwner: {}, agents: {} }
}

export const PARTY_TYPE_LABELS: Record<PartyType, string> = {
  person: '自然人',
  individual: '个体工商户',
  company: '公司 / 法人',
}

export const COMMON_TAIL = [...MONEY_FIELDS, ...NARRATIVE_FIELDS]
const LONG_FIELDS = /证据清单|事实和理由|诉讼请求和依据|达成意见|催要经过|交付方式|原告与被告关系|利息计算方式|其他/

const DOCX_TEXT_PART = /^word\/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/

export function roleLabelOf(role: PartyRole): string {
  return role === 'applicant' ? '申请人' : '被申请人'
}

export function partyKey(role: PartyRole, index: number): string {
  return `${roleLabelOf(role)}${index}`
}

export function roleOfKey(key: string): PartyRole {
  return key.startsWith('被申请人') ? 'respondent' : 'applicant'
}

export function indexOfKey(key: string): number {
  return Number(key.replace(/\D/g, '')) || 0
}

/** 某一当事人关联的经营者/法人/代理人序号（默认与当事人在解码文件中的序号一致） */
function auxIndexOf(meta: PartyMeta, prefix: string, key: string): number {
  const found = Object.entries(meta.auxOwner).find(([k, owner]) => k.startsWith(prefix) && owner === key)
  return found ? (Number(found[0].replace(/\D/g, '')) || indexOfKey(key)) : indexOfKey(key)
}

/** 某一当事人（含其经营者/法人）在当前类型下对应的全部字段标签 */
export function labelsForParty(key: string, type: PartyType, meta: PartyMeta = emptyPartyMeta()): string[] {
  const labels: string[] = []
  if (type === 'person') {
    for (const suffix of PERSON_FIELDS) labels.push(`${key}${suffix}`)
  } else {
    for (const suffix of BUSINESS_FIELDS) labels.push(`${key}${suffix}`)
    if (type === 'individual') {
      const n = auxIndexOf(meta, '经营者', key)
      for (const suffix of OPERATOR_FIELDS) labels.push(`经营者${n}${suffix}`)
    } else {
      const n = auxIndexOf(meta, '法人', key)
      labels.push(`法人${n}姓名`)
    }
  }
  return labels
}

/** 当前已配置的代理人（律师）序号，按序号排列 */
export function agentKeys(meta: PartyMeta, role?: PartyRole): string[] {
  return Object.keys(meta.agents || {})
    .filter((key) => !role || meta.agents[key] === role)
    .sort((a, b) => indexOfKey(a) - indexOfKey(b))
}

/** 代理人（律师）对应的全部字段标签 */
export function agentLabels(key: string): string[] {
  return [`${key}姓名`, `${key}单位`]
}

/** 按解码文件出现顺序推断每个当事人的主体类型，以及经营者/法人归属哪位当事人 */
export function inferPartyMeta(labels: Iterable<string>, values: Record<string, string> = {}): PartyMeta {
  const types: Record<string, PartyType> = {}
  const auxOwner: Record<string, string> = {}
  const agents: Record<string, PartyRole> = {}
  let current = ''
  for (const label of labels) {
    const party = /^(申请人|被申请人)(\d+)/.exec(label)
    if (party) {
      current = `${party[1]}${party[2]}`
      if (!types[current]) types[current] = 'person'
      if (/信用代码$/.test(label) && types[current] === 'person') types[current] = 'company'
      continue
    }
    const agent = /^代理人(\d+)(?:姓名|单位|归属)$/.exec(label)
    if (agent) {
      const key = `代理人${agent[1]}`
      const side = String(values[`${key}归属`] ?? '').trim()
      agents[key] = side === '被申请人' || side === 'respondent' ? 'respondent' : 'applicant'
      continue
    }
    const aux = /^(经营者|法人)(\d+)/.exec(label)
    if (aux && current) {
      auxOwner[`${aux[1]}${aux[2]}`] = current
      types[current] = aux[1] === '经营者' ? 'individual' : 'company'
    }
  }
  if (!Object.keys(types).some((k) => k.startsWith('申请人'))) types['申请人1'] = 'person'
  if (!Object.keys(types).some((k) => k.startsWith('被申请人'))) types['被申请人1'] = 'person'
  return { types, auxOwner, agents }
}

export function partyKeys(meta: PartyMeta, role: PartyRole): string[] {
  return Object.keys(meta.types)
    .filter((key) => roleOfKey(key) === role)
    .sort((a, b) => indexOfKey(a) - indexOfKey(b))
}

export function nextPartyKey(meta: PartyMeta, role: PartyRole): string {
  const max = partyKeys(meta, role).reduce((m, k) => Math.max(m, indexOfKey(k)), 0)
  return partyKey(role, max + 1)
}

export function isLongField(label: string): boolean {
  return LONG_FIELDS.test(label)
}

function textParts(bytes: Uint8Array): Array<[string, string]> {
  const files = unzipSync(bytes)
  if (!files['word/document.xml']) throw new Error('内置模板无效')
  return Object.keys(files)
    .filter((name) => DOCX_TEXT_PART.test(name))
    .map((name): [string, string] => [name, strFromU8(files[name])])
}

/** 从 Word 正文、页眉页脚等部件提取 {字段}；跨 run 拆开的占位符也能识别。 */
export function extractDocxTemplateFields(bytes: Uint8Array): string[] {
  const labels: string[] = []
  const seen = new Set<string>()
  for (const [, xml] of textParts(bytes)) {
    for (const block of collectBlocks(xml)) {
      for (const match of String(block.text).matchAll(/\{([^{}\r\n]{1,60})\}/g)) {
        const label = match[1].trim()
        if (!label || seen.has(label)) continue
        seen.add(label)
        labels.push(label)
      }
    }
  }
  return labels
}

/** 解析「字段：值」文本；未带字段名的后续行并入上一项。 */
export function parseDecodedFields(text: string): DecodedField[] {
  const fields = new Map<string, DecodedField>()
  let current: DecodedField | null = null
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (/^【[^】]+】$/.test(line)) {
      current = null
      continue
    }
    const match = /^([^：:{}\r\n]{1,60})\s*[：:]\s*(.*)$/.exec(line)
    if (match) {
      const label = match[1].trim()
      const value = match[2].trim()
      const existing = fields.get(label)
      if (existing) {
        if (value) existing.value = value
        current = existing
      } else {
        current = { label, value }
        fields.set(label, current)
      }
    } else if (current) {
      current.value = `${current.value}${current.value ? '\n' : ''}${line}`
    }
  }
  return [...fields.values()]
}

/**
 * 生成「字段：值」解码 TXT，不含任何【】标记。
 * 顺序：案件基本信息 → 申请人（含经营者/法人/代理人）→ 被申请人 → 金额与条款 → 其余自定义字段。
 * 未填字段保留空值行，便于再次导入继续编辑。
 */
export function buildDecodedTxt(values: Record<string, string>, meta: PartyMeta = emptyPartyMeta()): string {
  const seen = new Set<string>()
  const line = (label: string): string => {
    seen.add(label)
    const clean = String(values[label] ?? '').replace(/\r\n?/g, '\n').trim()
    return `${label}：${clean}`
  }
  const sections: string[][] = [COMMON_HEAD.map(line)]
  for (const role of ['applicant', 'respondent'] as const) {
    for (const key of partyKeys(meta, role)) {
      const labels = labelsForParty(key, meta.types[key] || 'person', meta)
      if (labels.length) sections.push(labels.map(line))
    }
  }
  const agentLabelsList = agentKeys(meta).flatMap((key) => [...agentLabels(key), `${key}归属`])
  if (agentLabelsList.length) sections.push(agentLabelsList.map(line))
  sections.push(MONEY_FIELDS.map(line))
  sections.push([ELEMENT_SECTION_TITLE, ...NARRATIVE_FIELDS.map(line)])
  const extras = Object.keys(values).filter((label) => !seen.has(label))
  if (extras.length) sections.push(extras.map(line))
  return joinElementSections(sections)
}

/* ---------------- DOCX 动态渲染 ---------------- */

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function paragraphText(xml: string): string {
  return [...xml.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => m[1]).join('')
}

function cloneParagraph(sample: string, text: string): string {
  const pPr = /<w:pPr>[\s\S]*?<\/w:pPr>/.exec(sample)?.[0] || ''
  const run = /<w:r\b[\s\S]*?<\/w:r>/.exec(sample)?.[0] || ''
  const rPr = /<w:rPr>[\s\S]*?<\/w:rPr>/.exec(run)?.[0] || ''
  return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`
}

const CN_NUM = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十']
function cnOrdinal(n: number): string {
  return n <= 10 ? CN_NUM[n] : String(n)
}

/** 生成单个当事人的身份描述句；自动按主体类型选择自然人/企业/经营者/法人/代理人字段 */
function partySentences(
  key: string, type: PartyType, values: Record<string, string>,
  role: PartyRole, total: number, meta: PartyMeta,
): string[] {
  const ordinal = indexOfKey(key)
  const auxN = auxIndexOf(meta, type === 'individual' ? '经营者' : '法人', key)
  const get = (label: string): string => String(values[label] ?? '').replace(/\r?\n/g, ' ').trim()
  const name = get(`${key}姓名`)
  const head = total > 1 ? `${roleLabelOf(role)}${cnOrdinal(ordinal)}` : roleLabelOf(role)
  const sentences: string[] = []
  const chunks: string[] = []
  if (name) chunks.push(name)
  if (type === 'person') {
    for (const suffix of ['性别', '民族']) {
      const v = get(`${key}${suffix}`)
      if (v) chunks.push(v)
    }
    const birth = get(`${key}出生`)
    if (birth) chunks.push(`${birth}出生`)
    const address = get(`${key}地址`)
    if (address) chunks.push(`住${address}`)
    const id = get(`${key}身份证`)
    if (id) chunks.push(`身份证号码${id}`)
    const phone = get(`${key}手机号`)
    if (phone) chunks.push(`联系电话${phone}`)
  } else {
    const address = get(`${key}地址`)
    if (address) chunks.push(`住所地${address}`)
    const uscc = get(`${key}信用代码`)
    if (uscc) chunks.push(`统一社会信用代码${uscc}`)
    const phone = get(`${key}手机号`)
    if (phone) chunks.push(`联系电话${phone}`)
  }
  if (chunks.length) sentences.push(`${head}：${chunks.join('，')}。`)
  if (type === 'individual') {
    const op = OPERATOR_FIELDS.map((s) => get(`经营者${auxN}${s}`))
    const [opName, sex, nation, birth, address, id, phone] = op
    const parts: string[] = []
    if (opName) parts.push(opName)
    if (sex) parts.push(sex)
    if (nation) parts.push(nation)
    if (birth) parts.push(`${birth}出生`)
    if (address) parts.push(`住${address}`)
    if (id) parts.push(`身份证号码${id}`)
    if (phone) parts.push(`联系电话${phone}`)
    if (parts.length) sentences.push(`经营者：${parts.join('，')}。`)
  } else if (type === 'company') {
    const legal = get(`法人${auxN}姓名`)
    if (legal) sentences.push(`法定代表人：${legal}。`)
  }
  // 代理人（律师）独立于当事人类型，原告与被告均可委托多位；同一方多位代理人挂在首位当事人身份段下
  if (indexOfKey(key) === 1) {
    for (const agentKey of agentKeys(meta, role)) {
      const name = get(`${agentKey}姓名`)
      const unit = get(`${agentKey}单位`)
      if (!name && !unit) continue
      const desc = [name, unit ? `${unit}律师` : '律师'].filter(Boolean).join('，')
      sentences.push(`委托诉讼代理人：${desc}。`)
    }
  }
  return sentences
}

interface DocxParagraph {
  raw: string
  text: string
  idx: number
}

/** 身份段：申请人：{申请人1姓名}… / 被申请人一：{被申请人1姓名}… */
const IDENTITY_PARAGRAPH_RE = /^(?:申请人|被申请人)[一二三四五六七八九十]*：\{(?:申请人|被申请人)\d+姓名\}/
/** 送达地址段：申请人：申请人的送达地址：{申请人1送达地址}… */
const DELIVERY_PARAGRAPH_RE = /^(?:申请人|被申请人)[一二三四五六七八九十]*：[^，。；]*送达地址：\{(?:申请人|被申请人)\d+送达地址\}/

/** 当事人比模板槽位少时，去掉对应不存在的「保证书」页 */
function dropMissingGuarantees(paras: DocxParagraph[], applicantCount: number, respondentCount: number): DocxParagraph[] {
  const out: DocxParagraph[] = []
  let i = 0
  while (i < paras.length) {
    if (paras[i].text.trim() !== '保证书') {
      out.push(paras[i])
      i++
      continue
    }
    let end = i
    let role: PartyRole | null = null
    let ord = 0
    for (let j = i + 1; j < Math.min(paras.length, i + 20); j++) {
      const text = paras[j].text.trim()
      if (j > i + 1 && text === '保证书') break
      const m = /^姓名\s*[:：]\s*\{(申请人|被申请人)(\d+)姓名\}/.exec(text)
      if (m) {
        role = m[1] === '申请人' ? 'applicant' : 'respondent'
        ord = Number(m[2])
      }
      end = j
      if (/年\s+月\s+日/.test(text)) break
    }
    const limit = role === 'applicant' ? Math.max(1, applicantCount) : Math.max(1, respondentCount)
    if (role && ord > limit) {
      i = end + 1
      continue
    }
    for (let k = i; k <= end; k++) out.push(paras[k])
    i = end + 1
  }
  return out
}

function buildIdentityParagraphs(sample: string, values: Record<string, string>, meta: PartyMeta): string[] {
  const out: string[] = []
  for (const role of ['applicant', 'respondent'] as const) {
    const keys = partyKeys(meta, role)
    const active = keys.length ? keys : [partyKey(role, 1)]
    for (const key of active) {
      const sentences = partySentences(key, meta.types[key] || 'person', values, role, active.length, meta)
      for (const sentence of sentences) out.push(cloneParagraph(sample, sentence))
    }
  }
  return out
}

/** 为每一位申请人、被申请人各生成一段「确认送达地址」 */
function buildDeliveryParagraphs(sample: string, values: Record<string, string>, meta: PartyMeta): string[] {
  const out: string[] = []
  const get = (label: string): string => String(values[label] ?? '').replace(/\r?\n/g, ' ').trim()
  for (const role of ['applicant', 'respondent'] as const) {
    const keys = partyKeys(meta, role)
    const active = keys.length ? keys : [partyKey(role, 1)]
    active.forEach((key, i) => {
      const label = active.length > 1 ? `${roleLabelOf(role)}${cnOrdinal(i + 1)}` : roleLabelOf(role)
      const address = get(`${key}送达地址`)
      const recipient = get(`${key}收件人`)
      const phone = get(`${key}送达电话`)
      out.push(cloneParagraph(
        sample,
        `${label}：${label}的送达地址：${address}，收件人：${recipient}，联系电话：${phone}；同意电子或邮寄送达。`,
      ))
    })
  }
  return out
}

function renderDocumentXml(xml: string, values: Record<string, string>, meta: PartyMeta): string {
  const matches = [...xml.matchAll(/<w:p\b[\s\S]*?<\/w:p>/g)]
  if (!matches.length) return xml
  const paras: DocxParagraph[] = matches.map((m, idx) => ({ raw: m[0], text: paragraphText(m[0]), idx }))
  const kept = dropMissingGuarantees(paras, partyKeys(meta, 'applicant').length, partyKeys(meta, 'respondent').length)
  const outputs: string[][] = matches.map(() => [])
  let i = 0
  while (i < kept.length) {
    const current = kept[i]
    if (IDENTITY_PARAGRAPH_RE.test(current.text)) {
      let j = i
      while (j < kept.length && IDENTITY_PARAGRAPH_RE.test(kept[j].text)) j++
      outputs[current.idx].push(...buildIdentityParagraphs(current.raw, values, meta))
      i = j
      continue
    }
    if (DELIVERY_PARAGRAPH_RE.test(current.text)) {
      let j = i
      while (j < kept.length && DELIVERY_PARAGRAPH_RE.test(kept[j].text)) j++
      outputs[current.idx].push(...buildDeliveryParagraphs(current.raw, values, meta))
      i = j
      continue
    }
    outputs[current.idx].push(current.raw)
    i++
  }
  let result = ''
  let cursor = 0
  matches.forEach((m, idx) => {
    const at = m.index ?? 0
    result += xml.slice(cursor, at) + outputs[idx].join('')
    cursor = at + m[0].length
  })
  return result + xml.slice(cursor)
}

export interface DocxFillOptions {
  /** 后续利息倍数：买卖合同默认 1.5，民间借贷默认 4 */
  interestMultiplier?: string
}

/** 借/贷/欠款日期缺省时，从「时间节点」回填 */
const DATE_FALLBACKS: Array<[string, string]> = [
  ['借款日期', '时间节点'],
  ['利息截止日', '时间节点'],
  ['逾期利息起算日', '时间节点'],
]

/** 把模板中固定的 LPR 倍数表述统一替换为当前设置的倍数 */
function multiplierRules(multiplier: string): Array<[string, string]> {
  return [
    ['贷款市场报价利率1.5倍', `贷款市场报价利率${multiplier}倍`],
    ['贷款市场报价利率的1.5倍', `贷款市场报价利率的${multiplier}倍`],
    ['贷款市场报价利率4倍', `贷款市场报价利率${multiplier}倍`],
    ['贷款市场报价利率的4倍', `贷款市场报价利率的${multiplier}倍`],
    ['贷款市场报价利率的四倍', `贷款市场报价利率的${multiplier}倍`],
    ['贷款市场报价的四倍', `贷款市场报价的${multiplier}倍`],
  ].filter(([from, to]) => from !== to) as Array<[string, string]>
}

/** 仅替换已填写字段，并按当前当事人配置重建身份段、送达地址段与利息倍数。 */
export function fillDocxTemplate(
  bytes: Uint8Array,
  values: Record<string, string>,
  meta: PartyMeta = emptyPartyMeta(),
  options: DocxFillOptions = {},
): DocxFillResult {
  const files = unzipSync(bytes)
  if (!files['word/document.xml']) throw new Error('内置模板无效')
  const resolvedMeta = Object.keys(meta.types).length ? meta : inferPartyMeta(Object.keys(values))
  const resolvedValues: Record<string, string> = { ...values }
  for (const [target, source] of DATE_FALLBACKS) {
    if (!String(resolvedValues[target] ?? '').trim()) {
      const fallback = String(resolvedValues[source] ?? '').trim()
      if (fallback) resolvedValues[target] = fallback
    }
  }
  const applicants = partyKeys(resolvedMeta, 'applicant')
  const respondents = partyKeys(resolvedMeta, 'respondent')
  const displayValues: Record<string, string> = { ...resolvedValues }
  const applicantNames = applicants.map((k) => String(resolvedValues[`${k}姓名`] ?? '').trim()).filter(Boolean)
  const respondentNames = respondents.map((k) => String(resolvedValues[`${k}姓名`] ?? '').trim()).filter(Boolean)
  if (applicants.length) {
    displayValues['申请人1姓名'] = applicantNames.join('、') || String(resolvedValues['申请人1姓名'] ?? '')
  }
  if (respondents.length) {
    displayValues['被申请人1姓名'] = respondentNames.join('、') || String(resolvedValues['被申请人1姓名'] ?? '')
  }
  const entries = Object.entries(displayValues)
    .map(([label, value]) => ({ label, value: String(value ?? '').trim() }))
    .filter((entry) => entry.label && entry.value)
    .sort((a, b) => b.label.length - a.label.length)
  const multiplier = String(options.interestMultiplier ?? '').trim()
  const rules = /^\d+(?:\.\d+)?$/.test(multiplier) ? multiplierRules(multiplier) : []
  const patched: Record<string, Uint8Array> = {}
  const filledLabels = new Set<string>()
  let replacements = 0
  for (const name of Object.keys(files)) {
    if (!DOCX_TEXT_PART.test(name)) continue
    const original = strFromU8(files[name])
    let xml = original
    if (name === 'word/document.xml') {
      xml = renderDocumentXml(xml, resolvedValues, resolvedMeta)
      // 多人被申请人枚举：{被申请人1姓名}、{被申请人2姓名}、{被申请人3姓名} 合并为实际名单
      if (respondentNames.length) {
        const enumResult = replaceXmlText(
          xml, '{被申请人1姓名}、{被申请人2姓名}、{被申请人3姓名}', respondentNames.join('、'), { caseSensitive: true },
        )
        if (enumResult.count) {
          xml = enumResult.xml
          replacements += enumResult.count
        }
      }
    }
    let changed = false
    for (const entry of entries) {
      const result = replaceXmlText(xml, `{${entry.label}}`, entry.value, { caseSensitive: true })
      if (!result.count) continue
      xml = result.xml
      replacements += result.count
      filledLabels.add(entry.label)
      changed = true
    }
    if (name === 'word/document.xml' && rules.length) {
      for (const [from, to] of rules) {
        const result = replaceXmlText(xml, from, to, { caseSensitive: true })
        if (!result.count) continue
        xml = result.xml
        replacements += result.count
        changed = true
      }
    }
    // 兜底：清掉模板残留的【…】标记
    const cleaned = xml.replace(/【[^】]*】/g, '')
    if (cleaned !== xml) changed = true
    xml = cleaned
    if (changed || xml !== original) patched[name] = strToU8(xml)
  }
  const output = zipSync({ ...files, ...patched })
  return {
    bytes: output,
    replacements,
    filledFields: filledLabels.size,
    remainingFields: extractDocxTemplateFields(output),
  }
}
