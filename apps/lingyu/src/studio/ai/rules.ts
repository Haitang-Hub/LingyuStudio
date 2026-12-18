/**
 * Excel 工具的本地规则抽取器（不调用任何模型 API）。
 *
 * 设计：与工作室屏蔽功能共用同一套检测器与映射库——
 *  - 从原文按字段名抽取要素式起诉状 / 调解协议书的当事人、案由、金额；
 *  - 敏感值（姓名/手机/身份证/住址）用同一个 vault 做 generic token 化；
 *  - 函数内字段值始终是 token 形态，原文不落字段、不出内存；
 *  - 写出 xlsx 时由 xlsx.ts 统一 detokenize 还原。
 *
 * 因此本模块天然满足「敏感信息不上传」：整个 Excel 工具没有出网链路。
 */
import { maskText, codeBracket } from '@lingyu/mask-core'
import { vault } from './pipeline'
import type { CaseFields, Party } from './fields'
import { emptyAgreement } from './fields'

const emptyParty = (): Party => ({ name: '', sex: '', birth: '', nation: '', phone: '', address: '', district: '', id: '' })

/**
 * 把单个敏感值变成 generic token；空值返回空串。
 * 检测器有「姓名：」字段上下文规则，纯值可能被当作普通词漏检，
 * 因此按类型补一个字段标签前缀再脱敏，最后去掉标签只留 token。
 */
async function tok(value: string, label = '姓名', codeType = 'name'): Promise<string> {
  const v = value.trim()
  if (!v || /〔/.test(v)) return v // 已是 token 则原样保留
  const vv = await vault()
  const { masked } = maskText(`${label}：${v}`, vv, { maskStyle: 'generic' })
  const cleaned = masked.replace(new RegExp(`^${label}[:：]\\s*`), '').trim()
  if (/〔/.test(cleaned)) return cleaned
  // 检测器没识别：手工建 token，保证字段内存里只有编码、不含原文
  const code = vv.ensureCode(codeType, v)
  return codeBracket(codeType, code, 'generic')
}

/** 正则取第一个捕获组 */
function grab(text: string, re: RegExp): string {
  const m = re.exec(text)
  return m ? (m[1] || '').trim() : ''
}

/** 取所有匹配（用于多被告） */
function grabAll(text: string, re: RegExp): string[] {
  const out: string[] = []
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g')
  let m: RegExpExecArray | null
  while ((m = g.exec(text)) !== null) {
    if (m[1]) out.push(m[1].trim())
    if (m[0].length === 0) g.lastIndex++
  }
  return out
}

/** 中文数字序号 → 阿拉伯数字（用于「被申请人一/二/三」） */
function cnNumToInt(s: string): number {
  const map: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
  if (/^\d+$/.test(s)) return Number(s)
  let out = 0
  if (s.includes('十')) {
    const [a, b] = s.split('十')
    out = (a ? (map[a] || 1) : 1) * 10 + (b ? (map[b] || 0) : 0)
  } else {
    out = map[s] || 0
  }
  return out
}

/** 金额：优先带「元」的数字，兼容千分位 */
function amount(s: string): number {
  const n = Number(String(s || '').replace(/[,，\s]/g, '').replace(/[^\d.]/g, ''))
  return Number.isFinite(n) ? n : 0
}

/** 出生日期归一化：把「1980年7月30日」保留，去空格 */
function normDate(s: string): string {
  return String(s || '').replace(/\s+/g, '')
}

/**
 * 当事人块里可能紧跟字段值的下一个标签。
 * compact 后换行被去掉，值后面会直接粘上下一个标签（如「…经营部住所地：…」），
 * 只靠逗号/句号截不断，需要按标签再截一次。
 */
const PARTY_VALUE_STOP = /(?:住所地|户籍所在地|经常居住地|经营场所|注册地址|统一社会信用代码|社会信用代码|信用代码|营业执照|联系电话|手机号码|法定代表人|负责人|经营者|公民身份号码|身份证号码|证件号码|证件类型|住址|住所)/
function cutAtFieldLabel(s: string): string {
  const t = String(s || '').trim()
  const m = PARTY_VALUE_STOP.exec(t)
  return (m && m.index > 0 ? t.slice(0, m.index) : t).trim()
}

/** 去掉号码后面附带的括号内容（如营业执照统一社会信用代码后的「（1-1）」） */
function stripParenSuffix(s: string): string {
  return String(s || '').replace(/[（(][^（）()]*[）)]/g, '').trim()
}

/** 电话号码标签后的整段值（到下一个标点/换行为止），用于多个号码只取第一个 */
const PHONE_LABEL = /(?:联系电话|手机号码?|手机号|电话)\s*[:：]?[ \t]*([^\n，,；;。]{0,80})/

