<script setup lang="ts">
/**
 * 工作室 · OCR 扫描（单页）
 *
 * 与「浏览 / PDF 工具」并列的第三个视图。这里只做识别与文本整理：
 *   导入（图片 / PDF 页 / 剪贴板截图）→ 识别（文字行 + 四点框）→
 *   结果审阅（按行 / 按段落 / 全文可编辑）→ 导出 TXT。
 * 全部在本机完成；OCR 文本默认只驻内存，导出时才写文件。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { listen } from '@tauri-apps/api/event'
import { save } from '@tauri-apps/plugin-dialog'
import {
  ChevronLeft, ChevronRight, Crop, Download, Fullscreen, LoaderCircle, Play, Undo2,
  Scan, ScanLine, Search, X, ImagePlus,
} from 'lucide-vue-next'
import { pdfjs } from '@lingyu/engine'
import {
  bytesToBase64, buildFlowFromBlocks, expandQuad, extOf,
  ocrAvailable, ocrRecognize, readBytes, startRegionSnip, writeBytes,
} from '@lingyu/mask-core'
import type { OcrLine, ScreenShot } from '@lingyu/shared'

const props = defineProps<{
  toolsCollapsed?: boolean
  queueCollapsed?: boolean
  /** 与浏览页共用的左右栏宽度，由 App.vue 的拖拽把手控制 */
  ctxWidth?: number
  toolsWidth?: number
}>()

type PdfDocumentProxy = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>
type ResultMode = 'lines' | 'paragraphs' | 'text'
type ItemStatus = 'idle' | 'recognizing' | 'done' | 'error'
interface Roi { x1: number; y1: number; x2: number; y2: number }

interface OcrLineView extends OcrLine {
  id: string
}

interface ScanItem {
  id: string
  name: string
  ext: string
  pageIndex: number
  width: number
  height: number
  bytes: Uint8Array
  url: string
  status: ItemStatus
  error: string
  elapsedMs: number
  /** 引擎本次返回的全部识别行；排除区域只是对它的实时过滤，取消框选可原样恢复 */
  allLines: OcrLineView[]
  lines: OcrLineView[]
  /** 当前文本（全文视图可直接编辑，导出使用此文本） */
  flowText: string
  /** 本次识别的原始文本，用于「还原原文」 */
  rawText: string
  /** 排除区域列表（原图像素坐标），为空则整图识别 */
  roi: Roi[]
  checked: boolean
}

const items = ref<ScanItem[]>([])
const activeId = ref('')
const resultMode = ref<ResultMode>('lines')
const searchQuery = ref('')
const focusLineId = ref('')
const engineReady = ref(false)
const roiMode = ref(false)
const roiDraft = ref<Roi | null>(null)
/** 平铺整页：把整张图片缩放到当前视口内完整显示 */
const fitMode = ref(false)
const fitStyle = ref<Record<string, string>>({})
const pageScroll = ref<HTMLDivElement | null>(null)
const dragging = ref(false)
const busy = ref(false)
const busyLabel = ref('')
const progress = ref('')
const notice = ref<{ text: string; kind: 'ok' | 'error' } | null>(null)
const mixedInput = ref<HTMLInputElement | null>(null)
const overlayCanvas = ref<HTMLCanvasElement | null>(null)

let seq = 0
let disposed = false
let dragToken = 0
let unlistenDrop: (() => void) | null = null
let noticeTimer: number | undefined
let unlistenCaptured: (() => void) | null = null
let unlistenCancelled: (() => void) | null = null
const pdfDocs = new Map<string, PdfDocumentProxy>()

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif']
const uid = () => `s-${Date.now().toString(36)}-${(seq++).toString(36)}`

const activeItem = computed(() => items.value.find((i) => i.id === activeId.value) || null)
const activeIndex = computed(() => items.value.findIndex((i) => i.id === activeId.value))
const prevItem = computed(() => activeIndex.value > 0 ? items.value[activeIndex.value - 1]! : null)
const nextItem = computed(() => activeIndex.value >= 0 && activeIndex.value < items.value.length - 1 ? items.value[activeIndex.value + 1]! : null)
const checkedItems = computed(() => items.value.filter((i) => i.checked))
const queueTargets = computed(() => checkedItems.value.length ? checkedItems.value : items.value)
/** 批量识别只处理未识别过的页面；已完成的保留结果与编辑，失败的可重试 */
const batchTargets = computed(() => queueTargets.value.filter((i) => i.status === 'idle' || i.status === 'error'))
const busyDisabled = computed(() => busy.value)
/** 只导出当前显示的这一页，且必须是本页已识别并确有文字 */
const canExport = computed(() => !!activeItem.value && activeItem.value.status === 'done' && activeItem.value.lines.length > 0)
const textEdited = computed(() => !!activeItem.value && activeItem.value.flowText !== activeItem.value.rawText)
const charCount = computed(() => (activeItem.value?.flowText || '').replace(/\s/g, '').length)

const filteredLines = computed(() => {
  const item = activeItem.value
  if (!item) return []
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return item.lines
  return item.lines.filter((l) => l.text.toLowerCase().includes(q))
})

const paragraphs = computed(() => {
  const item = activeItem.value
  if (!item) return []
  const q = searchQuery.value.trim().toLowerCase()
  return String(item.flowText || '')
    .split(/\n+/)
    .map((text, i) => ({ key: `p-${i}`, text: text.trim() }))
    .filter((p) => p.text && (!q || p.text.toLowerCase().includes(q)))
})

