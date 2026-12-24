/** 调解要素采集 TXT：两页共用的文件名、字段顺序与分段格式 */

export const ELEMENT_TXT_BASE = '调解要素采集'
export const ELEMENT_SECTION_TITLE = '【从起诉状中获取（部分可留空）】'

export const COMMON_HEAD = [
  '机构1名称', '机构2名称', '机构3名称', '机构4名称',
  '案号', '案由', '年份', '地点', '调解员', '记录员',
]

export const MONEY_FIELDS = [
  '标的总额', '时间节点', '执行时间', '分期', '首期', '尾期',
  '每期还款', '每月还款日', '还款期限', '首期时间', '尾期时间', '调解费',
]

export const NARRATIVE_FIELDS = [
  '原告与被告关系', '交付方式', '催要经过', '证据清单', '事实和理由',
  '诉讼请求和依据', '利息计算方式', '达成意见', '其他',
]

export const PERSON_FIELDS = [
  '姓名', '性别', '民族', '出生', '地址', '身份证', '手机号',
  '送达地址', '收件人', '送达电话',
]

export const BUSINESS_FIELDS = [
  '姓名', '地址', '信用代码', '手机号', '送达地址', '收件人', '送达电话',
]

export const OPERATOR_FIELDS = [
  '姓名', '性别', '民族', '出生', '地址', '身份证', '手机号',
]

/** 按空行分段拼接各区块；每个区块为若干行（可自带分段标题） */
export function joinElementSections(sections: string[][]): string {
  return sections
    .filter((section) => section.length > 0)
    .map((section) => section.join('\r\n'))
    .join('\r\n\r\n')
}

/** 某一组字段是否至少填写了一项 */
function hasValue(values: Record<string, string>, labels: string[]): boolean {
  return labels.some((label) => String(values[label] ?? '').trim())
}

function labelsWithPrefix(values: Record<string, string>, pattern: RegExp): string[] {
  return Object.keys(values)
    .filter((label) => pattern.test(label))
    .sort((a, b) => (Number(a.replace(/\D/g, '')) || 0) - (Number(b.replace(/\D/g, '')) || 0))
}

/** 按《调解要素采集.txt》槽位导出：未填写的人员整块不写，法人与代理人紧密相连不插空行 */
export function buildElementTemplate(values: Record<string, string>): string {
  const seen = new Set<string>()
  const line = (label: string): string => {
    seen.add(label)
    const clean = String(values[label] ?? '').replace(/\r\n?/g, '\n').trim()
    return `${label}：${clean}`
  }
  const block = (labels: string[]): string[] => (hasValue(values, labels) ? labels.map(line) : [])
  const personBlock = (prefix: string, fields: string[]): string[] =>
    block(fields.map((suffix) => `${prefix}${suffix}`))

  const sections: string[][] = [
    COMMON_HEAD.map(line),
    personBlock('申请人1', PERSON_FIELDS),
    [...personBlock('申请人2', BUSINESS_FIELDS), ...personBlock('经营者1', OPERATOR_FIELDS)],
    personBlock('申请人3', BUSINESS_FIELDS),
  ]

  // 法人与代理人同属一个区块，中间不留空行；代理人按序号展开，支持原、被告各自多位律师
  const legalLabels = labelsWithPrefix(values, /^法人\d+姓名$/).filter((label) => hasValue(values, [label]))
  const agentNums = [...new Set(
    Object.keys(values)
      .map((label) => /^代理人(\d+)(?:姓名|单位|归属)$/.exec(label)?.[1])
      .filter((n): n is string => Boolean(n))
      .map(Number),
  )].sort((a, b) => a - b)
  const auxLabels = [
    ...legalLabels,
    ...agentNums.flatMap((n) => [`代理人${n}姓名`, `代理人${n}单位`, `代理人${n}归属`]),
  ]
  sections.push(block(auxLabels))

  sections.push(
    personBlock('被申请人1', PERSON_FIELDS),
    personBlock('被申请人2', PERSON_FIELDS),
    MONEY_FIELDS.map(line),
    [ELEMENT_SECTION_TITLE, ...NARRATIVE_FIELDS.map(line)],
  )

  // 超出固定槽位的人员/字段按归属分组追加到末尾，同样跳过空组
  const extras = Object.keys(values).filter((label) => !seen.has(label) && String(values[label] ?? '').trim())
  const groups = new Map<string, string[]>()
  for (const label of extras) {
    const group = /^(申请人|被申请人|经营者|法人|代理人)\d+/.exec(label)?.[0] || '其他字段'
    const arr = groups.get(group) ?? []
    arr.push(label)
    groups.set(group, arr)
  }
  for (const arr of groups.values()) sections.push(arr.map(line))
  return joinElementSections(sections)
}