/** 从标签后的文本中取第一个手机号；多个号码只填写第一个 */
function firstMobile(s: string): string {
  const m = /1[3-9]\d{9}/.exec(stripParenSuffix(s))
  return m ? m[0] : ''
}

/**
 * 主体类型判定：
 *  - 明确标注「原告（自然人）/（法人）」优先；
 *  - 自然人专属字段（姓名/性别/出生日期/民族）只认行首标签，避免「法定代表人姓名：」被误判；
 *  - 法人取营业执照 / 统一社会信用代码 / 组织机构代码，或当事人标签后紧跟机构名；
 *  - 排除「工作单位：XX有限公司」「职务：法定代表人」这类自然人信息，不再把上班的自然人当法人。
 */
function detectSubjectType(block: string): string {
  const raw = String(block || '')
  const b = raw.replace(/\s+/g, '')
  if (/(?:原告|申请人|被告|被申请人)[^，,。；;：:]{0,8}[（(](?:法人|非法人组织|公司|企业|单位|个体工商户|个体户|个人独资企业)[）)]/.test(b)) return '法人'
  if (/(?:原告|申请人|被告|被申请人)[^，,。；;：:]{0,8}[（(]自然人[）)]/.test(b)) return '自然人'
  // 法人专属字段优先于「姓名」：法定代表人姓名被拆行后不能把法人误判成自然人
  if (/(?:^|[^位])名称\s*[:：]/.test(raw)) return '法人'
  if (/(?:统一社会信用代码|社会信用代码|营业执照|组织机构代码|注册号)/.test(b)) return '法人'
  if (/(?:^|[\n\r，,；;。])(?:姓名|性别|出生日期|出生年月|民族)\s*[:：]/.test(raw)) return '自然人'
  if (/(?:申请人|原告|被申请人|被告)[^：:。]{0,10}[:：][\u4e00-\u9fa5A-Za-z0-9（）()·]{2,50}?(?:有限责任公司|股份有限公司|有限公司|合伙企业|合作社|中心|事务所|工作室|经营部|商行|商店|超市|饭店|工厂|厂|公司)(?:[，,。；;]|$)/.test(b)) return '法人'
  // 兜底：首句出现机构特征；先剔除自然人段落里的工作单位 / 职务内容
  const head = (b.split('。')[0] || b).replace(/(?:工作单位|职务|单位名称|单位)\s*[:：][^，,；;。\n]*/g, '')
  return /(?:统一社会信用代码|法定代表人|有限责任公司|有限公司|合伙企业)/.test(head) ? '法人' : '自然人'
}

/**
 * 证件号码抽取：
 *  - 法人 / 非法人组织：优先营业执照上的统一社会信用代码，其次证照号码 / 证件号码，
 *    不取「法定代表人 / 公民身份号码」里的自然人身份证；
 *  - 自然人：优先身份证号，其次证件号码 / 统一社会信用代码；
 *  - 号码后附带的「（1-1）」等括号内容一律去除。
 */
function extractId(block: string, subjectType: string): string {
  const b = String(block || '')
  const code = (re: RegExp): string => {
    const m = re.exec(b)
    return m ? stripParenSuffix(m[1]) : ''
  }
  const credit = () => code(/(?:统一社会信用代码|社会信用代码|信用代码)\s*[:：]?\s*([0-9A-Za-z]{15,20})/)
  if (subjectType === '法人' || subjectType === '非法人组织') {
    return credit()
      || code(/(?:证照号码|证件号码|证件号|营业执照号|注册号|组织机构代码)\s*[:：]?\s*([0-9A-Za-z]{15,20})/)
  }
  return code(/(?:公民)?身份(?:证)?(?:号码|号)?\s*[:：]?\s*([0-9A-Za-z]{15,20})/)
    || code(/(?:证件号码|证件号|身份证号?|身份证号码)\s*[:：]?\s*([0-9A-Za-z]{15,20})/)
    || credit()
}

/** 从完整地址取「XX区/XX县」：目标案管表的住宅地址列只填区县 */
function districtOf(address: string): string {
  const s = String(address || '')
  // 从「安徽省临安市东林区…」中取「东林区」：前缀不能跨过省/市等行政层级
  const m = /([^省市]{2,4}(?:区|县))/.exec(s)
  return m ? m[1] : ''
}

/**
 * 叙述式当事人块解析（调解协议书常见）：
 * 「申请人：柳如烟，女，汉族，1980年7月30日出生，住所地安徽省…，公民身份证号码：342…，联系电话：188…」
 * 姓名紧跟标签后，性别/民族/生日用中文逗号分隔，其余字段各有标签。
 */