function showNotice(text: string, kind: 'ok' | 'error' = 'ok'): void {
  notice.value = { text, kind }
  if (noticeTimer) window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => { notice.value = null }, 5000)
}

function dataUrlBytes(url: string): Uint8Array {
  const bin = atob(url.slice(url.indexOf(',') + 1))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/* ---------------- 导入 ---------------- */

async function decodeBitmap(bytes: Uint8Array): Promise<ImageBitmap> {
  return createImageBitmap(new Blob([bytes as BlobPart]))
}

async function addBytes(name: string, bytes: Uint8Array): Promise<void> {
  const ext = extOf(name)
  if (ext === 'pdf') {
    await addPdfBytes(name, bytes)
    return
  }
  if (!IMAGE_EXTS.includes(ext)) {
    showNotice(`${name}：暂不支持该图片格式（tif/tiff 浏览器无法解码）`, 'error')
    return
  }
  let bitmap: ImageBitmap
  try {
    bitmap = await decodeBitmap(bytes)
  } catch {
    showNotice(`${name}：图片解码失败（tif/tiff 需先转成 PNG/JPG）`, 'error')
    return
  }
  const item: ScanItem = {
    id: uid(), name, ext,
    pageIndex: 0, width: bitmap.width, height: bitmap.height, bytes,
    url: URL.createObjectURL(new Blob([bytes as BlobPart])),
    status: 'idle', error: '', elapsedMs: 0, allLines: [], lines: [], flowText: '', rawText: '',
    roi: [], checked: false,
  }
  bitmap.close()
  items.value = [...items.value, item]
  activeId.value = item.id
  showNotice(`已添加 ${name}`)
}

async function addPdfBytes(name: string, bytes: Uint8Array): Promise<void> {
  let doc: PdfDocumentProxy
  try {
    // pdfjs 会 detach 传入 buffer，必须给副本
    doc = await pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise
  } catch (error) {
    showNotice(`${name}：PDF 解析失败（${error instanceof Error ? error.message : String(error)}）`, 'error')
    return
  }
  pdfDocs.set(name, doc)
  const created: ScanItem[] = []
  for (let p = 1; p <= doc.numPages; p++) {
    try {
      const page = await doc.getPage(p)
      const base = page.getViewport({ scale: 1 })
      const scale = Math.min(2.4, 2000 / Math.max(1, base.width, base.height))
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.ceil(viewport.width))
      canvas.height = Math.max(1, Math.ceil(viewport.height))
      const ctx = canvas.getContext('2d')
      if (!ctx) continue
      await page.render({ canvasContext: ctx, viewport }).promise
      const pageBytes = dataUrlBytes(canvas.toDataURL('image/png'))
      created.push({
        id: uid(), name: `${name} · 第 ${p} 页`, ext: 'png',
        pageIndex: p - 1, width: canvas.width, height: canvas.height, bytes: pageBytes,
        url: URL.createObjectURL(new Blob([pageBytes as BlobPart])),
        status: 'idle', error: '', elapsedMs: 0, allLines: [], lines: [], flowText: '', rawText: '',
        roi: [], checked: false,
      })
    } catch {
      // 单页渲染失败不阻塞其余页
    }
  }
  if (!created.length) {
    showNotice(`${name}：没有可渲染的页面`, 'error')
    return
  }
  items.value = [...items.value, ...created]
  activeId.value = created[0]!.id
  showNotice(`已添加 ${name}：${created.length} 页`)
}

function onFileChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  void addFiles(files)
}

