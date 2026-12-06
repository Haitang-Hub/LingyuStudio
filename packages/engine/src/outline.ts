/**
 * 文档目录识别：优先使用 PDF 书签，缺失时从页面文本推断标题。
 */
import type { DocOutlineItem, DocPage } from '@lingyu/shared'

const HEADING_PATTERNS: RegExp[] = [
  /^第[一二三四五六七八九十百零〇\d]+[章节篇部]/,
  /^[一二三四五六七八九十百]+[、．.]/,
  /^（[一二三四五六七八九十\d]+）/,
  /^\d+[．.、]\s*\S/,
  /^附录[：:\s]/,
]

const TAIL_TITLES = /(目录|摘要|结论|参考文献|致谢|引言|前言)$/

/** 识别用的标题长度上限；侧栏展示仍截到 TITLE_DISPLAY_MAX，避免长标题撑破布局 */
const HEADING_MAX = 64
const TITLE_DISPLAY_MAX = 28

/** 屏蔽后标题里会插入〔姓名·763751〕这类编码，判断正文语气时先剔除，避免误判为长数字 */
const CODE_TAG = /〔[^〕]*〕/g

function normalize(line: string): string {
  return line.replace(/\s+/g, ' ').trim()
}

function headingLevel(line: string): number {
  if (/^（[一二三四五六七八九十\d]+）/.test(line)) return 2
  if (/^\d+[．.、]/.test(line)) return 2
  return 1
}

function looksLikeHeading(raw: string): boolean {
  const line = normalize(raw)
  const probe = line.replace(CODE_TAG, '').trim()
  if (!probe || probe.length > HEADING_MAX) return false
  // 标题不应以句读收尾，也不应带冒号；含逗号的整句基本都是正文
  if (/[。！？!?；;，,：:]$/.test(probe)) return false
  if (probe.includes('：') || probe.includes(':') || probe.includes('，') || probe.includes(',')) return false
  // 年份 / 长数字多为正文叙述（金额、日期、账号），不是标题；编码标签已剔除
  if (/\d{4}年|[\d,]{5,}/.test(probe)) return false
  return HEADING_PATTERNS.some((r) => r.test(line)) || TAIL_TITLES.test(probe)
}

/** 从页面文本推断目录；用于没有 PDF 书签的 Word / PDF 文档。 */
export function inferOutline(pages: DocPage[]): DocOutlineItem[] {
  const result: DocOutlineItem[] = []
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const lines = (pages[pageIndex]?.text ?? '').split('\n').map(normalize).filter(Boolean)
    lines.forEach((line, lineIndex) => {
      if (result.length >= 120 || !looksLikeHeading(line)) return
      result.push({
        id: `ol-${result.length}`,
        title: line.length > TITLE_DISPLAY_MAX
          ? `${line.slice(0, TITLE_DISPLAY_MAX - 1)}…`
          : line,
        pageIndex,
        top: Math.max(0, Math.min(1, lineIndex / Math.max(1, lines.length - 1))),
        level: headingLevel(line),
      })
    })
  }
  return result
}