async function fillNarrativeParty(block: string, p: Party): Promise<Party> {
  p.subjectType = detectSubjectType(block)
  const org = p.subjectType === '法人' || p.subjectType === '非法人组织'
  // 姓名/名称：标签后到第一个标点或下一个字段标签前；法人名称允许字母/数字/括号，
  // 标签与冒号之间允许「（出卖人）」这类身份说明。
  const rawName = cutAtFieldLabel(grab(block,
    /(?:申请人|被申请人|原告|被告)[一二三四五六七八九十\d]*(?:（[^）]*）)?\s*[:：][ \t]*([^\n，,。；;：:]{2,50})/))
  // 法人/非法人组织：标签后没直接写公司名（例如另起一行「名称：…」）时改取名称字段；
  // 绝不能退到「经营者 / 法定代表人」的姓名，申请人要写公司名称。
  const orgName = cutAtFieldLabel(grab(block,
    /(?:单位名称|名称|字号)\s*[:：][ \t]*([^\n，,。；;：:]{2,50})/))
  const isLabelWord = /^(?:名称|姓名|单位|法人|经营者|法定代表人|负责人)$/.test(rawName)
  p.name = await tok(org ? ((rawName && !isLabelWord) ? rawName : orgName) : rawName, '姓名', 'name')
  p.sex = grab(block, /[，,、\s](男|女)[，,、\s]/)
  p.nation = grab(block, /(?:民族\s*[:：][ \t]*|[，,、\s])([\u4e00-\u9fa5]{1,6}族)(?=[，,、\s]|$)/)
  p.birth = normDate(grab(block, /(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日)\s*出生/)
    || grab(block, /(?:出生(?:日期|年月)?|生日)\s*[:：][ \t]*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{1,2}-\d{1,2})/))
  // 住所地在叙述式里常无冒号且以句号收尾，句号必须一并截断，否则会吃进下一行「法定代表人：…」。
  // 拍照件/OCR 常写成「住安徽省…」而非「住所地：…」，且行末硬换行经 compact 后标签与值粘连、
  // 冒号丢失：地址、证件号、电话三类标签统一放行「标签 + 可选冒号」。
  const rawAddress = cutAtFieldLabel(grab(block, /(?:住所|住址|住)\s*地?\s*[:：]?[ \t]*([^\n，,；;。]{4,120})/))
  p.address = await tok(rawAddress, '住所地', 'address')
  p.district = await tok(districtOf(rawAddress), '住所地', 'address')
  // 法人取营业执照统一社会信用代码并去除号码后的（1-1）；自然人取身份证号
  p.id = await tok(extractId(block, p.subjectType), '证件号码', 'idCard')
  // 多个电话号码只填写第一个
  p.phone = await tok(firstMobile(grab(block, PHONE_LABEL)), '联系电话', 'phone')
  // 法人块里「法定代表人/委托代理人：…男」不是当事人本人的自然人属性
  if (p.subjectType === '法人') { p.sex = ''; p.nation = ''; p.birth = '' }
  return p
}

/** 表格/要素式当事人块解析（字段名：值，逐行） */
async function fillTaggedParty(block: string, p: Party): Promise<Party> {
  p.subjectType = detectSubjectType(block)
  const org = p.subjectType === '法人' || p.subjectType === '非法人组织'
  const nameChinese = cutAtFieldLabel(grab(block, /(?:^|[\n\r，,；;。])姓名\s*[:：][ \t]*([\u4e00-\u9fa5·]{2,20})/))
  const nameOrg = cutAtFieldLabel(grab(block, /(?:单位名称|名称|字号)\s*[:：][ \t]*([^\n，,；;。]{2,50})/))
  // 「原告（法人）/申请人：颍泉区雅格电器经营部」没有「名称：」标签时，
  // 公司名就写在当事人标签后面；法人不能拿经营者/法定代表人的「姓名：」顶替。
  const partyRaw = cutAtFieldLabel(grab(block,
    /(?:原告|申请人|被申请人|被告)[一二三四五六七八九十\d]*(?:（[^）]*）)?\s*[:：]?[ \t]*([^\n，,；;：:]{2,50})/))
  const partyLine = /^(?:名称|姓名|单位|性别|民族|住所|住址|地址|电话)$/.test(partyRaw) ? '' : partyRaw
  // 起诉状切块时「原告（法人）」标签本身被去掉，块首可能就是公司名（后接住所地等标签）
  const leadRaw = cutAtFieldLabel(String(block || '').replace(/^[\s\n\r]+/, '').split(/[，,。；;：:\n\r]/)[0] || '')
  const leadLikeLabel = /^(?:名称|姓名|单位|性别|民族|住所|住址|地址|电话|出生|证件|法定代表|负责人|经营|原告|被告|申请|诉讼|事实)/.test(leadRaw)
  const leadName = !leadLikeLabel && leadRaw.length >= 2 && leadRaw.length <= 40 ? leadRaw : ''
  const rawName = org ? (nameOrg || partyLine || leadName) : (nameChinese || nameOrg || partyLine)
  p.name = await tok(rawName, '姓名', 'name')
  p.sex = grab(block, /性别\s*[:：][ \t]*(男|女)/)
  p.birth = grab(block, /(?:出生(?:日期|年月)?|生日)\s*[:：][ \t]*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{1,2}-\d{1,2})/)
  p.nation = grab(block, /民族\s*[:：][ \t]*([\u4e00-\u9fa5]{1,6})/)
  // 多个电话号码只填写第一个
  p.phone = await tok(firstMobile(grab(block, PHONE_LABEL)), '联系电话', 'phone')
  p.id = await tok(extractId(block, p.subjectType), '证件号码', 'idCard')
  const rawAddress = cutAtFieldLabel(grab(block, /(?:住所地|住址|地址|住所)\s*[:：][ \t]*([^\n]{4,120})/))
  p.address = await tok(rawAddress, '住所地', 'address')
  p.district = await tok(districtOf(rawAddress), '住所地', 'address')
  // 法人块里的法定代表人信息不是当事人本人的自然人属性
  if (p.subjectType === '法人') { p.sex = ''; p.nation = ''; p.birth = '' }
  return p
}

