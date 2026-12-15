/**
 * 工作室文档处理（检测/屏蔽/还原）——接线 @lingyu/mask-core
 *  - Store 单例：设置/映射库经 Rust 命令落盘（DPAPI），与灵动岛面板共享同一份配置
 *  - 屏蔽：docx 走 maskFile（文本替换，保留〔编码〕可还原）；pdf 走 redactPdfFile（不可逆涂黑）
 *  - 工作副本只落在应用默认目录（%APPDATA%/com.lingyu.app/work），不写用户文档目录；
 *    同一文档固定一份、原地覆盖，切换/放弃时由 store 统一清理，最终文件由下载对话框另存
 */
import { emit } from '@tauri-apps/api/event'
import {
  Store, detect, collectEntities, maskFile, restoreFile, redactPdfFile,
  maskDocxTextsFile, restoreDocxCodesFile, redactPdfRectsFile, replaceDocxTextFile,
  countCodes, workDir, LEGACY_EXTS,
  basename, dirname, join, extOf, TYPE_LABEL,
} from '@lingyu/mask-core'
import { EVENT, type DocIR } from '@lingyu/shared'
import type { Result } from './api'

export { TYPE_LABEL }

export interface DetectSummary {
  total: number
  items: Array<{ type: string; label: string; count: number }>
  /** 按「类型 + 原值」合并的具体条目，供选择性屏蔽使用 */
  entries: DetectEntry[]
}

export interface DetectEntry {
  type: string
  label: string
  /** 文档中的原始文本（可直接交给定向屏蔽） */
  value: string
  count: number
}

export interface CodeEntry {
  /** 屏蔽编码（不含括号） */
  code: string
  type: string
  label: string
  /** 映射库中的原文 */
  value: string
  count: number
}

/** 定向屏蔽目标：纯字符串用伪类型 text；对象携带检测条目的真实类型 */
export type MaskTarget = string | { value: string; type?: string }

export interface MaskOutcome extends Result {
  /** 产物路径（成功时存在） */
  outPath?: string
  count?: number
  counts?: Record<string, number>
  /** mask/redact 的跳过原因（失败时） */
  skipped?: string
  /** pdf 涂黑不可还原 */
  irreversible?: boolean
  /** Word 编辑产生的文本改动（from→to），用于界面内存增量更新，避免重开文件 */
  textEdits?: Array<{ from: string; to: string; caseSensitive?: boolean }>
}

/** 全局唯一 Store：工作室与灵动岛共用 settings.json / vault.bin（Rust 落盘） */
export const maskStore = new Store()
let storeInited = false

export async function ensureStore(): Promise<void> {
  if (storeInited) return
  storeInited = true
  await maskStore.init()
}

/** 设置补丁落盘并广播给灵动岛面板（必须带完整 settings，岛内缓存不能置空） */
export async function saveMaskSettings(patch: Record<string, unknown>): Promise<void> {
  await ensureStore()
  const next = await maskStore.saveSettings(patch)
  await emit(EVENT.SETTINGS_CHANGED, next)
}

/** 文档全文（检测预览/编码判断用）：优先页面文本，回退块文本 */
function docTextOf(doc: DocIR | null): string {
  if (!doc) return ''
  if (doc.pages?.length) return doc.pages.map((p) => p.text).join('\n')
  return doc.blocks.map((b) => b.text).join('\n')
}

/** 段落语料：与真实屏蔽管线一样按逻辑块预扫实体（只检测到 1 处的姓名可传播到全文） */
function docSegmentsOf(doc: DocIR | null): string[] {
  if (!doc) return []
  const text = docTextOf(doc)
  return text.split(/\r?\n/).filter((s) => s.trim())
}

/** 当前文档是否含〔编码〕（决定「还原」按钮可用性） */
export function docHasCodes(doc: DocIR | null): boolean {
  return countCodes(docTextOf(doc)) > 0
}

