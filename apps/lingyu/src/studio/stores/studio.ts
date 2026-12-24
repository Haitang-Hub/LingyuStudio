/**
 * 工作室状态（Tauri 版，单文档会话）
 *  - 无重持久化：doc 只驻内存；workspace.json 只存 StudioSession 指针（源路径 + 解析时指纹）
 *  - 修改只呈现在应用默认目录 work/ 的固定工作副本；下载时由用户另存，切换/放弃即清理
 *  - 工作副本路径写进 workspace.json：重启优先恢复修改效果，不再误删未下载修改
 *  - 刷新：有工作副本时重新解析副本本身（保留修改）；无副本时才从源文件读取
 *  - 启动：读指针 → 优先恢复工作副本，否则从源文件解析（源文件被移动则在左栏说明原因）
 *  - 外部修改检测：打开期间每 3 秒 fileStat 比对指纹 → 横幅提示可重新加载
 *  - 关闭文档：有未下载修改或源文件指纹有变 → 由界面弹「下载后关闭」确认；关闭应用不清指针
 */
import { reactive, computed } from 'vue'
import {
  loadSession, openDocument, closeGate, closeSession, persistWorking,
  pickFiles as apiPickFiles, exportDoc as apiExportDoc, missingSourceMessage,
  type Result,
} from '../api'
import { removeFile, workDirClean, docxToPdf, fileExists, fileStat, readBytes, writeBytes, basename, consumeEditsInParts } from '@lingyu/mask-core'
import { ensureStore, isWorkFile, maskCurrentDoc, restoreCurrentDoc, maskTextsDocx, restoreCodesDocx, redactRectsPdf, replaceTextsDocx, workingTargetFor, resolveConvertedPdfPath, type MaskOutcome, type MaskTarget } from '../mask-actions'
import type { DocBlock, DocIR, DocOutlineItem, StudioSession } from '@lingyu/shared'

/** 阅读器文本块（DocBlock 子集别名，保留旧导入面） */
export type Block = DocBlock
export type StudioView = 'viewer' | 'pdf-tools' | 'ocr-scan' | 'excel-tool' | 'user-info' | 'doc-template' | 'agent' | 'island' | 'about'

/** 外部修改轮询间隔（ms）：单次 fileStat 很轻，3 秒足够灵敏 */
const WATCH_INTERVAL_MS = 3000

const state = reactive({
  doc: null as DocIR | null,
  /** 上次打开的源文件指针（含解析时指纹）；关闭文档后为 null，关闭应用保留 */
  session: null as StudioSession | null,
  view: 'viewer' as StudioView,
  message: '',
  busy: false,
  busyLabel: '',
  busyDetail: '',
  /** 源文件不存在/被移动（启动重开失败或打开期间被删） */
  sourceMissing: false,
  /** 源文件被外部修改且未被用户忽略 → 顶栏横幅提示可重新加载 */
  externalChanged: false,
  /** 启动重开/刷新的解析失败原因（左栏说明用） */
  loadError: '',
  /** 可撤销 / 可回退的步数（操作栈的字节快照不进 reactive，避免大对象被代理） */
  opCount: 0,
  redoCount: 0,
  /** 当前界面展示的临时工作副本路径（未修改时为空；会话指针始终指向原文件） */
  workingPath: '',
  /** 内存文档增量更新计数：界面据此刷新检测预览，不触发整本重开的 doc watch */
  docRev: 0,
})

/**
 * 本次会话产生的全部临时副本（应用默认 work 目录内）：当前展示的那份 + 转换出的 PDF 等。
 * 只有切换/放弃时才统一删除；下载成功保留现场，避免用户丢失修改视图。
 */
let workPaths = new Set<string>()

function trackWork(path: string): void {
  if (path) workPaths.add(path)
}

interface UndoOp { path: string; prevBytes: Uint8Array | null; created: boolean; srcPath: string; label: string }
/** 撤销栈：每步保存「操作前」的工作副本字节（created=true 表示该步新建副本，撤销即删除） */
let undoStack: UndoOp[] = []
/** 回退暂存：每步保存「操作后」的产物字节，回退时写回原路径 */
let redoHold: Array<{ path: string; bytes: Uint8Array; srcPath: string; label: string }> = []
/** 撤销栈深度上限（内存换历史长度；单份产物 ≤ 20MB） */
const MAX_UNDO = 30