/** 自动选择解析器：块内出现「姓名：」「性别：」等标签用表格式，否则叙述式 */
async function fillParty(block: string, p: Party): Promise<Party> {
  if (/(?:姓名|性别)\s*[:：]/.test(block)) return fillTaggedParty(block, p)
  return fillNarrativeParty(block, p)
}

/** 独立成行的文书标题（Word 常排成「调 解 协 议 书」，比对前先去掉行内空白） */
const DOC_TITLES = [
  '调解笔录', '调解协议书', '司法确认承诺书', '司法确认申请书', '调解告知书',
  '调解收费公示', '收费公示', '保证书', '授权委托书', '调解申请书',
  '自动履行承诺书', '确认调解意愿书', '送达地址确认书', '民事起诉状',
]

/**
 * 定位用于填表的取数章节。
 *
 * 取数口径：合订本（如 sfqd示例.docx）里可能同时含调解笔录、司法确认承诺书、
 * 调解协议书、司法确认申请书等多份文书，**一律以「调解协议书」为准**——
 * 那里的当事人写作「申请人 / 被申请人一、二、三」，与案管表的角色一致；
 * 司法确认申请书把被申请人改写成「申请人一、二、三」，容易把原告/被告搞反。
 *
 * 优先级：调解协议书章节 → 司法确认申请书章节 → 全文。
 * 章节从标题行截到下一个独立文书标题；标题前一行是调解组织名称时一并带上。
 */
function pickSourceDocument(text: string): string {
  const lines = text.split('\n')
  const flat = lines.map((l) => l.replace(/\s+/g, ''))
  const isTitle = (s: string) => DOC_TITLES.includes(s)
  const sectionOf = (title: string): string => {
    const start = flat.findIndex((l) => l === title)
    if (start < 0) return ''
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) {
      if (isTitle(flat[i])) { end = i; break }
    }
    const from = start > 0 && /(?:调解中心|人民调解委员会|调解委员会)/.test(flat[start - 1]) ? start - 1 : start
    return lines.slice(from, end).join('\n').trim()
  }
  return sectionOf('调解协议书') || sectionOf('司法确认申请书') || text
}

/**
 * 要素式起诉状的 docx 表格被拍平后，字段标签与值会粘连成
 * 「姓名：广亮性别：男女出生日期：…民族：汉族工作单位：无…」。
 * 在已知字段标签前补回换行，让按字段名取值的正则重新有边界。
 * 叙述式协议书没有这类标签，不走这一步，避免破坏其段落结构。
 */
const TAGGED_FIELD = /(工作单位|姓名|性别|出生日期|出生年月|生日|民族|职务|联系电话|手机号码|电话|住所地|住址|地址|证件类型|证件号码|公民身份号码|身份证号码|收件人|单位|代理权限|标的总额|约定期限|贷款人|借款人|担保人|案由|案号|调号)\s*[:：]/g
function insertFieldBreaks(text: string): string {
  return text.replace(TAGGED_FIELD, (_m, label: string) => `\n${label}：`)
}

/**
 * PDF 文本层会把一行拆成多个片段并按基线重组，常出现
 * 「公 民 身 份 证 号 码 ：」「1980 年 7 月 30 日」和句中换行。
 * 抽取前去掉所有空白（中文文书没有语义空格），让字段正则统一命中；
 * 段落/当事人边界仍由「申请人：」等标签切分，不依赖换行。
 */
