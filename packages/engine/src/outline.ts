/**
 * 文档目录识别：优先使用 PDF 书签，缺失时从页面文本 + 版式推断标题。
 *
 * 版式信息来自 PDF 文本层（字号、居中位置），用来区分「视觉上的大标题」
 * 和「只有序号的正文条款」。纯文本页没有版式信息时退回更保守的文本规则。
 */
import type { DocOutlineItem, DocPage, DocTextItem } from '@lingyu/shared'

const HEADING_PATTERNS: RegExp[] = [
  /^第[一二三四五六七八九十百零〇\d]+[章节篇部]/,
  /^[一二三四五六七八九十百]+[、．.]/,
  /^（[一二三四五六七八九十]+）/,
  /^\d+[、．]\s*\S/,
  /^\d+\.\s+\S/,
  /^附录[：:\s]/,
]

const TAIL_TITLES = /(目录|摘要|结论|参考文献|致谢|引言|前言)$/

/** 识别用的标题长度上限；侧栏展示仍截到 TITLE_DISPLAY_MAX，避免长标题撑破布局 */
const HEADING_MAX = 40
const TITLE_DISPLAY_MAX = 28

/** 屏蔽后标题里会插入〔姓名·763751〕这类编码，判断正文语气时先剔除，避免误判为长数字 */
const CODE_TAG = /〔[^〕]*〕/g
/** 中文序号开头，如「一、」「二．」 */
const CLAUSE_NUM = /^[一二三四五六七八九十百]+[、．.]/
/** 条款常见的陈述语气（标题一般是名词短语，不会用这些谓语） */
const CLAUSE_SENTENCE = /认为|可以|应当|根据|如有|如果|没有|同意|必须|不得|已经|进行|提出/

const BAD_END = /[。！？!?；;，,：:、]$/
const BAD_MID = /[：:，,；;]/

function normalize(line: string): string {
  return line.replace(/\s+/g, ' ').trim()
}

function cleanProbe(line: string): string {
  return line.replace(CODE_TAG, '').trim()
}

function headingLevel(line: string): number {
  if (/^（[一二三四五六七八九十\d]+）/.test(line)) return 2
  if (/^\d+[．.、]/.test(line)) return 2
  return 1
}

/**
 * 中文序号后若跟着并列成分（「一、A、B、C」）或整句过长，就是枚举条款而非章节标题。
 * 调解笔录 / 协议里的「一、被申请人林东、萧潇、张果老…」正是这种情况。
 */
function isEnumerationClause(line: string, probe: string): boolean {
  if (!CLAUSE_NUM.test(line)) return false
  const body = probe.replace(CLAUSE_NUM, '')
  return (body.match(/、/g)?.length ?? 0) > 0 || probe.length > 24 || CLAUSE_SENTENCE.test(body)
}

function looksLikeHeading(raw: string): boolean {
  const line = normalize(raw)
  const probe = cleanProbe(line)
  if (!probe || probe.length > HEADING_MAX) return false
  // 标题不应以句读收尾，也不应带冒号；含逗号的整句基本都是正文。
  if (BAD_END.test(probe) || BAD_MID.test(probe)) return false
  // 年份 / 长数字多为正文叙述（金额、日期、账号），不是标题；编码标签已剔除
  if (/\d{4}年|[\d,]{5,}/.test(probe)) return false
  if (isEnumerationClause(line, probe)) return false
  return HEADING_PATTERNS.some((r) => r.test(line)) || TAIL_TITLES.test(probe)
}

/** 落在某一行字符区间内的文本片段 */
function itemsOfLine(items: DocTextItem[] | undefined, lineStart: number, line: string): DocTextItem[] {
  if (!items?.length) return []
  const lineEnd = lineStart + line.length
  return items.filter((it) => it.start >= lineStart && it.start < lineEnd)
}

/**
 * 版式上的大标题：居中或字号明显大于正文，各页都可识别。
 * 这样封面「调解笔录」、分节标题「调解协议书」及大字号「保证书」都能进目录，
 * 而两端对齐的机构名落款、日期和正文条款不会被误认。
 */
function looksLikeVisualTitle(
  line: string,
  lineIndex: number,
  pageIndex: number,
  items: DocTextItem[] | undefined,
  lineStart: number,
): boolean {
  if (lineIndex > 8) return false
  const clean = cleanProbe(line)
  if (!clean || clean.length < 2 || clean.length > 30) return false
  if (BAD_END.test(clean) || BAD_MID.test(clean)) return false
  if (CLAUSE_NUM.test(clean) || HEADING_PATTERNS.some((r) => r.test(clean))) return false
  if (/\d/.test(clean)) return false

  if (!items?.length) {
    // 纯文本页没有版式信息：只保留首页开头两三行的短标题，避免虚拟分页误判
    return pageIndex === 0 && lineIndex <= 2 && clean.length <= 20
  }
  const own = itemsOfLine(items, lineStart, line)
  if (!own.length) return false
  const center = own.reduce((sum, it) => sum + it.x + it.width / 2, 0) / own.length
  const width = own.reduce((sum, it) => sum + it.width, 0)
  const height = own.reduce((sum, it) => sum + it.height, 0) / own.length
  const avg = items.reduce((sum, it) => sum + it.height, 0) / items.length
  // 两端对齐的正文整行中心也在 0.5，必须再限制行宽，避免把正文当作标题
  const centered = Math.abs(center - 0.5) <= 0.14 && width <= 0.7
  // 两端对齐的大字号机构名是落款/页眉（如协议书前的调解中心），不是分节标题
  if (!centered && /(调解中心|人民法院|有限公司|协会)/.test(clean)) return false
  const larger = avg > 0 && height >= avg * 1.2
  return centered || larger
}

/** 页内相对位置：PDF 页优先用文本片段真实 y 坐标，文本页用行序估算 */
function lineTop(
  lineIndex: number,
  totalLines: number,
  items: DocTextItem[] | undefined,
  lineStart: number,
  line: string,
): number {
  const own = itemsOfLine(items, lineStart, line)
  if (own.length) return Math.max(0, Math.min(1, Math.min(...own.map((it) => it.y))))
  return Math.max(0, Math.min(1, lineIndex / Math.max(1, totalLines - 1)))
}

/** 从页面文本推断目录；用于没有 PDF 书签的 Word / PDF 文档。 */
export function inferOutline(pages: DocPage[]): DocOutlineItem[] {
  const result: DocOutlineItem[] = []
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex]
    const rawLines = (page?.text ?? '').split('\n')
    const seen = new Set<string>()
    let offset = 0
    rawLines.forEach((raw, lineIndex) => {
      const line = normalize(raw)
      const lineStart = offset
      offset += raw.length + 1
      if (!line || result.length >= 120) return
      const titleHit = looksLikeVisualTitle(line, lineIndex, pageIndex, page?.textItems, lineStart)
      const headingHit = !titleHit && looksLikeHeading(line)
      if (!titleHit && !headingHit) return
      // 同一行可能被版式与文本规则同时命中，只保留一条
      if (seen.has(line)) return
      seen.add(line)
      result.push({
        id: `ol-${result.length}`,
        title: line.length > TITLE_DISPLAY_MAX
          ? `${line.slice(0, TITLE_DISPLAY_MAX - 1)}…`
          : line,
        pageIndex,
        top: lineTop(lineIndex, rawLines.length, page?.textItems, lineStart, line),
        level: titleHit ? 1 : headingLevel(line),
      })
    })
  }
  return result
}