async function addFiles(files: File[]): Promise<void> {
  for (const file of files) {
    try {
      await addBytes(file.name, new Uint8Array(await file.arrayBuffer()))
    } catch (error) {
      showNotice(`${file.name}：${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }
}

async function addPaths(paths: string[]): Promise<void> {
  for (const path of paths) {
    const name = path.split(/[\\/]/).pop() || path
    try {
      await addBytes(name, await readBytes(path))
    } catch (error) {
      showNotice(`${name}：${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }
}

/**
 * 手动截图：请求 Rust 显示全屏选区层（隐藏本应用窗口），用户按住拖拽框选，
 * 松手后 Rust 抓取该区域并广播 snip-captured 事件（PNG base64），这里入队。
 * Esc / 右键 / 过小选区会广播 snip-cancelled，据此复位忙碌状态。
 */
async function captureScreen(): Promise<void> {
  if (busy.value) return
  busy.value = true
  busyLabel.value = '等待手动截图…'
  showNotice('窗口即将隐藏，按住鼠标拖拽框选要识别的区域', 'ok')
  // 留一点时间让提示可见，再由 Rust 隐藏窗口、显示选区层
  await new Promise((resolve) => setTimeout(resolve, 900))
  try {
    await startRegionSnip()
  } catch (error) {
    busy.value = false
    busyLabel.value = ''
    showNotice(`截图失败：${error instanceof Error ? error.message : String(error)}`, 'error')
  }
}

function onSnipCaptured(shot: ScreenShot): void {
  busy.value = false
  busyLabel.value = ''
  const bytes = dataUrlBytes(`data:image/png;base64,${shot.b64}`)
  void addBytes(`手动截图-${new Date().toLocaleTimeString('zh-CN', { hour12: false })}.png`, bytes)
}

function onSnipCancelled(): void {
  busy.value = false
  busyLabel.value = ''
}

function removeItem(id: string): void {
  const idx = items.value.findIndex((i) => i.id === id)
  if (idx < 0) return
  const wasActive = activeId.value === id
  // 关闭当前图后优先切到它的下一张，没有下一张再退到上一张
  const nextId = items.value[idx + 1]?.id || items.value[idx - 1]?.id || ''
  URL.revokeObjectURL(items.value[idx]!.url)
  items.value = items.value.filter((i) => i.id !== id)
  if (wasActive) activeId.value = nextId
  nextTick(redrawOverlay)
}

function closeActive(): void {
  if (!activeItem.value) return
  removeItem(activeItem.value.id)
}

function clearAll(): void {
  for (const item of items.value) URL.revokeObjectURL(item.url)
  items.value = []
  activeId.value = ''
  pdfDocs.clear()
  nextTick(redrawOverlay)
  showNotice('已清空扫描队列')
}

/** 顶栏按钮调用：添加 / 截图 / 清空 / 队列计数 */
defineExpose({
  openAddPicker: () => mixedInput.value?.click(),
  captureScreen,
  clearAll,
  getItemCount: () => items.value.length,
})

/* ---------------- 拖放 ---------------- */

function attachDragListener(): void {
  const token = ++dragToken
  void getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload
    if (payload.type === 'enter') dragging.value = true
    else if (payload.type === 'leave') dragging.value = false
    else if (payload.type === 'drop') {
      dragging.value = false
      const paths = (payload as { paths?: string[] }).paths ?? []
      if (paths.length) void addPaths(paths)
    }
  }).then((unlisten) => {
    if (disposed || token !== dragToken || unlistenDrop) unlisten()
    else unlistenDrop = unlisten
  }).catch(() => { /* 非 Tauri 环境由 HTML5 拖放兜底 */ })
}

function detachDragListener(): void {
  dragToken++
  unlistenDrop?.()
  unlistenDrop = null
}

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  dragging.value = true
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  dragging.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (files.length) void addFiles(files)
}

/* ---------------- 识别 ---------------- */

/** 框选的是「不识别的区域」：文字行中心落在任一排除框内则丢弃 */
function lineExcluded(item: ScanItem, box: { x1: number; y1: number; x2: number; y2: number }): boolean {
  if (!item.roi.length) return false
  const cx = (box.x1 + box.x2) / 2
  const cy = (box.y1 + box.y2) / 2
  return item.roi.some((roi) => cx >= roi.x1 && cx <= roi.x2 && cy >= roi.y1 && cy <= roi.y2)
}

/**
 * 从留存的完整识别行重新套用排除区域。
 * 之前取消/清除框选只删了红框，不恢复文字，导致顶部几行「明明识别了却不见了」。
 * 现在框选变更即时生效：加框即过滤、取消即恢复，无需重新识别。
 */
function applyRoiFilter(item: ScanItem): void {
  if (!item.allLines.length) return
  const wasEdited = item.flowText !== item.rawText
  item.lines = item.allLines.filter((l) => !lineExcluded(item, l.box))
  const flow = buildFlowFromBlocks(item.lines)
  item.rawText = String(flow.text || '')
  item.flowText = item.rawText
  if (wasEdited) showNotice('排除区域已变更，文本已按当前选区重建（手动编辑已还原）')
  redrawOverlay()
}

async function recognizeOne(item: ScanItem): Promise<void> {
  if (item.status === 'recognizing') return
  item.status = 'recognizing'
  item.error = ''
  const started = performance.now()
  try {
    const res = await ocrRecognize(bytesToBase64(item.bytes))
    if (res.code === 101) {
      item.allLines = []
      item.lines = []
      item.flowText = ''
      item.rawText = ''
      item.status = 'done'
      item.elapsedMs = Math.round(performance.now() - started)
      showNotice(`${item.name}：未识别到文字`)
      return
    }
    if (res.code !== 100) throw new Error((res as any).error || `引擎返回 ${res.code}`)

    const all: OcrLineView[] = res.lines.map((line, i) => ({
      ...line,
      id: `${item.id}-l${i}`,
      box: { ...line.box },
      pts: line.pts,
    }))
    const lines = all.filter((l) => !lineExcluded(item, l.box))
    const flow = buildFlowFromBlocks(lines)
    item.allLines = all
    item.lines = lines
    item.rawText = String(flow.text || '')
    item.flowText = item.rawText
    item.elapsedMs = Math.round(performance.now() - started)
    item.status = 'done'
    focusLineId.value = ''
  } catch (error) {
    item.status = 'error'
    item.error = error instanceof Error ? error.message : String(error)
    showNotice(`${item.name}：识别失败（${item.error}）`, 'error')
  }
  nextTick(redrawOverlay)
}

async function recognizeActive(): Promise<void> {
  const item = activeItem.value
  if (!item || busy.value) return
  busy.value = true
  busyLabel.value = '正在识别…'
  try {
    await recognizeOne(item)
  } finally {
    busy.value = false
    busyLabel.value = ''
  }
}

