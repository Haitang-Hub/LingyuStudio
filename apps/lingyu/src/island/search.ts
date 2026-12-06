/**
 * 根目录快速查找（移植自旧 main/indexer.js 的打分与分类过滤；扫描走 Rust index_scan）
 */
import * as mask from '@lingyu/mask-core'
import type { IndexEntry } from '@lingyu/shared'

const VALID_CATEGORIES = new Set(['all', 'doc', 'sheet', 'image', 'text', 'other'])

interface SearchStats {
  root: string
  count: number
  scanning: boolean
}

function emptyCounts() {
  return { all: 0, doc: 0, sheet: 0, image: 0, text: 0, other: 0 }
}

/** 关键词相关性打分；任一 token 未命中返回 null（该文件不参与结果） */
function scoreEntry(it: IndexEntry, tokens: string[]): number | null {
  const name = (it.n || '').toLowerCase()
  const rel = (it.p || '').toLowerCase()
  let score = 0
  for (const t of tokens) {
    const ni = name.indexOf(t)
    if (ni >= 0) score += 100 - Math.min(ni, 20) + (ni === 0 ? 40 : 0)
    else if (rel.includes(t)) score += 30
    else if (isSubsequence(t, name)) score += 18
    else return null
  }
  return score + Math.min((it.m || 0) / 1e12, 1.8) // 近期修改轻微加权
}

function isSubsequence(q: string, s: string): boolean {
  let i = 0
  for (const ch of s) {
    if (ch === q[i]) i++
    if (i === q.length) return true
  }
  return q.length === 0
}

export interface SearchResult {
  items: IndexEntry[]
  total: number
  root: string
  counts: ReturnType<typeof emptyCounts>
  category: string
}

/**
 * 快速查找（支持类别筛选）。每次查询现扫根目录（Rust 侧 ≤20000 条，通常数十毫秒）。
 * @param q 关键词，空串表示「最近修改」
 * @param limit 返回条数上限
 * @param category 类别过滤 all/doc/sheet/image/text/other
 */
export async function searchQuery(root: string, q: string, limit = 50, category = 'all'): Promise<SearchResult> {
  const query = (q || '').trim().toLowerCase()
  const cat = VALID_CATEGORIES.has(category) ? category : 'all'
  const lim = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : 50
  const counts = emptyCounts()
  if (!root) return { items: [], total: 0, root: '', counts, category: cat }

  const scan = await mask.indexScan(root)
  const tokens = query ? query.split(/\s+/) : null
  const matched: [number, IndexEntry][] = []
  for (const it of scan.entries) {
    // 空查询按修改时间排序（最近修改），有关键词时按相关性打分
    const score = tokens ? scoreEntry(it, tokens) : (it.m || 0)
    if (score === null) continue
    const c = mask.categoryOf(it.e)
    counts.all++
    counts[c as keyof typeof counts] = (counts as any)[c] + 1
    // 先统计全部分类，再做类别过滤：切换类别时 counts 保持稳定
    if (cat !== 'all' && c !== cat) continue
    matched.push([score, it])
  }
  matched.sort((a, b) => b[0] - a[0])
  return {
    items: matched.slice(0, lim).map(([, it]) => it),
    total: matched.length,
    root,
    counts,
    category: cat,
  }
}

export async function indexStats(root: string): Promise<SearchStats> {
  if (!root) return { root: '', count: 0, scanning: false }
  const scan = await mask.indexScan(root).catch(() => null)
  return { root, count: scan ? scan.entries.length : 0, scanning: false }
}