const currentDoc = computed<DocIR | null>(() => state.doc)

/** 是否有可撤销的处理步骤 */
const canUndo = computed(() => state.opCount > 0)
/** 是否有可回退（重做）的处理步骤 */
const canRedo = computed(() => state.redoCount > 0)
/** 最近一步操作的说明 */
const lastOpLabel = computed(() => undoStack.length ? undoStack[undoStack.length - 1].label : '')

function pushOp(entry: { path: string; prevBytes: Uint8Array | null; created: boolean; srcPath: string }, label: string): void {
  undoStack.push({ ...entry, label })
  if (undoStack.length > MAX_UNDO) undoStack.shift()
  state.opCount = undoStack.length
  // 出现新分支：之前的回退暂存全部作废
  redoHold = []
  state.redoCount = 0
}

function clearOps(): void {
  undoStack = []
  redoHold = []
  state.opCount = 0
  state.redoCount = 0
}

/**
 * 把编辑产生的文本改动同步进内存 DocIR（不重新解析文件）。
 * Word 阅读视图的内容来自 blocks + pages.textItems，按同一套编辑逐处更新，
 * 搜索命中/检测预览随后由 computed 自动重算；doc.sourcePath 切到工作副本，
 * 保证下一次编辑继续基于当前效果而非原文件。
 */
function applyTextEditsToDoc(doc: DocIR, edits: MaskOutcome['textEdits']): void {
  if (!edits?.length) return
  const pending = edits.map((e) => ({ ...e }))

  // 文本片段自带 start/end 偏移，替换后按拼接顺序重算，保证搜索高亮位置正确
  doc.pages = (doc.pages || []).map((pg) => {
    const next: any = { ...pg }
    if (pg.textItems?.length) {
      const texts = consumeEditsInParts(pg.textItems.map((it) => it.text), pending)
      const items = pg.textItems as Array<{ start: number; end: number; text: string }>
      let cursor = 0
      next.textItems = items.map((it, i) => {
        const text = texts[i] ?? it.text
        // 保留原始片段之间的间隔（同一行紧邻，行之间隔一个换行），供搜索命中定位
        const gap = i === 0 ? 0 : Math.max(0, it.start - items[i - 1].end)
        cursor += gap
        const start = cursor
        cursor = start + text.length
        return { ...it, text, start, end: cursor }
      })
      // 页文本按原始行间分隔重建：片段间有间隔时插入换行
      next.text = next.textItems.map((it: any, i: number) => {
        if (i === 0) return it.text
        const gap = it.start - next.textItems[i - 1].end
        return (gap > 0 ? '\n' : '') + it.text
      }).join('')
    } else {
      next.text = consumeEditsInParts([pg.text], pending)[0] ?? pg.text
    }
    return next
  })
  // 块级文本：Word 预览页的块就是该页全文，直接用更新后的页文本回填，避免重复消费编辑
  const pageTextById = new Map<string, string>()
  for (const pg of doc.pages || []) {
    for (const id of pg.blockIds || []) pageTextById.set(id, pg.text)
  }
  doc.blocks = doc.blocks.map((b) => {
    const text = pageTextById.get(b.id)
    return text !== undefined ? { ...b, text } : { ...b, text: consumeEditsInParts([b.text], pending)[0] ?? b.text }
  })
  // OOXML 阅读单元（段落 / 表格行）此前只在打开文档时解析一次，屏蔽/替换后
  // 阅读视图优先按它渲染，导致界面仍显示原文。用独立编辑副本逐单元同步，
  // 保证表格单元格与段落文字都跟着工作副本更新；表格 text 由 cells 重建供页码定位。
  if (doc.readingUnits?.length) {
    const unitPending = edits.map((e) => ({ ...e }))
    doc.readingUnits = doc.readingUnits.map((unit) => {
      if (unit.kind === 'table' && unit.cells?.length) {
        const cells = consumeEditsInParts(unit.cells, unitPending)
        return { ...unit, cells, text: cells.join(' ') }
      }
      const [text] = consumeEditsInParts([unit.text], unitPending)
      return { ...unit, text: text ?? unit.text }
    })
  }
  // 标题提示同样按新文本更新，否则屏蔽后标题匹配不上、阅读排版会丢失居中/加粗
  if (doc.headingHints?.length) {
    const hintPending = edits.map((e) => ({ ...e }))
    doc.headingHints = doc.headingHints.map((h) => ({
      ...h,
      text: consumeEditsInParts([h.text], hintPending)[0] ?? h.text,
    }))
  }
  // 目录沿用打开时按原文格式识别的结果：条目数、层级、页码、跳转矩形都不变，
  // 只把标题里被屏蔽的文字按同一套编辑同步替换，与 headingHints 保持同一口径。
  // 不能用 inferOutline 对屏蔽后的页文本重推——那会把「一、被申请人…」这类条款
  // 当成标题、灌进一堆截断的伪目录项，matchOutline 随之把正文误判为标题，
  // 目录与阅读排版就都跟原文档不一致了。
  if (doc.outline?.length) {
    doc.outline = doc.outline.map((o) => {
      const titlePending = edits.map((e) => ({ ...e }))
      return { ...o, title: consumeEditsInParts([o.title], titlePending)[0] ?? o.title }
    })
  }
}