/** 批量队列：引擎串行复用，必须排队，不能并发 */
async function recognizeBatch(): Promise<void> {
  if (busy.value) return
  const targets = batchTargets.value
  if (!targets.length) {
    showNotice('没有待识别的页面，已识别的页面不会重复识别', 'error')
    return
  }
  busy.value = true
  busyLabel.value = '批量识别中'
  try {
    for (let i = 0; i < targets.length; i++) {
      if (disposed) break
      progress.value = `${i + 1} / ${targets.length} · ${targets[i]!.name}`
      activeId.value = targets[i]!.id
      await recognizeOne(targets[i]!)
    }
    showNotice(`批量识别完成：${targets.length} 页`)
  } finally {
    busy.value = false
    busyLabel.value = ''
    progress.value = ''
  }
}

/* ---------------- 叠加框 ---------------- */

function redrawOverlay(): void {
  const canvas = overlayCanvas.value
  const item = activeItem.value
  if (!canvas || !item) return
  canvas.width = item.width
  canvas.height = item.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.clearRect(0, 0, canvas.width, canvas.height)

  const q = searchQuery.value.trim().toLowerCase()
  for (const line of item.lines) {
    const b = line.box
    if (!b || b.x2 <= b.x1 || b.y2 <= b.y1) continue
    const low = line.score < 0.6
    const matched = q && line.text.toLowerCase().includes(q)
    const focused = focusLineId.value === line.id
    ctx.lineWidth = focused ? Math.max(2.5, item.width / 400) : Math.max(1.5, item.width / 700)
    ctx.strokeStyle = focused ? '#2e9e6b' : matched ? '#8b5cf6' : low ? '#c47a18' : '#356f96'
    ctx.fillStyle = focused ? 'rgba(46,158,107,.24)' : matched ? 'rgba(139,92,246,.18)' : 'rgba(53,111,150,.08)'
    if (Array.isArray(line.pts) && line.pts.length === 4) {
      const poly = expandQuad(line.pts, 1)
      ctx.beginPath()
      poly.forEach((p: number[], i: number) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])))
      ctx.closePath()
      ctx.fill()
      ctx.stroke()
    } else {
      ctx.fillRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1)
      ctx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1)
    }
  }

  const rois = roiDraft.value ? [...item.roi, roiDraft.value] : item.roi
  if (rois.length) {
    ctx.save()
    ctx.setLineDash([8, 5])
    ctx.lineWidth = Math.max(1.5, item.width / 700)
    ctx.strokeStyle = '#d9534f'
    ctx.fillStyle = 'rgba(217,83,79,.10)'
    for (const roi of rois) {
      ctx.fillRect(roi.x1, roi.y1, roi.x2 - roi.x1, roi.y2 - roi.y1)
      ctx.strokeRect(roi.x1, roi.y1, roi.x2 - roi.x1, roi.y2 - roi.y1)
    }
    ctx.restore()
  }
}

function focusLine(line: OcrLineView): void {
  focusLineId.value = focusLineId.value === line.id ? '' : line.id
}

function restoreText(): void {
  const item = activeItem.value
  if (!item) return
  item.flowText = item.rawText
  showNotice('已还原为本次识别的原始文本')
}

/* ---------------- 区域框选 ---------------- */

function pointerPos(event: PointerEvent): { x: number; y: number } | null {
  const canvas = overlayCanvas.value
  if (!canvas) return null
  const rect = canvas.getBoundingClientRect()
  return {
    x: (event.clientX - rect.left) / rect.width * canvas.width,
    y: (event.clientY - rect.top) / rect.height * canvas.height,
  }
}

function onPointerDown(event: PointerEvent): void {
  if (!roiMode.value) return
  const p = pointerPos(event)
  if (!p) return
  // 在已有排除框内按下 = 取消该区域（不开始新框选）
  const item = activeItem.value
  if (item) {
    const idx = item.roi.findIndex((roi) => p.x >= roi.x1 && p.x <= roi.x2 && p.y >= roi.y1 && p.y <= roi.y2)
    if (idx >= 0) {
      item.roi.splice(idx, 1)
      showNotice(`已取消第 ${idx + 1} 个排除区域，剩余 ${item.roi.length} 个`)
      applyRoiFilter(item)
      return
    }
  }
  roiDraft.value = { x1: p.x, y1: p.y, x2: p.x, y2: p.y }
  overlayCanvas.value?.setPointerCapture(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  if (!roiMode.value || !roiDraft.value) return
  const p = pointerPos(event)
  if (!p) return
  roiDraft.value = { ...roiDraft.value, x2: p.x, y2: p.y }
  redrawOverlay()
}

function onPointerUp(): void {
  if (!roiMode.value || !roiDraft.value) return
  const r = roiDraft.value
  const item = activeItem.value
  if (Math.abs(r.x2 - r.x1) > 8 && Math.abs(r.y2 - r.y1) > 8) {
    if (item) {
      item.roi.push({
        x1: Math.max(0, Math.min(r.x1, r.x2)),
        y1: Math.max(0, Math.min(r.y1, r.y2)),
        x2: Math.min(item.width, Math.max(r.x1, r.x2)),
        y2: Math.min(item.height, Math.max(r.y1, r.y2)),
      })
      showNotice(`已添加第 ${item.roi.length} 个排除区域，可继续框选；点击已选区域可取消`)
    }
  }
  roiDraft.value = null
  // 保持框选模式，支持连续多次选区；Esc 退出框选
  if (item) applyRoiFilter(item)
  else redrawOverlay()
}

/** Esc：取消草稿并退出框选模式 */
function onKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !roiMode.value) return
  roiDraft.value = null
  roiMode.value = false
  showNotice('已退出框选')
  redrawOverlay()
}

