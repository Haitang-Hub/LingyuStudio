/**
 * 案件字段契约：字段抽取、槽位映射、校验规则。
 * 所有字段值在内存里始终是 token 形态（〔类型·编码〕），
 * 只有在写出文件的最后一步才 detokenize 还原。
 */
import type { AiModelConfig } from '@lingyu/shared'
import { chatJson } from './model'
import { extractFieldsByRules } from './rules'

export interface Party {
  name: string
  sex: string
  birth: string
  nation: string
  phone: string
  address: string
  /** 地址中的区/县，目标案管表「申请人住宅地址/被申请人住宅地址」只填区县 */
  district?: string
  id: string
  /** 主体类型：自然人 / 法人 / 非法人组织 */
  subjectType?: string
  /** 与申请人关系（被申请人专属） */
  relation?: string
}

/** 代理人（律师 / 基层法律服务工作者 / 近亲属 / 单位工作人员） */
export interface Agent {
  name: string
  org: string
  phone: string
  /** 身份，如「律师」「基层法律服务工作者」 */
  role?: string
  /** 执业证号 */
  cert?: string
  address?: string
  id?: string
}

/**
 * 调解协议书要素（案管表用不到的部分，登记表逐列写入）。
 * 这些字段都来自协议正文，抽取不到时留空，不猜。
 */
export interface AgreementInfo {
  /** 调号，如 (2026)调18782044号 */
  no: string
  /** 调解组织 */
  org: string
  /** 委派/委托法院 */
  court: string
  /** 调解员 */
  mediator: string
  /** 调解来源：委派 / 委托 / 当事人申请 */
  source: string
  signDate: string
  effectDate: string
  perfStart: string
  perfEnd: string
  /** 是否司法确认：是 / 否 */
  judicial: string
  /** 司法确认期限（日） */
  judicialDays: number
  /** 调解结果：达成协议 / 部分达成 / 未达成 */
  result: string
  perfMode: string
  installments: number
  firstAmount: number
  firstDate: string
  lastAmount: number
  lastDate: string
  perfStatus: string
  breach: string
  waiver: string
  effect: string
  other: string
}

export interface CaseFields {
  caseType: string
  /** 首个申请人（兼容单主体模板） */
  plaintiff: Party
  /** 全部申请人，按文中顺序；至少 1 项 */
  plaintiffs: Party[]
  defendants: Party[]
  /** 首个代理人（兼容单主体模板） */
  agent: Agent
  /** 全部代理人，按文中顺序 */
  agents: Agent[]
  claims: {
    principal: number
    interest: number
    total: number
    /** 案管表「标的额」：起诉状标的总额与协议共计/合计中的最高值 */
    subjectAmount: number
    lawyerFee: number
    loanDate: string
    dueDate: string
    rateTable: string
    rateText: string
  }
  /** 调解协议书专属要素 */
  agreement: AgreementInfo
  /** 用户输入的起始编号；未填默认 1 */
  startNo: number
}

export function emptyAgreement(): AgreementInfo {
  return {
    no: '', org: '', court: '', mediator: '', source: '', signDate: '', effectDate: '',
    perfStart: '', perfEnd: '', judicial: '', judicialDays: 0, result: '', perfMode: '',
    installments: 0, firstAmount: 0, firstDate: '', lastAmount: 0, lastDate: '',
    perfStatus: '', breach: '', waiver: '', effect: '', other: '',
  }
}

export function emptyAgent(): Agent {
  return { name: '', org: '', phone: '', role: '', cert: '', address: '', id: '' }
}

export function emptyParty(): Party {
  return {
    name: '', sex: '', birth: '', nation: '', phone: '', address: '', id: '',
    district: '', subjectType: '自然人', relation: '',
  }
}

export function emptyCase(): CaseFields {
  const party = (): Party => emptyParty()
  return {
    caseType: '',
    plaintiff: party(),
    plaintiffs: [party()],
    defendants: [party()],
    agent: { name: '', org: '', phone: '' },
    agents: [emptyAgent()],
    claims: {
      principal: 0, interest: 0, total: 0, subjectAmount: 0, lawyerFee: 0,
      loanDate: '', dueDate: '', rateTable: '', rateText: '',
    },
    agreement: emptyAgreement(),
    startNo: 1,
  }
}

/** 抽取系统提示词：要求保留 token 原样、不猜测 */
const EXTRACT_SYSTEM = `你是法律文书要素抽取器。从起诉状文本中提取结构化字段，输出 JSON。
硬性规则：
1. 文本中的〔类型·编码〕是脱敏占位符，必须原样保留在输出中，禁止改写、补全或猜测其原文；
2. 未给出的字段填空字符串或 0，禁止编造；
3. 金额只填数字，不带"元"字；
4. defendants 为数组，按文本出现顺序排列，可能有多个；
5. 输出结构：
{
  "caseType": "案由",
  "plaintiff": {"name","subjectType","sex","birth","nation","phone","address","id"},
  "defendants": [{"name","subjectType","sex","birth","nation","phone","address","id"}],
  "agent": {"name","org","phone"},
  "claims": {"principal","interest","total","lawyerFee","loanDate","dueDate","rateTable","rateText"}
}
6. subjectType 取「自然人」或「法人」（含公司、企业、合伙企业、个体工商户等）；法人的 name 必须是单位名称，id 必须是统一社会信用代码，严禁把经营者、法定代表人、负责人的姓名或身份证号当作法人的 name / id。`

/**
 * 本地规则抽取（Excel 工具专用，不调用模型）。
 * 传入原文：规则从原文按字段名取值，敏感字段由 vault token 化。
 */