/**
 * 统一的「编辑工作副本」执行器（单一工作副本模型）：
 * 解析目标路径（应用工作目录内固定副本，原地覆盖）
 * → 快照操作前字节 → 执行 → 记录撤销栈。
 */
async function runDocEdit(
  label: string,
  busy: { label: string; detail: string },
  edit: (doc: DocIR, target: string) => Promise<MaskOutcome>,
): Promise<MaskOutcome> {
  const doc = currentDoc.value
  if (!doc) return { ok: false, message: '请先打开文档' }
  const { target, inPlace } = await workingTargetFor(doc)
  if (!target) return { ok: false, message: '无法确定产物路径' }
  const prevBytes = inPlace ? await readBytes(target).catch(() => null) : null
  let outcome: MaskOutcome = { ok: false, message: '' }
  await action(async () => {
    outcome = await edit(doc, target)
    // 仅在产物真实落盘时记录撤销步（count=0 的 no-pii 等不会写文件）
    if (outcome.ok && (await fileExists(target).catch(() => false))) {
      pushOp({
        path: target,
        prevBytes: inPlace ? prevBytes : null,
        created: !inPlace,
        srcPath: state.session?.sourcePath || doc.sourcePath || '',
      }, label)
      trackWork(target)
      state.workingPath = target
      if (state.session) {
        // PDF 遮盖会把命中页转成图片，产物里的文本层/书签都没了；
        // 把原目录随工作副本指针存下来，刷新与重启后仍能还原。
        if (doc.format === 'pdf') state.session.outline = doc.outline
        await persistWorking(state.session, target)
      }
      if (doc.format === 'docx') {
        // 增量同步内存文档：不再整本重开，保留页码/滚动/搜索等界面状态
        applyTextEditsToDoc(doc, outcome.textEdits)
        doc.sourcePath = target
        doc.updatedAt = new Date().toISOString()
        state.docRev++
      }
    }
    state.message = outcome.message
    return outcome
  }, busy.label, busy.detail)
  return outcome
}

/**
 * 删除本次会话的全部临时副本（仅 work 目录内文件），清空处理链。
 * 触发时机：打开新文档、放弃修改（刷新/关闭/撤销回原稿）；下载成功不调用。
 */
async function removeAllWork(): Promise<void> {
  const paths = [...workPaths]
  workPaths.clear()
  state.workingPath = ''
  if (state.session) await persistWorking(state.session, '').catch(() => {})
  for (const p of paths) {
    if (await isWorkFile(p)) await removeFile(p).catch(() => {})
  }
}

async function discardWorking(): Promise<void> {
  await removeAllWork()
  clearOps()
}

/** 检查器「状态」行文案 */
const inspectorStatus = computed<string>(() => {
  if (state.sourceMissing) return '源文件不存在'
  if (state.externalChanged) return '源文件已被外部修改'
  if (state.loadError && !state.doc) return '加载失败'
  return state.message || '就绪'
})