/** 撤销最近添加的一个排除区域（工具栏按钮，不再提供右键菜单与全部清除） */
function undoLastRoi(): void {
  const item = activeItem.value
  if (!item || !item.roi.length) return
  item.roi.pop()
  roiDraft.value = null
  showNotice(`已撤销最近一个排除区域，剩余 ${item.roi.length} 个`)
  applyRoiFilter(item)
}

/* ---------------- 平铺整页 ---------------- */

/** 显示模式切换：false = 按宽显示（默认），true = 平铺整页 */
function setFit(mode: boolean): void {
  fitMode.value = mode
  nextTick(applyFit)
}

/** 平铺：按视口可用区域等比缩放，让整张图完整显示；关闭后恢复默认按宽适配 */
function applyFit(): void {
  const item = activeItem.value
  const scroll = pageScroll.value
  if (!item || !scroll) return
  if (!fitMode.value) {
    fitStyle.value = {}
    return
  }
  const availW = Math.max(60, scroll.clientWidth - 36)
  const availH = Math.max(60, scroll.clientHeight - 34)
  const scale = Math.min(availW / item.width, availH / item.height, 1)
  fitStyle.value = { width: `${Math.floor(item.width * scale)}px` }
}

/* ---------------- 导出 TXT ---------------- */

async function exportText(): Promise<void> {
  const item = activeItem.value
  if (!canExport.value || !item) {
    showNotice('当前图片还没有识别结果，请先识别本页', 'error')
    return
  }
  const baseName = item.name.replace(/\.[^.]+$/, '') || 'OCR识别结果'
  const target = await save({
    title: '导出 OCR 文本',
    defaultPath: `${baseName}.txt`,
    filters: [{ name: 'TXT', extensions: ['txt'] }],
  })
  if (!target) return
  // 只写当前显示图片的文字，避免混入其他页的内容
  const text = item.flowText || ''
  try {
    await writeBytes(target, new TextEncoder().encode(text))
    showNotice(`已导出「${item.name}」的文字`)
  } catch (error) {
    showNotice(`导出失败：${error instanceof Error ? error.message : String(error)}`, 'error')
  }
}

/* ---------------- 生命周期 ---------------- */

watch(activeId, () => { focusLineId.value = ''; nextTick(() => { redrawOverlay(); applyFit() }) })
// 拖拽侧栏或缩放窗口后，平铺状态重新计算
watch(() => [props.ctxWidth, props.toolsWidth], () => nextTick(applyFit))

function onWindowResize(): void {
  nextTick(applyFit)
}
watch([searchQuery, focusLineId], () => nextTick(redrawOverlay))

onMounted(() => {
  disposed = false
  window.addEventListener('resize', onWindowResize)
  window.addEventListener('keydown', onKeyDown)
  attachDragListener()
  // 选区截图结果由 Rust 广播；本视图常驻 KeepAlive，监听挂到卸载为止
  void listen<ScreenShot>('snip-captured', (e) => onSnipCaptured(e.payload))
    .then((un) => { unlistenCaptured = un })
  void listen('snip-cancelled', () => onSnipCancelled())
    .then((un) => { unlistenCancelled = un })
  void ocrAvailable().then((ok) => {
    engineReady.value = ok
    if (!ok) showNotice('未找到 RapidOCR-json 引擎，识别功能不可用', 'error')
  }).catch(() => { engineReady.value = false })
})
onActivated(() => attachDragListener())
onDeactivated(() => detachDragListener())
onBeforeUnmount(() => {
  disposed = true
  window.removeEventListener('resize', onWindowResize)
  window.removeEventListener('keydown', onKeyDown)
  unlistenCaptured?.()
  unlistenCaptured = null
  unlistenCancelled?.()
  unlistenCancelled = null
  detachDragListener()
  if (noticeTimer) window.clearTimeout(noticeTimer)
  for (const item of items.value) URL.revokeObjectURL(item.url)
  for (const doc of pdfDocs.values()) void doc.destroy()
})
</script>