/** 当前文档内已有屏蔽编码，按编码合并；原值取自共享映射库，供选择性还原使用 */
export function docCodeEntries(doc: DocIR | null): CodeEntry[] {
  const text = docTextOf(doc)
  if (!text) return []
  const found = new Map<string, CodeEntry>()
  const re = /〔[^〕·]{1,6}·([0-9a-fA-F]{6,14})〕/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const code = m[1].toLowerCase()
    const hit = maskStore.vault.lookup(code) as { type?: string; value?: string } | null
    const type = String(hit?.type || 'text')
    const value = String(hit?.value || code)
    const prev = found.get(code)
    if (prev) {
      prev.count++
    } else {
      found.set(code, {
        code,
        type,
        label: (TYPE_LABEL as Record<string, string>)[type] || type,
        value,
        count: 1,
      })
    }
  }
  return [...found.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

/** 敏感信息检测预览（纯前端，不动文件）：16 类按当前检测项开关过滤 */
export function detectDoc(doc: DocIR | null): DetectSummary {
  const text = docTextOf(doc)
  if (!text) return { total: 0, items: [], entries: [] }
  const toggles = maskStore.settings.toggles
  // 与真实屏蔽一致：先按段落确认实体（姓名/机构/地址），再全文传播命中，
  // 否则「姓名：戴沐白」只在一处有上下文，全文 35 处会被算成 1 处。
  const knownEntities = collectEntities(docSegmentsOf(doc), { toggles })
  const { items: hits } = detect(text, { toggles, knownEntities }) as {
    items: Array<{ type: string; start: number; end: number; value?: string }>
  }
  const found = new Map<string, DetectEntry>()
  for (const hit of hits) {
    const value = text.slice(hit.start, hit.end).trim()
    if (!value) continue
    const key = `${hit.type}\u0000${value}`
    const prev = found.get(key)
    if (prev) {
      prev.count++
    } else {
      found.set(key, {
        type: hit.type,
        label: (TYPE_LABEL as Record<string, string>)[hit.type] || hit.type,
        value,
        count: 1,
      })
    }
  }
  const entries = [...found.values()].sort((a, b) =>
    b.count - a.count || a.label.localeCompare(b.label) || a.value.localeCompare(b.value))
  const items = Object.entries(
    entries.reduce<Record<string, number>>((acc, e) => {
      // 分类徽章显示「该类有多少项（不同原值）」，不是命中处数总和
      acc[e.type] = (acc[e.type] || 0) + 1
      return acc
    }, {}),
  )
    .map(([type, count]) => ({
      type,
      label: (TYPE_LABEL as Record<string, string>)[type] || type,
      count,
    }))
    .sort((a, b) => b.count - a.count)
  return { total: entries.reduce((n, e) => n + e.count, 0), items, entries }
}

function summarizeCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([t, n]) => `${(TYPE_LABEL as Record<string, string>)[t] || t}×${n}`)
    .join('、')
}