function compactForRules(text: string): string {
  return String(text || '').replace(/\s+/g, '')
}

/**
 * 从原文抽取字段。文本形态由 ingestFile 提供：
 *  - 要素式起诉状：docx 表格拍平成「字段名：值」多行文本；
 *  - 调解协议书：叙述段落，当事人用「申请人：…」「被申请人一：…」开头；
 *  - 多文书合订本：优先取「司法确认申请书」章节。
 */
export async function extractFieldsByRules(rawText: string): Promise<CaseFields> {
  // 合订本以「调解协议书」章节为取数源；单份文书原样使用
  const cleanRaw = String(rawText || '').replace(/\r/g, '')
  const source = pickSourceDocument(cleanRaw)
  // 标的额需要同时参考全文（起诉状章节的「标的总额」可能不在协议书章节内）
  const fullText = compactForRules(cleanRaw)
  let text = compactForRules(source)
  // 要素式起诉状：表格拍平造成字段粘连，按标签补回边界（叙述式协议书不受影响）
  if (/(?:姓名|性别)\s*[:：]/.test(text)) text = insertFieldBreaks(text)
  const f: CaseFields = {
    caseType: '',
    plaintiff: emptyParty(),
    plaintiffs: [emptyParty()],
    defendants: [emptyParty()],
    agent: { name: '', org: '', phone: '' },
    agents: [],
    claims: {
      principal: 0, interest: 0, total: 0, subjectAmount: 0, lawyerFee: 0,
      loanDate: '', dueDate: '', rateTable: '', rateText: '',
    },
    agreement: emptyAgreement(),
    startNo: 1,
  }

  // 案由：优先显式「案由：」，其次「（XX纠纷）」标题，最后叙述式「XX纠纷一案」
  f.caseType = grab(text, /(?:案由\s*[:：][ \t]*)([^\n]{2,30})/)
    || grab(text, /（\s*([^）\n]{2,20}纠纷)\s*）/)
    || grab(text, /([\u4e00-\u9fa5]{2,20}纠纷)\s*一案/)
  // 叙述式案由可能带上前置人名/案号（如「张果老民间借贷纠纷」「…18782044号民间借贷纠纷」），
  // 取「纠纷」前连续的中文但以常见案由词收尾，剥掉前面的人名或编号。
  if (f.caseType) {
    f.caseType = f.caseType.replace(/^\d*号/, '')
    const m = /(民间借贷|买卖合同|借款合同|租赁合同|劳务合同|服务合同|离婚|继承|赡养|抚养|交通事故|侵权责任|不当得利|劳动争议|建设工程|房屋买卖|金融借款|保证合同|追偿权)(纠纷)/.exec(f.caseType)
    if (m) f.caseType = m[1] + m[2]
  }

  // 是否叙述式（调解协议书）：出现「申请人N（身份）：姓名，…」或「被申请人N（身份）：」
  const narrative = /(?:申请人|原告)[一二三四五六七八九十\d]*(?:（[^）]*）)?\s*[:：][ \t]*[\u4e00-\u9fa5·A-Za-z0-9（）()]{2,40}\s*[，,]/.test(text)
    || /(?:被申请人|被告)[一二三四五六七八九十\d]+(?:（[^）]*）)?\s*[:：]/.test(text)

  // 当事人块切分：所有「申请人/原告」「被申请人/被告（序号）（身份）」标签的位置
  const partyHead = /(?:原告|申请人|被申请人|被告)[一二三四五六七八九十\d]*(?:（[^）]*）)?\s*[:：]/g
  const heads: Array<{ label: string; start: number }> = []
  let hm: RegExpExecArray | null
  while ((hm = partyHead.exec(text)) !== null) {
    heads.push({ label: hm[0], start: hm.index })
  }

  const blockOf = (i: number): string => {
    const start = heads[i].start
    const end = i + 1 < heads.length ? heads[i + 1].start : text.length
    const block = text.slice(start, end)
    // 叙述式协议书的「委托诉讼代理人」常紧随申请人段，且下一个当事人标签在它之后：
    // 不截断会把代理人的单位/电话串进申请人的字段（拍照件尤其明显）
    const agentCut = block.search(/(?:委托诉讼代理人|委托代理人|代理人)[一二三四五六七八九十\d]*\s*[:：]/)
    return agentCut > 0 ? block.slice(0, agentCut) : block
  }

  if (narrative && heads.length) {
    // 当事人归属：
    //  - 无序号「申请人/原告」→ 申请人
    //  - 带序号「申请人N」：文中另有「被申请人/被告」标签时是真·多申请人；
    //    只有申请人标签时（司法确认申请书）沿用旧约定，申请人N 实为被告
    //  - 「被申请人N / 被告N」→ 被申请人，按序号占位
    const hasDefLabel = /被申请人|被告/.test(text)
    const plaintiffs: Party[] = []
    const defs: Party[] = []
    const putAt = (arr: Party[], slot: number, p: Party) => {
      while (arr.length <= slot) arr.push(emptyParty())
      arr[slot] = p
    }
    for (let i = 0; i < heads.length; i++) {
      const label = heads[i].label
      const block = blockOf(i)
      const numMatch = /[一二三四五六七八九十\d]+/.exec(label)
      const idx = numMatch ? cnNumToInt(numMatch[0]) : 0
      const isDefLabel = /被申请人|被告/.test(label)
      const party = await fillNarrativeParty(block, emptyParty())
      // 落款处「申请人： 申请人：」没有当事人信息，不能当成一个当事人
      const hasInfo = !!(party.name && (party.sex || party.id || party.phone || party.address))
      if (!hasInfo) continue
      const asPlaintiff = !isDefLabel && (!idx || hasDefLabel)
      if (asPlaintiff) putAt(plaintiffs, idx > 0 ? idx - 1 : plaintiffs.length, party)
      else putAt(defs, idx > 0 ? idx - 1 : defs.length, party)
    }
    if (plaintiffs.length) {
      f.plaintiffs = plaintiffs
      f.plaintiff = plaintiffs[0]
    }
    if (defs.length) f.defendants = defs
    // 去掉尾部空被申请人
    while (f.defendants.length > 1 && !f.defendants[f.defendants.length - 1].name) f.defendants.pop()
  } else {
    // 要素式起诉状
    const plaintiffBlock = grab(text, /(?:原告|申请人)(?:（[^）]*）)?\s*[:：]?([\s\S]*?)(?=被告|被申请人|委托诉讼代理人|$)/i)
    let defendantText = grab(text, /(?:被告|被申请人)(?:（[^）]*）)?\s*[:：]?([\s\S]*?)(?=诉讼请求|事实与理由|此致|$)/i)
    if (!defendantText) defendantText = text

    f.plaintiff = await fillTaggedParty(plaintiffBlock || text, f.plaintiff)
    f.plaintiffs = [f.plaintiff]

    const defHeads = grabAll(defendantText, /(?:被告|被申请人)\s*(\d+)?\s*[:：]/)
    if (defHeads.length > 1) {
      const chunks = defendantText.split(/(?=(?:被告|被申请人)\s*\d*\s*[:：])/).filter((s) => s.trim())
      const list: Party[] = []
      for (const ch of chunks) {
        if (!/(?:被告|被申请人)/.test(ch)) continue
        list.push(await fillTaggedParty(ch, emptyParty()))
      }
      if (list.length) f.defendants = list
    } else {
      f.defendants = [await fillTaggedParty(defendantText, f.defendants[0])]
    }
  }

  // 代理人：委托诉讼代理人区块可含多人（律师 / 基层法律服务工作者 / 近亲属）
  // 捕获组要包含「委托代理人：」标签本身，否则叙述式协议书里姓名只能紧跟标签取
  const agentText = grab(text, /((?:委托诉讼代理人|委托代理人|代理人)[一二三四五六七八九十\d]*\s*[:：]?[\s\S]*?)(?=被告|被申请人|诉讼请求|事实与理由|此致|$)/i)
  if (agentText) {
    const headsAgent = [...agentText.matchAll(/(?:委托诉讼代理人|委托代理人|代理人)[一二三四五六七八九十\d]*\s*[:：]/g)]
    const blocks: string[] = []
    if (headsAgent.length > 1) {
      for (let i = 0; i < headsAgent.length; i++) {
        const s = headsAgent[i].index || 0
        const e = i + 1 < headsAgent.length ? (headsAgent[i + 1].index || agentText.length) : agentText.length
        blocks.push(agentText.slice(s, e))
      }
    } else {
      blocks.push(agentText)
    }
    const agents = []
    for (const b of blocks) {
      const name = await tok(grab(b, /姓名\s*[:：][ \t]*([\u4e00-\u9fa5·]{2,20})/)
        || grab(b, /(?:委托诉讼代理人|委托代理人|代理人)[一二三四五六七八九十\d]*\s*[:：][ \t]*([\u4e00-\u9fa5·]{2,20})/), '姓名', 'name')
      // 有「单位：」标签走标签值；叙述式拍照件写「刘航，安徽弘大律师事务所律师。」，
      // 无标签时直接抓完整机构名，避免从「律师事务所」后截出「律师。」当单位
      const orgRaw = grab(b, /(?:单位|所在机构|执业机构)\s*[:：][ \t]*([^\n，,；;。]{2,60})/)
        || grab(b, /([\u4e00-\u9fa5]{2,30}(?:律师事务所|法律服务所))/)
      const org = orgRaw.replace(/(?:律师|基层法律服务工作者|法律工作者)\s*[。.；;]?$/, '').trim()
      const phone = await tok(grab(b, /(?:联系电话|电话)\s*[:：][ \t]*(1[3-9]\d{9})/), '联系电话', 'phone')
      const cert = grab(b, /(?:执业证号|律师执业证号)\s*[:：][ \t]*([0-9A-Za-z]{6,30})/)
      const role = /律师/.test(b) ? '律师' : /基层法律服务/.test(b) ? '基层法律服务工作者' : ''
      if (!name && !org) continue
      agents.push({ name, org, phone, role, cert, address: '', id: '' })
    }
    if (agents.length) {
      f.agents = agents
      f.agent = { name: agents[0].name, org: agents[0].org, phone: agents[0].phone }
    }
  }

  // 诉请金额与利息
  const totalRaw = grab(text, /标的(?:总)?额\s*[:：]?[ \t]*([\d,，.]+)\s*元?/)
    || grab(text, /(?:合计|共计)\s*([\d,，.]+)\s*元/)
    // 叙述式协议书常写「本息合计人民币318000元」「合计人民币250000元」
    || grab(text, /本息合计人民币([\d,，.]+)\s*元/)
    || grab(text, /(?:合计|共计)\s*人民币\s*([\d,，.]+)\s*元/)
    || grab(text, /(?:合同)?总价款为人民币([\d,，.]+)\s*元/)
  f.claims.total = amount(totalRaw)
  // 案管表标的额：起诉状「标的总额 / 标的额」与调解协议「共计 / 合计」中取最高值，
  // 合订本或单份协议书都以全文为准（例如 标的总额9350 vs 协议共计445000 → 445000）
  const amountCandidates: number[] = []
  for (const re of [
    /标的(?:总)?额\s*[:：]?\s*(?:人民币)?\s*([\d,，.]+)\s*元/g,
    /(?:本息合计|合计|共计)\s*(?:人民币)?\s*([\d,，.]+)\s*元/g,
  ]) {
    for (const m of fullText.matchAll(re)) {
      const n = amount(m[1])
      if (n > 0) amountCandidates.push(n)
    }
  }
  const principalRaw = grab(text, /(?:尚欠|借款)?本金\s*([\d,，.]+)\s*元/)
    || grab(text, /借款本金\s*([\d,，.]+)\s*元/)
    // 买卖类协议无「本金」字样时，以「尚欠…合计人民币N元」作争议本金
    // 买卖/货款类协议写「欠…货款24000元」，既无「本金」也无「合计人民币」，
    // 且后面还跟着「支付…货款2000元」等分期金额：只在上述口径全落空时取「欠」后第一个金额
    || grab(text, /(?:尚欠|欠)[^。；]{0,40}?([\d,，.]+)\s*元/)
  f.claims.principal = amount(principalRaw)
  // 协议按申请人分项列本金时，以「借款本金合计人民币N元」为全案本金
  const principalTotal = amount(grab(text, /(?:借款)?本金合计人民币([\d,，.]+)\s*元/))
  if (principalTotal) f.claims.principal = principalTotal
  const interestRaw = grab(text, /(?:欠?利息|利息)\s*([\d,，.]+)\s*元/)
  f.claims.interest = amount(interestRaw)
  // 分项列出「利息12000元…利息6000元」时求和，避免标的额只算第一位申请人
  const interestParts = grabAll(text, /利息\s*([\d,，.]+)\s*元/)
  if (interestParts.length > 1) f.claims.interest = interestParts.reduce((s, v) => s + amount(v), 0)
  f.claims.lawyerFee = amount(grab(text, /律师费(?:用)?\s*([\d,，.]+)\s*元/))
  if (!f.claims.total && f.claims.principal) f.claims.total = f.claims.principal + f.claims.interest
  // 有「标的总额 / 共计 / 合计」时只在它们之间取最高；完全没有时才退回标的总额 / 本息合计
  const explicitTotal = amountCandidates.length ? Math.max(...amountCandidates) : 0
  f.claims.subjectAmount = explicitTotal > 0
    ? Math.max(explicitTotal, f.claims.total || 0)
    : (f.claims.total || (f.claims.principal || 0) + (f.claims.interest || 0))

  // 日期与利率
  f.claims.loanDate = normDate(grab(text, /(?:借款日期|出借日期|借款时间)\s*[:：][ \t]*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{1,2}-\d{1,2})/))
  f.claims.dueDate = normDate(grab(text, /(?:约定期限|还款期限|到期日)\s*[:：][ \t]*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{1,2}-\d{1,2})/))
  f.claims.rateTable = grab(text, /利率\s*☑?\s*([^（(\n]{1,20})/)
  f.claims.rateText = grab(text, /(约定(?:月|年)利率[^\n；;，,]{0,30})/)

  // ---- 调解协议书要素：调号 / 机构 / 调解员 / 履行与效力条款 ----
  const a = f.agreement
  // 案号：docx 常用半角「(2026)调…号」，拍照件 OCR 常是全角「（2026）调…号」，统一成半角
  const noRaw = grab(source, /([(（]\d{4}[)）]\s*调\s*\d+\s*号)/)
  a.no = normDate(noRaw.replace(/^（/, '(').replace(/）/, ')'))
  // 调解组织：抬头里独占一行、以「调解中心/人民调解委员会」结尾的机构名
  // （行内可能混入排版残留，先从行里截出机构名，再排除「本/该/上述…审查」这类叙述句）
  const headLines = source.split(/\r?\n/).slice(0, 20).map((s) => s.trim()).filter(Boolean)
  const orgLine = headLines.find((l) => /(?:人民调解委员会|调解中心|调解委员会)/.test(l)
    && !/上述|经本|本调解|协议|审查|予以确认|申请|达成/.test(l))
  a.org = orgLine
    ? (grab(orgLine, /([\u4e00-\u9fa5]{4,30}(?:人民调解委员会|调解中心|调解委员会))/) || '')
    : ''
  // 法院：先抓「…人民法院」，再去掉「接受/委派/由…」这类前缀动词
  const courtRaw = grab(text, /([\u4e00-\u9fa5]{2,18}人民法院)/)
  a.court = courtRaw.replace(/^.*?(?:接受|委派|委托|指定|由|经|向|至)/, '')
  // 起诉状说明里的「向人民法院提交材料」会被截成「人民法院」，不是法院名称
  if (!/[\u4e00-\u9fa5]{2,}人民法院/.test(a.court)) a.court = ''
  a.mediator = grab(text, /指定调解员\s*([\u4e00-\u9fa5·]{2,4}?)(?=进行|主持|调解)/)
    || grab(text, /调解员\s*[:：][ \t]*([\u4e00-\u9fa5·]{2,4})/)
  a.source = /委派/.test(text) ? '委派' : /委托/.test(text) ? '委托' : /申请/.test(text) ? '当事人申请' : ''
  a.judicial = /司法确认/.test(text) ? '是' : ''
  a.judicialDays = /三十日|30\s*日/.test(text) ? 30 : 0
  a.result = /未达成/.test(text) ? '未达成'
    : /部分达成/.test(text) ? '部分达成'
      : /自愿达成|达成调解协议|达成协议/.test(text) ? '达成协议' : ''

  // 分期履行明细：抓「于YYYY年M月D日前支付…N元」，首期/末期分别落到履行起止与首末金额
  const stints = [...text.matchAll(/于(\d{4}年\d{1,2}月\d{1,2}日)前[^；;。]{0,60}?([\d,，]{2,})元/g)]
  if (stints.length) {
    a.installments = stints.length
    a.firstDate = normDate(stints[0][1])
    a.firstAmount = amount(stints[0][2])
    const last = stints[stints.length - 1]
    a.lastDate = normDate(last[1])
    a.lastAmount = amount(last[2])
    a.perfStart = a.firstDate
    a.perfEnd = a.lastDate
    a.perfMode = stints.length > 1 ? '分期履行' : '一次性履行'
  } else if (/一次性(?:支付|付清|履行|偿还)/.test(text)) {
    a.perfMode = '一次性履行'
  }

  // 条款类文本按整句脱敏：字段内存里仍是 token，导出时统一还原
  a.breach = await tok(grab(text, /([^。；]{0,24}(?:任意一期|任一期)[^。；]{0,220})/)
    .replace(/^[一二三四五六七八九十\d]+[、.．]\s*/, ''), '备注', 'text')
  a.waiver = await tok(grab(text, /(自愿放弃[^。；]{0,120})/), '备注', 'text')
  a.effect = await tok(grab(text, /(自[^。；]{0,40}生效)/), '备注', 'text')
  // 签订日期取落款区（最后一段）里的完整日期
  a.signDate = normDate(grab(text.slice(-260), /(\d{4}年\d{1,2}月\d{1,2}日)/))

  // 数组字段兜底：至少保留一条，避免下游按索引取值越界
  if (!f.plaintiffs.length) f.plaintiffs = [f.plaintiff]
  if (!f.agents.length) f.agents = [f.agent]

  return f
}