<template>
  <div class="ocr-scan" :class="{ 'queue-hidden': props.queueCollapsed, 'tools-hidden': props.toolsCollapsed, dragging }"
    @dragover="onDragOver" @dragleave.prevent="dragging = false" @drop="onDrop">
    <aside v-if="!props.queueCollapsed" class="scan-queue" :style="{ width: `${props.ctxWidth || 250}px` }">
      <div class="queue-head">
        <strong>扫描队列</strong>
        <span>{{ items.length }} 页</span>
      </div>
      <input ref="mixedInput" type="file" multiple accept="image/*,.pdf" hidden @change="onFileChange" />
      <div class="queue-list">
        <div v-for="item in items" :key="item.id" class="queue-item" :class="{ active: item.id === activeId }"
          @click="activeId = item.id">
          <input type="checkbox" v-model="item.checked" @click.stop />
          <div class="queue-thumb"><img :src="item.url" alt="" /></div>
          <div class="queue-meta">
            <span class="queue-name">{{ item.name }}</span>
            <small>
              <span v-if="item.status === 'done'" class="ok">{{ item.lines.length }} 行</span>
              <span v-else-if="item.status === 'recognizing'" class="ing">识别中</span>
              <span v-else-if="item.status === 'error'" class="bad">识别失败</span>
              <span v-else>待识别</span>
            </small>
          </div>
          <button class="queue-del" @click.stop="removeItem(item.id)"><X :size="12" /></button>
        </div>
        <div v-if="!items.length" class="queue-empty">
          <ScanLine :size="22" />
          <p>添加图片、PDF 或剪贴板截图</p>
          <small>也可直接拖入窗口</small>
        </div>
      </div>
      <div class="queue-foot">
        <button class="wide-btn primary" :disabled="busyDisabled || !batchTargets.length" @click="recognizeBatch">
          <Play :size="14" /> {{ checkedItems.length ? `识别选中 ${batchTargets.length} 页` : `全部识别 ${batchTargets.length} 页` }}
        </button>
        <span v-if="progress" class="queue-progress">{{ progress }}</span>
      </div>
    </aside>

    <section class="scan-main">
      <div class="scan-toolbar">
        <button class="icon-tool" aria-label="识别本页" :disabled="busyDisabled || !activeItem" @click="recognizeActive"><Play :size="15" /></button>
        <button class="icon-tool" :class="{ on: roiMode }" aria-label="框选不识别的区域（可多次框选，点击已有区域取消）" :disabled="busyDisabled || !activeItem" @click="roiMode = !roiMode; roiDraft = null; redrawOverlay()">
          <ScanLine :size="15" />
        </button>
        <button v-if="activeItem?.roi.length" class="icon-tool" aria-label="撤销最近一个排除区域" :disabled="busyDisabled" @click="undoLastRoi"><Undo2 :size="15" /></button>
        <span class="tool-sep"></span>
        <button class="icon-tool" aria-label="下载本页文字" :disabled="busyDisabled || !canExport" @click="exportText"><Download :size="15" /></button>
        <button class="icon-tool tool-fit" :class="{ on: fitMode }" :aria-label="fitMode ? '平铺整页（点击切换为按宽显示）' : '按宽显示（点击切换为平铺整页）'" :disabled="!activeItem" @click="setFit(!fitMode)">
          <Scan v-if="fitMode" :size="15" />
          <Fullscreen v-else :size="15" />
        </button>
        <button class="icon-tool tool-close" aria-label="关闭当前图片" :disabled="!activeItem" @click="closeActive"><X :size="15" /></button>
      </div>

      <div class="scan-stage">
        <template v-if="activeItem">
          <div class="page-scroll" ref="pageScroll" :class="{ fit: fitMode }">
            <div class="page-frame">
              <img :src="activeItem.url" alt="扫描页面" draggable="false" :style="fitStyle" />
              <canvas ref="overlayCanvas" class="overlay" :class="{ drawing: roiMode }"
                @pointerdown="onPointerDown" @pointermove="onPointerMove" @pointerup="onPointerUp" />
            </div>
          </div>
        </template>
        <div v-else class="stage-empty">
          <ScanLine :size="34" />
          <strong>OCR 扫描</strong>
          <p>拖入图片 / PDF，或手动框选截图</p>
          <small>识别与文本整理全部在本机完成，文字不会上传</small>
          <div class="empty-actions">
            <button class="primary" @click="mixedInput?.click()"><ImagePlus :size="15" /> 添加图片或 PDF</button>
            <button @click="captureScreen"><Crop :size="15" /> 手动截图</button>
          </div>
        </div>
        <div v-if="activeItem" class="scan-statusbar">
          <div class="status-info">
            <span class="status-name">{{ activeItem.name }}</span>
            <span class="status-dot"></span>
            <span>{{ activeItem.ext.toUpperCase() }}</span>
            <span class="status-dot"></span>
            <span>{{ activeItem.width }}×{{ activeItem.height }}</span>
            <span class="status-dot"></span>
            <span>{{ activeItem.lines.length }} 行</span>
            <span v-if="activeItem.roi.length" class="chip roi">排除区域 ×{{ activeItem.roi.length }}</span>
            <span v-if="activeItem.status === 'error'" class="chip bad">识别失败</span>
          </div>
          <div class="status-pager" aria-label="页面切换">
            <button class="rt-icon-btn" :disabled="!prevItem" aria-label="上一页" @click="activeId = prevItem!.id"><ChevronLeft :size="15" /></button>
            <span class="rt-page">{{ activeIndex + 1 }} / {{ items.length }}</span>
            <button class="rt-icon-btn" :disabled="!nextItem" aria-label="下一页" @click="activeId = nextItem!.id"><ChevronRight :size="15" /></button>
          </div>
          <div class="status-right">
            <span v-if="activeItem.elapsedMs">{{ activeItem.elapsedMs }} ms</span>
          </div>
        </div>
      </div>

      <div v-if="notice" class="scan-notice" :class="notice.kind">{{ notice.text }}</div>
      <div v-if="busy" class="scan-busy"><LoaderCircle :size="14" class="spin" /> {{ busyLabel }}</div>
    </section>

    <aside v-if="!props.toolsCollapsed" class="scan-tools" :style="{ width: `${props.toolsWidth || 310}px` }">
      <div class="result-tabs">
        <button :class="{ active: resultMode === 'lines' }" @click="resultMode = 'lines'">按行</button>
        <button :class="{ active: resultMode === 'paragraphs' }" @click="resultMode = 'paragraphs'">按段落</button>
        <button :class="{ active: resultMode === 'text' }" @click="resultMode = 'text'">全文</button>
      </div>

      <div class="result-summary">
        <span>{{ activeItem?.lines.length || 0 }} 行</span>
        <span class="dot">·</span>
        <span>{{ charCount }} 字</span>
        <span v-if="textEdited" class="edited">已编辑</span>
      </div>

      <div class="search-row">
        <Search :size="13" />
        <input v-model="searchQuery" :placeholder="resultMode === 'text' ? '全文视图不支持筛选，请在编辑器中查找' : '搜索文字'" :disabled="resultMode === 'text'" />
      </div>

      <div v-if="resultMode === 'lines'" class="result-list">
        <button v-for="line in filteredLines" :key="line.id" class="line-row"
          :class="{ focused: focusLineId === line.id, dim: line.score < 0.6 }" @click="focusLine(line)">
          <span class="line-score">{{ Math.round(line.score * 100) }}</span>
          <span class="line-text">{{ line.text }}</span>
        </button>
        <div v-if="!filteredLines.length" class="tool-empty">
          {{ activeItem?.status === 'done' ? (activeItem.lines.length ? '没有匹配的文字' : '本页没有识别到文字') : '点击「识别本页」或「全部识别」' }}
        </div>
      </div>

      <div v-else-if="resultMode === 'paragraphs'" class="result-list">
        <div v-for="(para, i) in paragraphs" :key="para.key" class="para-row">
          <span class="para-index">{{ i + 1 }}</span>
          <span class="para-text">{{ para.text }}</span>
        </div>
        <div v-if="!paragraphs.length" class="tool-empty">
          {{ activeItem?.status === 'done' ? '本页没有识别到文字' : '点击「识别本页」或「全部识别」' }}
        </div>
      </div>

      <div v-else class="text-pane">
        <div class="text-pane-head">
          <span>可直接编辑；导出的 TXT 使用此文本</span>
          <button v-if="textEdited" class="link-btn" @click="restoreText">还原原文</button>
        </div>
        <textarea :value="activeItem?.flowText || ''" :disabled="!activeItem"
          spellcheck="false" placeholder="识别后可在此编辑全文" @input="activeItem && (activeItem.flowText = ($event.target as HTMLTextAreaElement).value)" />
      </div>

      <div class="engine-foot">
        <i :class="{ off: !engineReady }"></i>
        {{ engineReady ? 'RapidOCR 引擎已就绪' : 'RapidOCR 引擎不可用' }}
        <span>中文 PP-OCRv4</span>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.ocr-scan { height: 100%; display: flex; min-height: 0; background: var(--bg); }