function notify(result: Result): boolean {
  state.message = result.message
  if (!result.ok) state.busy = false
  return result.ok
}

async function action(
  fn: () => Promise<Result>,
  label = '正在处理…',
  detail = '请稍候',
): Promise<boolean> {
  state.busy = true
  state.busyLabel = label
  state.busyDetail = detail
  try {
    return notify(await fn())
  } catch (error) {
    state.message = String(error)
    return false
  } finally {
    state.busy = false
    state.busyLabel = ''
    state.busyDetail = ''
  }
}

/* ---------------- 外部修改轮询 ---------------- */

let watchTimer: number | null = null
/** 用户「忽略」时记录的源文件指纹：之后指纹又变才再次提示 */
let dismissedFp: string | null = null

function fpKey(mtimeMs: number, size: number): string {
  return `${mtimeMs}:${size}`
}

async function statSource(path: string): Promise<{ exists: boolean; mtimeMs: number; size: number } | null> {
  const st = await fileStat(path).catch(() => null)
  return st && st.exists && !st.isDir ? { exists: true, mtimeMs: st.mtimeMs, size: st.size } : null
}

function startWatch(): void {
  stopWatch()
  watchTimer = window.setInterval(checkSource, WATCH_INTERVAL_MS)
}

function stopWatch(): void {
  if (watchTimer !== null) {
    window.clearInterval(watchTimer)
    watchTimer = null
  }
}

async function checkSource(): Promise<void> {
  const session = state.session
  if (!session || state.busy) return
  const st = await statSource(session.sourcePath)
  if (!st) {
    // 打开期间源文件被删/移走：快照仍在内存可继续看，但标记缺源供提示与关闭闸
    if (!state.sourceMissing) {
      state.sourceMissing = true
      state.externalChanged = false
      state.message = missingSourceMessage(session.sourcePath)
    }
    return
  }
  state.sourceMissing = false
  const key = fpKey(st.mtimeMs, st.size)
  if (key !== fpKey(session.sourceMtime, session.sourceSize) && dismissedFp !== key) {
    state.externalChanged = true
  }
}

/** 横幅「忽略」：记录当前指纹，之后不再重复提示（直到文件又变一次） */
async function dismissExternal(): Promise<void> {
  const session = state.session
  if (session) {
    const st = await statSource(session.sourcePath)
    dismissedFp = st ? fpKey(st.mtimeMs, st.size) : null
  }
  state.externalChanged = false
}

/* ---------------- 会话动作 ---------------- */

/**
 * 共用的打开/重载内部实现。
 * working=false：用户打开新文档，同步会话指针与轮询；
 * working=true：仅把界面切到工作副本，不写会话指针（重启仍能打开原文件）。
 */
async function openInternal(
  path: string,
  announce: string,
  opts: { working?: boolean; keepOutline?: DocOutlineItem[] } = {},
): Promise<boolean> {
  return action(async () => {
    const r = await openDocument(path, !opts.working)
    if (!r.result.ok || !r.session || !r.doc) {
      // 源文件不存在与解析失败分别落到不同标记，左栏/横幅据此说明
      state.loadError = r.result.message
      if (r.result.message.startsWith('源文件不存在')) state.sourceMissing = true
      return r.result
    }
    // 工作副本重新解析时，PDF 命中页已栅格化（无文本层）且 pdf-lib 不复制书签，
    // 目录只能沿用原文档的；docx 仍走解析/增量重建，不受影响。
    const keptOutline = opts.keepOutline
      ?? (opts.working && state.session?.format === 'pdf' ? state.session?.outline : undefined)
    if (keptOutline?.length && r.doc.format === 'pdf') r.doc.outline = keptOutline
    state.doc = r.doc
    if (opts.working) {
      // 工作副本：会话指针仍是原文件；下载默认名沿用原文件名
      trackWork(path)
      state.workingPath = path
      if (state.session) {
        state.doc.name = state.session.name
        await persistWorking(state.session, path)
      }
    } else {
      state.session = r.session
      state.workingPath = ''
      state.sourceMissing = false
      state.loadError = ''
      state.externalChanged = false
      dismissedFp = null
      // 解析期间源文件又被改了（罕见竞态）→ 直接进入外部修改提示
      const st = await statSource(path)
      if (st && fpKey(st.mtimeMs, st.size) !== fpKey(r.session.sourceMtime, r.session.sourceSize)) {
        state.externalChanged = true
      }
      startWatch()
    }
    return { ok: true, message: announce }
  }, `正在打开 ${path.split(/[\\/]/).pop() || path}…`, '解析页面与文本层，请稍候')
}