export async function extractFieldsByLocalRules(
  rawText: string,
): Promise<{ ok: boolean; fields?: CaseFields; error?: string }> {
  if (!rawText.trim()) return { ok: false, error: '文档没有可识别的文字' }
  try {
    return { ok: true, fields: await extractFieldsByRules(rawText) }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 从脱敏文本抽取字段；secrets 用于出网前断言（Agent 工具用，走模型） */
export async function extractFields(
  maskedText: string,
  secrets: string[],
  _cfg?: AiModelConfig,
): Promise<{ ok: boolean; fields?: CaseFields; error?: string }> {
  if (!maskedText.trim()) return { ok: false, error: '文档没有可识别的文字' }
  const res = await chatJson(EXTRACT_SYSTEM, maskedText, secrets, 4096)
  if (!res.ok || !res.data) return { ok: false, error: res.error || '抽取失败' }
  try {
    const d = res.data as any
    const f = emptyCase()
    const normParty = (p: any): Party => {
      const subjectType = /法人|非法人组织|公司|企业|个体工商户|个体户/.test(String(p?.subjectType || ''))
        ? '法人' : '自然人'
      const org = subjectType === '法人'
      return {
        name: String(p?.name || ''), sex: org ? '' : String(p?.sex || ''),
        birth: org ? '' : String(p?.birth || ''), nation: org ? '' : String(p?.nation || ''),
        phone: String(p?.phone || ''), address: String(p?.address || ''),
        id: String(p?.id || ''), subjectType,
      }
    }
    f.caseType = String(d.caseType || '')
    f.plaintiff = normParty(d.plaintiff)
    f.plaintiffs = [f.plaintiff]
    f.defendants = Array.isArray(d.defendants) && d.defendants.length
      ? d.defendants.map(normParty) : [emptyCase().plaintiff]
    f.agent = {
      name: String(d.agent?.name || ''), org: String(d.agent?.org || ''),
      phone: String(d.agent?.phone || ''),
    }
    f.agents = [emptyAgent()]
    const num = (v: any) => { const n = Number(String(v ?? '').replace(/[^\d.]/g, '')); return Number.isFinite(n) ? n : 0 }
    const principal = num(d.claims?.principal)
    const interest = num(d.claims?.interest)
    const total = num(d.claims?.total)
    f.claims = {
      principal, interest, total,
      // 模型未单独给出标的额时，取标的总额；标的总额也没有时退回本息合计
      subjectAmount: num(d.claims?.subjectAmount) || total || (principal + interest),
      lawyerFee: num(d.claims?.lawyerFee),
      loanDate: String(d.claims?.loanDate || ''), dueDate: String(d.claims?.dueDate || ''),
      rateTable: String(d.claims?.rateTable || ''), rateText: String(d.claims?.rateText || ''),
    }
    return { ok: true, fields: f }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export interface CheckItem { level: 'ok' | 'warn' | 'error'; text: string }

/** 本地规则校验：金额合计、身份证校验位、手机号位数、利率口径 */
export async function checkFields(fields: CaseFields): Promise<CheckItem[]> {
  const out: CheckItem[] = []
  const c = fields.claims
  const sum = c.principal + c.interest
  if (c.total && Math.abs(sum - c.total) > 0.01) {
    out.push({ level: 'warn', text: `标的额 ${c.total} 与本息合计 ${sum} 不一致` })
  } else {
    out.push({ level: 'ok', text: `本息合计 ${sum}${c.total ? ` = 标的额 ${c.total}` : ''}` })
  }
  // 身份证含 token 时无法本地校验，跳过并提示
  for (const [label, p] of [['申请人', fields.plaintiff], ...fields.defendants.map((d, i) => [`被申请人${i + 1}`, d])] as Array<[string, Party]>) {
    const id = p.id || ''
    if (/〔/.test(id)) {
      out.push({ level: 'ok', text: `${label}证件号已脱敏，还原后建议人工复核校验位` })
    } else if (id && (p.subjectType === '法人' || p.subjectType === '非法人组织')) {
      // 法人证件号是统一社会信用代码（18 位数字/大写字母），不按身份证校验位检查
      if (!/^[0-9A-Z]{18}$/.test(id)) out.push({ level: 'warn', text: `${label}统一社会信用代码格式异常` })
    } else if (id && !validId(id)) {
      out.push({ level: 'warn', text: `${label}身份证校验位不通过` })
    }
    const phone = p.phone || ''
    if (phone && !/〔/.test(phone) && !/^1[3-9]\d{9}$/.test(phone)) {
      out.push({ level: 'warn', text: `${label}手机号格式异常` })
    }
  }
  if (c.rateTable && c.rateText && normalizeRate(c.rateTable) !== normalizeRate(c.rateText)) {
    out.push({ level: 'warn', text: `利率口径可能冲突：${c.rateTable} / ${c.rateText}` })
  }
  return out
}

function normalizeRate(s: string): string {
  const t = String(s || '').replace(/\s/g, '')
  const pct = Number((t.match(/([\d.]+)\s*%/) || [])[1] || 0)
  const monthly = /月/.test(t)
  return String(monthly ? pct * 12 : pct)
}

function validId(id: string): boolean {
  if (!/^\d{17}[\dXx]$/.test(id)) return false
  const w = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
  const codes = '10X98765432'
  let sum = 0
  for (let i = 0; i < 17; i++) sum += Number(id[i]) * w[i]
  return codes[sum % 11] === id[17].toUpperCase()
}