.ocr-scan.dragging { outline: 2px dashed var(--accent); outline-offset: -4px; }
.scan-queue { width: 250px; flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel); border-right: 1px solid var(--border); }
.queue-head { height: 38px; flex: none; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; border-bottom: 1px solid var(--border); }
.queue-head strong { font-size: 13px; font-weight: 500; }
.queue-head span { color: var(--muted); font-size: 11px; }
.queue-list { flex: 1; overflow-y: auto; padding: 6px; }
.queue-item { display: flex; align-items: center; gap: 6px; padding: 6px; border-radius: 8px; cursor: pointer; }
.queue-item:hover { background: var(--panel-alt); }
.queue-item.active { background: var(--accent-soft); }
.queue-thumb { width: 34px; height: 34px; flex: none; border: 1px solid var(--border); border-radius: 5px; overflow: hidden; background: #fff; }
.queue-thumb img { width: 100%; height: 100%; object-fit: contain; }
.queue-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.queue-name { font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.queue-meta small { font-size: 10px; color: var(--muted); }
.queue-meta .ok { color: var(--green); }
.queue-meta .bad { color: var(--red); }
.queue-meta .ing { color: var(--accent); }
.queue-del { border: none; background: transparent; color: #a3afbd; padding: 2px; }
.queue-del:hover { color: var(--red); }
.queue-empty { padding: 36px 12px; text-align: center; color: var(--muted); }
.queue-empty p { margin: 10px 0 3px; font-size: 12px; }
.queue-empty small { font-size: 10px; }
.queue-foot { padding: 8px; border-top: 1px solid var(--border); }
.wide-btn { width: 100%; display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px; border: 1px solid var(--border); border-radius: 6px; background: #fff; font-size: 12px; }
.wide-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.queue-progress { display: block; margin-top: 6px; font-size: 10px; color: var(--accent); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.scan-main { flex: 1; min-width: 0; display: flex; flex-direction: column; position: relative; }
.scan-toolbar { height: 36px; flex: none; display: flex; align-items: center; gap: 3px; padding: 0 10px; background: #fff; border-bottom: 1px solid var(--border); }
.icon-tool { width: 26px; height: 26px; flex: none; display: inline-grid; place-items: center; border: none; border-radius: 5px; background: transparent; color: #526273; }
.icon-tool:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent); }
.icon-tool:disabled { color: #c0c9d4; }
.icon-tool.on { background: var(--accent-soft); color: var(--accent); }
.icon-tool.tool-fit { margin-left: auto; }
.icon-tool.tool-fit.on { background: transparent; }
.icon-tool.tool-close:hover:not(:disabled) { background: #fff1f1; color: var(--red); }
.tool-sep { width: 1px; height: 16px; background: var(--border); flex: none; margin: 0 4px; }
.scan-stage { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.chip { padding: 2px 6px; border-radius: 9px; font-size: 10px; }
.chip.roi { background: #fff1f1; color: var(--red); }
.chip.bad { background: #fdecec; color: var(--red); }
.page-scroll { flex: 1; min-height: 0; overflow: auto; padding: 10px 18px 24px; display: flex; justify-content: center; align-items: flex-start; }
.page-scroll.fit { align-items: center; }
.page-frame { position: relative; display: inline-block; line-height: 0; background: #fff; border: 1px solid var(--border-strong); }
.page-frame img { display: block; max-width: 100%; height: auto; }
.page-frame .overlay { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.page-frame .overlay.drawing { pointer-events: auto; cursor: crosshair; }
.stage-empty { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--muted); }
.stage-empty strong { font-size: 15px; color: var(--text); font-weight: 500; }
.stage-empty p { margin: 0; font-size: 12px; }
.stage-empty small { font-size: 11px; }
.scan-statusbar { height: 30px; flex: none; display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); align-items: center; gap: 10px; padding: 0 14px; background: #fff; border-top: 1px solid var(--border); font-size: 10px; color: var(--muted); }
.scan-statusbar .status-info { display: flex; align-items: center; gap: 7px; min-width: 0; overflow: hidden; white-space: nowrap; }
.scan-statusbar .status-name { color: #475569; font-weight: 500; max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.scan-statusbar .status-dot { width: 3px; height: 3px; border-radius: 50%; background: #c0c9d4; flex: none; }
.scan-statusbar .status-pager { display: flex; align-items: center; gap: 3px; justify-self: center; flex: none; }
.scan-statusbar .status-pager .rt-icon-btn { width: 24px; height: 24px; }
.scan-statusbar .status-right { justify-self: end; font-variant-numeric: tabular-nums; }
.scan-notice { position: absolute; left: 50%; bottom: 14px; transform: translateX(-50%); z-index: 10; max-width: 80%; padding: 7px 12px; border-radius: 8px; font-size: 11px; background: #fff; border: 1px solid var(--border); box-shadow: 0 6px 18px rgba(15,23,42,.1); }
.scan-notice.error { border-color: var(--red); color: var(--red); }
.scan-busy { position: absolute; right: 12px; top: 48px; z-index: 10; display: flex; align-items: center; gap: 6px; padding: 5px 9px; border-radius: 7px; background: #fff; border: 1px solid var(--border); color: var(--accent); font-size: 11px; }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.scan-tools { width: 310px; flex: none; display: flex; flex-direction: column; min-height: 0; background: var(--panel); border-left: 1px solid var(--border); }
.result-tabs { height: 38px; flex: none; display: flex; border-bottom: 1px solid var(--border); }
.result-tabs button { flex: 1; border: none; border-bottom: 2px solid transparent; background: transparent; color: var(--muted); font-size: 12px; }
.result-tabs button.active { color: var(--accent); border-bottom-color: var(--accent); }
.result-summary { flex: none; display: flex; align-items: center; gap: 5px; padding: 8px 10px 0; font-size: 11px; color: var(--muted); }
.result-summary .dot { color: var(--border-strong); }
.result-summary .edited { margin-left: auto; color: var(--amber); }
.search-row { flex: none; display: flex; align-items: center; gap: 5px; padding: 8px 10px; color: var(--muted); }
.search-row input { flex: 1; min-width: 0; font-size: 11px; padding: 5px 7px; }
.result-list { flex: 1; min-height: 0; overflow-y: auto; margin: 0 10px 10px; border: 1px solid var(--border); border-radius: 7px; background: #fff; }
.line-row { width: 100%; display: flex; align-items: flex-start; gap: 6px; padding: 6px 7px; border: none; border-bottom: 1px solid var(--border); background: #fff; text-align: left; font-size: 11px; line-height: 1.45; }
.line-row:last-child { border-bottom: none; }
.line-row:hover, .para-row:hover { background: var(--panel-alt); }
.line-row.focused { background: var(--accent-soft); }
.line-row.dim .line-score { color: var(--amber); }
.line-score { flex: none; width: 24px; color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.line-text { flex: 1; word-break: break-all; }
.para-row { display: flex; align-items: flex-start; gap: 7px; padding: 8px 7px; border-bottom: 1px solid var(--border); font-size: 11px; line-height: 1.6; }
.para-row:last-child { border-bottom: none; }
.para-index { flex: none; width: 18px; color: var(--muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.para-text { flex: 1; word-break: break-word; white-space: pre-wrap; }
.tool-empty { padding: 18px 8px; text-align: center; color: var(--muted); font-size: 11px; }
.text-pane { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; margin: 0 10px 10px; }
.text-pane-head { display: flex; align-items: center; gap: 6px; font-size: 10px; color: var(--muted); }
.link-btn { margin-left: auto; border: none; background: transparent; color: var(--accent); font-size: 11px; padding: 0; }
.text-pane textarea { flex: 1; min-height: 0; resize: none; padding: 8px; border: 1px solid var(--border); border-radius: 7px; font-size: 11px; line-height: 1.7; background: #fff; color: var(--text); }
.text-pane textarea:focus { outline: none; border-color: var(--accent); }
.engine-foot { height: 28px; flex: none; display: flex; align-items: center; gap: 6px; padding: 0 10px; border-top: 1px solid var(--border); font-size: 10px; color: var(--muted); }
.engine-foot i { width: 6px; height: 6px; border-radius: 50%; background: var(--green); }
.engine-foot i.off { background: var(--red); }
.engine-foot span { margin-left: auto; }
</style>