/** 应用默认工作目录（缓存一次）：%APPDATA%/com.lingyu.app/work */
let cachedWorkDir = ''
async function workDirPath(): Promise<string> {
  if (!cachedWorkDir) cachedWorkDir = (await workDir()).replace(/\//g, '\\').replace(/\\+$/, '')
  return cachedWorkDir
}

function samePath(a: string, b: string): boolean {
  return a.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() === b.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

/** 路径是否位于应用工作目录内：只有这类临时文件才允许被自动清理 */
export async function isWorkFile(path: string): Promise<boolean> {
  if (!path) return false
  return samePath(dirname(path), await workDirPath())
}

/** 稳定短哈希（FNV-1a）：同一原文件路径始终对应同一个工作副本名，不再生成 _02/_03 */
function stableHash(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

/** 工作副本固定路径：应用工作目录 / 原文件名__路径哈希.扩展名
 * 老式 .doc/.dot 的屏蔽产物是 OOXML，扩展名统一落 .docx，避免「.doc 里装着 docx」。 */
async function workPathFor(src: string): Promise<string> {
  const dir = await workDirPath()
  const rawExt = extOf(src)
  const ext = LEGACY_EXTS.has(rawExt) ? 'docx' : rawExt
  const name = basename(src)
  const stem = rawExt ? name.slice(0, name.length - rawExt.length - 1) : name
  const hash = stableHash(src.replace(/\//g, '\\').toLowerCase())
  return join(dir, `${stem}__${hash}${ext ? '.' + ext : ''}`)
}

/** docx 级操作要解压 OOXML；老式 .doc 必须读 Word COM 转出的副本，否则 zip 解析失败 */
function readableDocxPath(doc: DocIR): string {
  return doc.renderPath || doc.sourcePath || ''
}

/**
 * 单一工作副本目标路径：工作副本/转换 PDF 原地覆盖，原文件生成固定名临时副本。
 * 不再按「_屏蔽」命名、不再写用户目录，避免产物堆积。
 */
export async function workingTargetFor(doc: DocIR): Promise<{ target: string; inPlace: boolean }> {
  const src = doc.sourcePath || ''
  if (!src) return { target: '', inPlace: false }
  if (await isWorkFile(src)) return { target: src, inPlace: true }
  return { target: await workPathFor(src), inPlace: false }
}

/** Word 转 PDF 的临时路径：与工作副本同目录同名（扩展名换成 pdf），原地覆盖 */
export async function resolveConvertedPdfPath(doc: DocIR): Promise<string> {
  const src = doc.sourcePath || ''
  if (!src) return ''
  const base = await isWorkFile(src) ? src : await workPathFor(src)
  return base.replace(/\.[^.\\]+$/, '') + '.pdf'
}

/** PDF 遮盖统一参数：工作室默认仅复核提示、不阻断交付；严格模式由界面显式开启 */
function pdfRedactOpts(): Record<string, unknown> {
  const pr = (maskStore.settings.pdfRedact || {}) as Record<string, unknown>
  return {
    dpi: pr.dpi ?? 200,
    strictResidual: !!pr.strict,
    blockColor: pr.blockColor === 'white' ? 'white' : 'black',
    showLabel: !!pr.showLabel,
  }
}

/** mask/redact 常见跳过原因的中文说明 */
function skipMessage(r: { skipped?: string; reason?: string }): string {
  const map: Record<string, string> = {
    'no-pii': '未检测到敏感信息',
    'already-masked': '该文档已是屏蔽产物，无需重复处理',
    'too-large': '文件超过 20MB，暂不支持处理',
    binary: 'PDF 为不可逆涂黑，不支持还原',
    'pdf-no-text': 'PDF 无文本层且 OCR 不可用，无法定位敏感信息',
    locked: '文件被占用或加密，无法读取',
    'legacy-convert': '老式 .doc 转换失败，请先另存为 .docx',
  }
  return map[r.skipped || ''] || r.reason || '处理失败'
}

/** 屏蔽当前文档：docx 文本替换（可还原）；pdf 黑框涂黑（不可逆）。写入目标工作副本 target */
export async function maskCurrentDoc(doc: DocIR, target: string): Promise<MaskOutcome> {
  const src = doc.sourcePath || ''
  if (!src) return { ok: false, message: '原文件不存在，无法屏蔽' }
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const isPdf = doc.format === 'pdf'
  const out = target
  try {
    const r = isPdf
      ? await redactPdfFile(src, maskStore.vault, maskStore.settings.toggles, out, pdfRedactOpts())
      : await maskFile(readableDocxPath(doc), maskStore.vault, maskStore.settings.toggles, out, undefined, {
          strictResidual: !!maskStore.settings.strictResidual,
          maskStyle: maskStore.settings.maskStyle,
        })
    if (!r.ok) return { ok: false, message: skipMessage(r), skipped: r.skipped }
    // docx 屏蔽新增映射 → 持久化映射库；PDF 涂黑不写映射库（不可还原）
    if (!isPdf) await maskStore.persistVault()
    // 工作副本会在切换/放弃时删除，不写进灵动岛历史（否则历史里全是失效的临时路径）
    if ((r.count ?? 0) > 0 && !(await isWorkFile(out))) {
      await maskStore.addHistory({
        origPath: src,
        maskedPath: out,
        count: r.count,
        counts: r.counts || {},
        summary: summarizeCounts(r.counts || {}),
        irreversible: isPdf || undefined,
      })
      await emit(EVENT.HISTORY_CHANGED, null)
      if (!isPdf) await emit(EVENT.VAULT_CHANGED, { size: maskStore.vault.size })
    }
    return {
      ok: true,
      message: isPdf
        ? '已生成不可逆涂黑副本'
        : `已屏蔽 ${r.count} 处敏感信息`,
      outPath: out,
      count: r.count,
      counts: r.counts,
      irreversible: isPdf || undefined,
      textEdits: isPdf ? undefined : r.textEdits,
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 还原当前文档：对含〔编码〕的工作副本回填原文（写入目标路径 target） */
export async function restoreCurrentDoc(doc: DocIR, target: string): Promise<MaskOutcome> {
  const src = doc.sourcePath || ''
  if (!src) return { ok: false, message: '原文件不存在，无法还原' }
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const out = target
  try {
    const r = await restoreFile(readableDocxPath(doc), maskStore.vault, out)
    if (!r.ok) return { ok: false, message: skipMessage(r), skipped: r.skipped }
    const missing = r.missing?.length ?? 0
    return {
      ok: true,
      message: `已还原 ${r.resolved ?? 0} 处${missing ? `，${missing} 处编码在映射库中缺失` : ''}`,
      outPath: out,
      count: r.resolved,
      textEdits: r.textEdits,
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/* ---------------- 定向处理（查找屏蔽 / 定向还原 / 手动遮盖） ---------------- */

/** 公共收尾：映射库持久化 + 历史记录 + 通知灵动岛（mask=true 时写映射库） */
async function finalizeOp(
  src: string, out: string, count: number | undefined,
  counts: Record<string, number> | undefined, summary: string, mask: boolean,
): Promise<void> {
  if (mask) await maskStore.persistVault()
  if ((count ?? 0) > 0 && !(await isWorkFile(out))) {
    await maskStore.addHistory({ origPath: src, maskedPath: out, count, counts: counts || {}, summary })
    await emit(EVENT.HISTORY_CHANGED, null)
    if (mask) await emit(EVENT.VAULT_CHANGED, { size: maskStore.vault.size })
  }
}

/** 定向屏蔽：把给定文本的全部出现写进工作副本 target（选择性屏蔽保留检测类型） */
export async function maskTextsDocx(doc: DocIR, texts: MaskTarget[], target: string): Promise<MaskOutcome> {
  const src = doc.sourcePath || ''
  if (!src) return { ok: false, message: '原文件不存在，无法屏蔽' }
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const clean = texts.map((t) => (typeof t === 'string'
    ? { value: t.trim(), type: 'text' }
    : { value: String(t.value || '').trim(), type: t.type || 'text' })).filter((t) => t.value)
  if (!clean.length) return { ok: false, message: '请先输入要屏蔽的字段' }
  const out = target
  try {
    const r = await maskDocxTextsFile(readableDocxPath(doc), clean, maskStore.vault, maskStore.settings.toggles, out, {
      maskStyle: maskStore.settings.maskStyle,
    })
    if (!r.ok) return { ok: false, message: skipMessage(r), skipped: r.skipped }
    await finalizeOp(src, out, r.count, r.counts, `屏蔽：${clean.map((t) => t.value).join('、')}`, true)
    return { ok: true, message: `已屏蔽 ${r.count} 处`, outPath: out, count: r.count, counts: r.counts, textEdits: r.textEdits }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 「定向还原」：只把指定编码的全部出现还原为原文（写入工作副本 target） */
export async function restoreCodesDocx(doc: DocIR, codes: string[], target: string): Promise<MaskOutcome> {
  const src = doc.sourcePath || ''
  if (!src) return { ok: false, message: '原文件不存在，无法还原' }
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const clean = codes.map((c) => c.trim().toLowerCase()).filter(Boolean)
  if (!clean.length) return { ok: false, message: '请输入含〔类型·编码〕的屏蔽字段' }
  const out = target
  try {
    const r = await restoreDocxCodesFile(readableDocxPath(doc), clean, maskStore.vault, out)
    if (!r.ok) return { ok: false, message: skipMessage(r), skipped: r.skipped }
    const missingCount = r.missing?.length ?? 0
    return {
      ok: true,
      message: `已还原 ${r.resolved ?? 0} 处${missingCount ? `，${missingCount} 个编码在映射库中缺失` : ''}`,
      outPath: out,
      count: r.resolved,
      textEdits: r.textEdits,
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/** 「文本替换」（Word Ctrl+H）：把 from 替换为 to；ordinal 指定第 N 处，缺省替换全部 */
export async function replaceTextsDocx(
  doc: DocIR, from: string, to: string, target: string, opts: any = {},
): Promise<MaskOutcome> {
  const src = doc.sourcePath || ''
  if (!src) return { ok: false, message: '原文件不存在，无法替换' }
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const needle = from.trim()
  if (!needle) return { ok: false, message: '请输入要查找的内容' }
  try {
    const r = await replaceDocxTextFile(readableDocxPath(doc), needle, to, target, opts)
    if (!r.ok) return { ok: false, message: r.reason || '未找到要替换的文本', skipped: r.skipped }
    const out = r.maskedPath || target
    if (!(await isWorkFile(out))) {
      await maskStore.addHistory({
        origPath: src, maskedPath: out, count: r.count, counts: {},
        summary: `文本替换：${needle.slice(0, 16)} → ${String(to).slice(0, 16)}`,
      })
      await emit(EVENT.HISTORY_CHANGED, null)
    }
    return { ok: true, message: `已替换 ${r.count} 处`, outPath: out, count: r.count, textEdits: r.textEdits }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 「手动遮盖」：对 PDF 指定页的归一化矩形做不可逆涂黑（写入工作副本 target）。
 * rectsPerPage：页号（1 基）→ 矩形数组（0-1，左上原点 y 向下，与文本层同坐标系）。
 */
export async function redactRectsPdf(
  doc: DocIR,
  rectsPerPage: Record<number, Array<{ x: number; y: number; width: number; height: number }>>,
  target: string,
): Promise<MaskOutcome> {
  const src = doc.sourcePath || ''
  if (!src) return { ok: false, message: '原文件不存在，无法遮盖' }
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const out = target
  try {
    const r = await redactPdfRectsFile(src, rectsPerPage, out, pdfRedactOpts())
    if (!r.ok) return { ok: false, message: skipMessage(r), skipped: r.skipped }
    await finalizeOp(src, out, r.count, undefined, '手动遮盖', false)
    return { ok: true, message: `已遮盖 ${r.count} 处区域`, outPath: out, count: r.count, irreversible: true }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