export const studio = {
  state,
  currentDoc,
  inspectorStatus,
  canUndo,
  canRedo,
  lastOpLabel,

  /** 启动：优先恢复上次未下载的工作副本；没有修改副本时才从源文件重开 */
  async init() {
    // 屏蔽设置/映射库（与灵动岛共享）装不上不阻塞打开文档
    await ensureStore().catch(() => {})
    const session = await loadSession()
    // 只保留会话指针指向的那份副本，避免应用目录堆积；绝不一刀切清空
    const keep = session?.workingPath ? basename(session.workingPath) : undefined
    await workDirClean(keep).catch(() => {})
    state.session = session
    if (!session) return
    const oldFp = fpKey(session.sourceMtime, session.sourceSize)
    const working = session.workingPath
    if (working && (await fileExists(working).catch(() => false))) {
      const restored = await openInternal(working, '已恢复上次的修改效果', { working: true })
      if (restored) {
        startWatch() // working 分支不自动开轮询，这里按原文件指针补上
        const st = await statSource(session.sourcePath)
        if (!st) state.sourceMissing = true
        else if (fpKey(st.mtimeMs, st.size) !== oldFp) state.externalChanged = true
        return
      }
    }
    if (working) await persistWorking(session, '').catch(() => {})
    const okDone = await openInternal(session.sourcePath, '')
    if (!okDone) {
      // 失败时保留指针供重试；说明文本已由 openInternal 写入 loadError/message
      if (!state.sourceMissing && !state.loadError) state.loadError = '文档解析失败，可点击重试'
      return
    }
    // 指纹与上次记录不同 → 上次关闭后源文件被改过：已加载最新版，提示一句
    const cur = state.session
    if (cur && fpKey(cur.sourceMtime, cur.sourceSize) !== oldFp) {
      state.message = '原文档在上次关闭后被修改过，已加载最新版本'
    }
  },

  setView(view: StudioView) { state.view = view },
  setMessage(message: string) { state.message = message },
  dismissExternal,
  /** 组件卸载（HMR/关窗）时停掉轮询定时器 */
  dispose: stopWatch,
  pickFiles: () => apiPickFiles(),

  /** 打开文档（单文档：替换当前）：打开新文件即放弃上一份临时修改 */
  async openFile(paths: string[]) {
    if (!paths.length) return false
    const path = paths[0]
    const announce = `已打开 ${path.split(/[\\/]/).pop() || path}`
    // 用户手动选中工作副本时只切展示，不当作新文档（也不会清理自己）
    if (await isWorkFile(path)) return openInternal(path, announce, { working: true })
    await discardWorking()
    return openInternal(path, announce)
  },

  /** 界面切换到工作副本（屏蔽/还原/遮盖/转换后调用）：不改会话指针、不写 workspace.json */
  showWorking(path: string, announce = '修改已生效，可通过下载保存') {
    if (!path) return Promise.resolve(false)
    // 仅 PDF→PDF 沿用当前目录；docx 转出的 PDF 页码可能变化，重新推断更准确
    const keepOutline = state.doc?.format === 'pdf' ? state.doc.outline : undefined
    return openInternal(path, announce, { working: true, keepOutline })
  },

  /**
   * 刷新：已修改时重新解析工作副本（保留修改效果）；未修改时从源文件重新解析。
   * 工作副本意外丢失才退回源文件，避免用户一点刷新就把未下载的修改洗掉。
   */
  async reload(): Promise<boolean> {
    const session = state.session
    if (!session) return false
    const working = state.workingPath
    if (working && (await fileExists(working).catch(() => false))) {
      return openInternal(working, '已刷新修改效果', { working: true })
    }
    if (working) await discardWorking() // 副本已不在，处理链作废
    return openInternal(session.sourcePath, '已重新加载最新版本')
  },

  /** 撤销最近一步处理（Ctrl+Z）：工作副本回退到操作前字节（新建的副本直接删除），可回退重做 */
  async undo(): Promise<boolean> {
    const op = undoStack[undoStack.length - 1]
    if (!op) return false
    try {
      const currentBytes = await readBytes(op.path).catch(() => null)
      if (op.created) {
        // 撤销第一步 = 放弃全部修改：删掉所有临时副本，回到原文件
        await removeAllWork()
      } else if (op.prevBytes) {
        await writeBytes(op.path, op.prevBytes)
      }
      if (currentBytes) {
        redoHold.push({ path: op.path, bytes: currentBytes, srcPath: op.srcPath, label: op.label })
        state.redoCount = redoHold.length
      }
      undoStack.pop()
      state.opCount = undoStack.length
      const announce = `已撤销：${op.label}`
      return op.created
        ? openInternal(op.srcPath, announce)
        : openInternal(op.path, announce, { working: true })
    } catch (error) {
      state.message = `撤销失败：${error instanceof Error ? error.message : String(error)}`
      return false
    }
  },

  /** 回退/重做（Ctrl+Y）：把最近一次撤销掉的产物字节写回工作副本并打开 */
  async redo(): Promise<boolean> {
    const entry = redoHold[redoHold.length - 1]
    if (!entry) return false
    try {
      const cur = await readBytes(entry.path).catch(() => null)
      await writeBytes(entry.path, entry.bytes)
      redoHold.pop()
      state.redoCount = redoHold.length
      const ok = await openInternal(entry.path, `已回退：${entry.label}`, { working: true })
      if (ok) {
        undoStack.push({ path: entry.path, prevBytes: cur, created: !cur, srcPath: entry.srcPath, label: entry.label })
        if (undoStack.length > MAX_UNDO) undoStack.shift()
        state.opCount = undoStack.length
      }
      return ok
    } catch (error) {
      state.message = `回退失败：${error instanceof Error ? error.message : String(error)}`
      return false
    }
  },

  /**
   * 关闭闸：clean=已直接关闭；missing=源文件没了，已直接关闭；changed=不关闭，
   * 由界面弹「下载后关闭」确认（confirmClose 收尾）。
   * 有工作副本（未下载修改）时一律先拦截，避免 X 一键删掉修改且无法找回。
   */
  async requestClose(): Promise<'clean' | 'changed' | 'missing'> {
    const session = state.session
    if (!session) return 'clean'
    if (state.workingPath) return 'changed'
    const gate = await closeGate(session)
    if (gate === 'changed') return 'changed'
    stopWatch()
    await discardWorking() // 关闭即放弃未下载的修改
    await closeSession()
    state.doc = null
    state.session = null
    state.sourceMissing = false
    state.externalChanged = false
    state.loadError = ''
    dismissedFp = null
    state.message = gate === 'missing' ? '源文件已不存在，文档已关闭' : ''
    return gate
  },

  /** 关闭确认的收尾：download=true 时先另存最新源文件（取消另存则不关闭） */
  async confirmClose(download: boolean): Promise<boolean> {
    const doc = state.doc
    if (download && doc) {
      // 用 holder 装结果：闭包内赋值后 TS 的收窄不会把外层变量推断成 never
      const holder: { r: Result | null } = { r: null }
      await action(async () => {
        holder.r = await apiExportDoc(doc, 'source')
        return holder.r
      }, state.workingPath ? '正在下载当前修改…' : '正在下载原文件…')
      // 用户取消保存对话框（ok 但 message 为空）或导出失败 → 不关闭
      const r = holder.r
      if (!r || !r.ok || !r.message) return false
    }
    stopWatch()
    await discardWorking() // 下载后关闭：临时副本不再保留
    await closeSession()
    state.doc = null
    state.session = null
    state.sourceMissing = false
    state.externalChanged = false
    state.loadError = ''
    dismissedFp = null
    return true
  },

  /** 下载（原文件 / PDF） */
  async export(format: string) {
    const doc = currentDoc.value
    await action(
      () => doc
        ? apiExportDoc(doc, format)
        : Promise.resolve({ ok: false, message: '请先打开文档' }),
      format === 'source' ? '正在下载原文件…' : '正在下载 PDF…',
    )
  },

  /**
   * Word 转 PDF：落盘一份 PDF 工作文件（不改动原 Word），
   * 界面随后打开该 PDF，即可像原生 PDF 一样框选黑块遮盖。
   */
  async convertToPdf(): Promise<MaskOutcome> {
    const d = currentDoc.value
    if (!d) return { ok: false, message: '请先打开文档' }
    if (d.format !== 'docx') return { ok: false, message: '只有 Word 文档可以转换为 PDF' }
    const target = await resolveConvertedPdfPath(d)
    if (!target) return { ok: false, message: '无法确定 PDF 产物路径' }
    let outcome: MaskOutcome = { ok: false, message: '' }
    await action(async () => {
      try {
        const tmp = await docxToPdf(d.renderPath || d.sourcePath || '', '')
        if (!tmp) throw new Error('当前环境无法生成 PDF，请确认已安装 Microsoft Word')
        await writeBytes(target, await readBytes(tmp))
        trackWork(target)
        state.workingPath = target
        if (state.session) await persistWorking(state.session, target)
        outcome = { ok: true, message: '已转换为 PDF，可继续框选遮盖并通过下载保存', outPath: target }
      } catch (error) {
        outcome = { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
      return outcome
    }, '正在转换为 PDF…', '使用本机 Word 渲染页面')
    return outcome
  },

  /** 屏蔽当前文档（busy 包装；结果由工具栏卡片展示） */
  async maskDoc(): Promise<MaskOutcome> {
    return runDocEdit('屏蔽当前文档', { label: '正在屏蔽敏感信息…', detail: '自动检测并生成屏蔽副本' },
      (doc, target) => maskCurrentDoc(doc, target))
  },

  /** 还原当前文档（busy 包装） */
  async restoreDoc(): Promise<MaskOutcome> {
    return runDocEdit('还原屏蔽副本', { label: '正在还原屏蔽内容…', detail: '按映射库回填原文' },
      (doc, target) => restoreCurrentDoc(doc, target))
  },

  /** 定向屏蔽：输入字段/检测条目的全部出现写入工作副本（busy 包装） */
  async maskTexts(texts: MaskTarget[]): Promise<MaskOutcome> {
    const q = String(typeof texts[0] === 'string' ? texts[0] : (texts[0] as any)?.value || '').trim()
    return runDocEdit(`屏蔽「${q.slice(0, 16)}」`, { label: `正在屏蔽「${q.slice(0, 16)}」的全部出现…`, detail: '定位文本并更新工作副本' },
      (doc, target) => maskTextsDocx(doc, texts, target))
  },

  /** 「定向还原」：只把指定编码的全部出现还原（busy 包装） */
  async restoreCodes(codes: string[]): Promise<MaskOutcome> {
    return runDocEdit(`还原 ${(codes[0] || '').slice(0, 16)}`, { label: '正在还原该字段的全部出现…', detail: '按映射库回填指定编码' },
      (doc, target) => restoreCodesDocx(doc, codes, target))
  },

  /** Word 文本替换（Ctrl+H）：ordinal 指定第 N 处，缺省替换全部（busy 包装） */
  async replaceTexts(from: string, to: string, opts: any = {}): Promise<MaskOutcome> {
    const q = from.trim().slice(0, 16)
    const one = Number.isFinite(opts.ordinal)
    return runDocEdit(`${one ? '替换' : '全部替换'}「${q}」`,
      { label: `正在${one ? '替换' : '全部替换'}「${q}」…`, detail: '更新 Word 工作副本' },
      (doc, target) => replaceTextsDocx(doc, from, to, target, opts))
  },

  /** 「手动遮盖」：PDF 指定页归一化矩形涂黑（busy 包装） */
  async redactRects(
    rectsPerPage: Record<number, Array<{ x: number; y: number; width: number; height: number }>>,
  ): Promise<MaskOutcome> {
    return runDocEdit('遮盖所选区域', { label: '正在遮盖所选区域…', detail: '渲染并涂黑，更新工作副本' },
      (doc, target) => redactRectsPdf(doc, rectsPerPage, target))
  },
}
