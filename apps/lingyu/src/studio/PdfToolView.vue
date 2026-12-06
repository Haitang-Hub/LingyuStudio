<script setup lang="ts">
/**
 * 工作室 · PDF 工具（单页）
 *
 * 图片与 PDF 页面统一成一条「页面列表」：
 *  - 每张卡片就是输出的一页（图片页或某份 PDF 的某一页），可拖拽排序、单独旋转、删除
 *  - 可以自由地继续添加图片或 PDF，新页面插入到选中页之后，方便交叉编排
 *  - 支持点选 / 多选 / 全选，右侧「页面整理」对选中页批量旋转、移动、删除
 *  - 右侧页面设置（纸张 / 方向 / 每张纸页数 / 缩放 / 页边距）对整条列表统一生效
 *  - 导出时若已选中页面，则只输出选中页（按列表顺序），否则输出全部
 * 全部本地完成：PDF 页以 Form XObject 复用（矢量不失真），图片原始字节直嵌。
 */
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { save } from '@tauri-apps/plugin-dialog'
import {
  AlertCircle, ArrowLeft, ArrowRight, Check, Eye, FoldVertical, ImagePlus, Layers,
  Minus, Plus, RotateCcw, RotateCw, Trash2, UnfoldVertical, UploadCloud, Wand2, Wrench, X,
} from 'lucide-vue-next'
import { pdfjs } from '@lingyu/engine'
import {
  buildPagesPdf, cmToPt, inspectPdf, pageVisualSize, planPdfLayout, readBytes, writeBytes,
  type PagePdfItem, type PdfFit, type PdfLayoutOptions, type PdfOrientation,
  type PdfPaperSize, type PdfPerSheet,
} from '@lingyu/mask-core'

type PdfDocumentProxy = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>

type PageKind = 'image' | 'pdf'
type ItemStatus = 'loading' | 'ready' | 'error'

interface PageItem {
  id: string
  kind: PageKind
  name: string
  /** 用户旋转角度 0 / 90 / 180 / 270 */
  rotation: number
  /** PDF 原页自带旋转 */
  baseRotation: number
  status: ItemStatus
  error: string
  selected: boolean
  /** 未旋转尺寸：PDF 为 pt，图片为 px */
  width: number
  height: number
  /** 图片：直嵌字节（jpg / png）；经过图片处理后为处理结果 */
  bytes: Uint8Array | null
  format: 'jpg' | 'png'
  /** 图片：处理前的原始字节与格式，「还原 / 再次处理」都以它为源；非图片为 null */
  srcBytes: Uint8Array | null
  srcFormat: 'jpg' | 'png'
  /** 图片是否已应用过去背景 / 文字增强处理（卡片上显示「已处理」角标） */
  enhanced: boolean
  size: number
  url: string
  thumbReady: boolean
  sourceId: string
  sourceName: string
  pageIndex: number
  /** 所属册 id：同一册的连续页面可收起为一张叠放卡（整册拖动 / 展开） */
  booklet?: string
}

interface PdfSource {
  id: string
  name: string
  size: number
  bytes: Uint8Array
  doc: PdfDocumentProxy | null
}

type ThumbSource = HTMLImageElement | HTMLCanvasElement

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'tif', 'tiff']
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  bmp: 'image/bmp', gif: 'image/gif', tif: 'image/tiff', tiff: 'image/tiff',
}
const THUMB_LIMIT = 200
const THUMB_PX = 520

/** 缩略图档位：列数决定单页大小（紧凑 8 / 标准 6 / 大图 4 列） */
type ThumbLevel = 'compact' | 'standard' | 'large'
const THUMB_LEVELS: Array<{ key: ThumbLevel; label: string; cols: number }> = [
  { key: 'compact', label: '紧凑', cols: 8 },
  { key: 'standard', label: '标准', cols: 6 },
  { key: 'large', label: '大图', cols: 4 },
]

const items = ref<PageItem[]>([])
const pdfSources = new Map<string, PdfSource>()
const thumbCache = new Map<string, ThumbSource>()

const options = reactive({
  paper: 'a4' as PdfPaperSize,
  // 默认统一纵向：auto 会按每页内容横竖翻转纸张，生成的 PDF 横竖页混排、比例看着不一致
  orientation: 'portrait' as PdfOrientation,
  perSheet: 1 as PdfPerSheet,
  fit: 'contain' as PdfFit,
  scalePercent: 100,
  marginCm: 0,
})
const quality = ref(0.9)

const dragActive = ref(false)
const thumbLevel = ref<ThumbLevel>('standard')
const gridStyle = computed(() => {
  const level = THUMB_LEVELS.find((l) => l.key === thumbLevel.value) ?? THUMB_LEVELS[1]
  return { '--cols': String(level.cols) }
})
const draggingId = ref<string | null>(null)
const draggingBooklet = ref<string | null>(null)
const dropIndex = ref<number | null>(null)
/** 收起的册 id 集合：收起后整册叠放为一张卡，可展开 */
const collapsedBooklets = ref(new Set<string>())
const busy = ref(false)
const notice = ref<{ text: string; kind: 'ok' | 'error' } | null>(null)
/** 混合添加入口：一个文件选择器同时收图片与 PDF */
const mixedInput = ref<HTMLInputElement | null>(null)

/** 顶部工具栏可收起（与浏览页共用同一状态） */
const props = defineProps<{
  toolsCollapsed?: boolean
  /** 右侧工具栏宽度，与浏览页共用，由 App.vue 的拖拽把手控制 */
  toolsWidth?: number
}>()

let seq = 0
let disposed = false
let unlistenDrop: (() => void) | null = null
let dragToken = 0
let thumbToken = 0
let noticeTimer: number | undefined
let suppressClick = false

const imageCount = computed(() => items.value.filter((item) => item.kind === 'image').length)
const pdfCount = computed(() => items.value.filter((item) => item.kind === 'pdf').length)
const selectedItems = computed(() => items.value.filter((item) => item.selected))
const selectedCount = computed(() => selectedItems.value.length)
const allSelected = computed(() => items.value.length > 0 && selectedCount.value === items.value.length)
const exportItems = computed(() => items.value)
const exportReady = computed(() => exportItems.value.filter((item) => item.status === 'ready'))
const totalSize = computed(() => items.value.reduce((sum, item) => sum + item.size, 0))

const marginPt = computed(() => cmToPt(options.marginCm))
const layoutOptions = computed<PdfLayoutOptions>(() => ({
  paper: options.paper,
  orientation: options.orientation,
  perSheet: options.perSheet,
  fit: options.fit,
  scalePercent: options.scalePercent,
  marginPt: marginPt.value,
  pageRange: '',
}))
const sheetCount = computed(() => {
  const list = exportReady.value
  if (!list.length) return 0
  return planPdfLayout(list.map((item) => pageVisualSize(item)), layoutOptions.value).length
})
const canExport = computed(() => !busy.value && exportReady.value.length > 0)
const itemCount = computed(() => items.value.length)
/** 导出与效果预览共用的最终页面列表（保证预览与导出完全一致） */
const readyItems = computed(() => exportItems.value.filter((item) => item.status === 'ready' && (item.kind === 'pdf' || item.bytes)))
const exportList = computed(() => readyItems.value.map(toPdfItem).filter((item): item is PagePdfItem => !!item))

/* ---------------- 成册（收起 / 展开） ---------------- */

/** 网格渲染块：连续且同册的页面在收起时合并为一个块（叠放卡） */
interface RenderBlock {
  key: string
  /** items 中的起始下标（拖拽落点 / 移动按钮用） */
  start: number
  /** 封面页（单页时即该页本身） */
  item: PageItem
  bookletId: string | null
  members: PageItem[]
  /** 是否渲染为收起的册 */
  stack: boolean
  /** 展开的册的第一页（显示「收起」按钮） */
  bookletHead: boolean
}

const renderBlocks = computed<RenderBlock[]>(() => {
  const blocks: RenderBlock[] = []
  const list = items.value
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!
    const bid = item.booklet ?? null
    const collapsed = bid !== null && collapsedBooklets.value.has(bid)
    const prev = blocks[blocks.length - 1]
    if (collapsed && prev && prev.bookletId === bid) {
      prev.members.push(item)
      continue
    }
    blocks.push({
      key: item.id,
      start: i,
      item,
      bookletId: bid,
      members: [item],
      stack: collapsed,
      bookletHead: bid !== null && (i === 0 || list[i - 1]!.booklet !== bid),
    })
  }
  return blocks
})

let bookletSeq = 0

function newBookletId(): string {
  return `bk-${Date.now().toString(36)}-${(bookletSeq++).toString(36)}`
}

/** 折叠结构变化后 canvas 可能重建，等渲染完重绘缩略图 */
function refreshThumbsAfterFold(): void {
  void nextTick(() => { void renderAllThumbs() })
}

function foldBooklet(bid: string): void {
  const next = new Set(collapsedBooklets.value)
  next.add(bid)
  collapsedBooklets.value = next
  refreshThumbsAfterFold()
}

function unfoldBooklet(bid: string): void {
  const next = new Set(collapsedBooklets.value)
  next.delete(bid)
  collapsedBooklets.value = next
  refreshThumbsAfterFold()
}

/** 一键展开：所有收起的册恢复为分页显示（保留册归属，可再收起） */
function unfoldAll(): void {
  if (!collapsedBooklets.value.size) {
    showNotice('当前没有收起的册', 'error')
    return
  }
  collapsedBooklets.value = new Set()
  refreshThumbsAfterFold()
  showNotice('已展开全部册')
}

/** 选中页收成册：页面必须连续排列，收起为一张叠放卡 */
function groupSelection(): void {
  const picked = selectedItems.value
  if (picked.length < 2) {
    showNotice('请先选中至少 2 页再收成册', 'error')
    return
  }
  const ids = new Set(picked.map((item) => item.id))
  const first = items.value.findIndex((item) => ids.has(item.id))
  let end = first
  while (end + 1 < items.value.length && ids.has(items.value[end + 1]!.id)) end++
  if (end - first + 1 !== picked.length) {
    showNotice('收成册的页面需要连续排列，可先用「移到最前 / 最后」整理', 'error')
    return
  }
  const bid = newBookletId()
  for (const item of picked) item.booklet = bid
  foldBooklet(bid)
  showNotice(`已把 ${picked.length} 页收成一册`)
}

/** 展开所选的册：恢复为独立页面 */
function ungroupSelection(): void {
  const bids = new Set<string>()
  for (const item of selectedItems.value) {
    if (item.booklet) bids.add(item.booklet)
  }
  if (!bids.size) {
    showNotice('选中的页面不在任何册里', 'error')
    return
  }
  for (const item of items.value) {
    if (item.booklet && bids.has(item.booklet)) item.booklet = undefined
  }
  const next = new Set(collapsedBooklets.value)
  for (const bid of bids) next.delete(bid)
  collapsedBooklets.value = next
  refreshThumbsAfterFold()
  showNotice('已展开所选的册')
}

/** 按来源成册：同一份 PDF 的连续页各自成册，连续 ≥2 张图片成册，全部收起 */
function groupBySource(): void {
  const list = items.value
  const newBids: string[] = []
  let i = 0
  while (i < list.length) {
    const isPdfRun = list[i]!.kind === 'pdf'
    let j = i
    while (j + 1 < list.length) {
      const cur = list[j]!
      const next = list[j + 1]!
      if (isPdfRun && next.kind === 'pdf' && next.sourceId === cur.sourceId) j++
      else if (!isPdfRun && next.kind === 'image') j++
      else break
    }
    if (j - i + 1 >= 2) {
      const bid = newBookletId()
      for (let k = i; k <= j; k++) list[k]!.booklet = bid
      newBids.push(bid)
    }
    i = j + 1
  }
  if (!newBids.length) {
    showNotice('没有可成册的连续页面（同一 PDF 的连续页或连续图片）', 'error')
    return
  }
  collapsedBooklets.value = new Set([...collapsedBooklets.value, ...newBids])
  refreshThumbsAfterFold()
  showNotice(`已按来源收成 ${newBids.length} 册`)
}

/** 整册移动：把册的连续成员整体插到目标卡之后（与单页拖拽同一落点语义） */
function moveBooklet(bid: string, toIndex: number): void {
  const list = items.value.slice()
  const start = list.findIndex((item) => item.booklet === bid)
  if (start < 0) return
  let end = start
  while (end + 1 < list.length && list[end + 1]!.booklet === bid) end++
  const count = end - start + 1
  if (toIndex >= start && toIndex <= end) return
  const target = toIndex > end ? toIndex - count + 1 : toIndex
  if (target < 0 || target >= list.length) return
  const members = list.splice(start, count)
  list.splice(Math.min(target, list.length), 0, ...members)
  items.value = list
}

/** 点击收起的册：整册选中 / 取消 */
function toggleBooklet(block: RenderBlock): void {
  if (suppressClick) return
  const on = !block.members.every((m) => m.selected)
  for (const m of block.members) m.selected = on
}

/** 删除整册 */
function removeBooklet(block: RenderBlock): void {
  const ids = new Set(block.members.map((m) => m.id))
  for (const item of items.value) {
    if (!ids.has(item.id)) continue
    if (item.url) URL.revokeObjectURL(item.url)
    thumbCache.delete(item.id)
  }
  items.value = items.value.filter((item) => !ids.has(item.id))
  if (block.bookletId) unfoldBooklet(block.bookletId)
  showNotice(`已删除整册 ${ids.size} 页`)
}

function uid(): string {
  return `pg-${Date.now().toString(36)}-${(seq++).toString(36)}`
}

function extOf(name: string): string {
  return (name.split('.').pop() ?? '').toLowerCase()
}

function mimeOf(name: string): string {
  return MIME_BY_EXT[extOf(name)] ?? 'image/png'
}

function isImageFile(name: string, type = ''): boolean {
  return type.startsWith('image/') || IMAGE_EXTS.includes(extOf(name))
}

function isPdfName(name: string): boolean {
  return name.toLowerCase().endsWith('.pdf')
}

function nameFromPath(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() || path
}

function normalizeAngle(angle: number): number {
  return ((angle % 360) + 360) % 360
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(buffer).set(bytes)
  return buffer
}

function showNotice(text: string, kind: 'ok' | 'error' = 'ok'): void {
  notice.value = { text, kind }
  if (noticeTimer) window.clearTimeout(noticeTimer)
  noticeTimer = window.setTimeout(() => { notice.value = null }, 4600)
}

function isTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window
}

function openAddPicker(): void {
  mixedInput.value?.click()
}

function srcWidth(source: ThumbSource): number {
  return source instanceof HTMLCanvasElement ? source.width : source.naturalWidth
}

function srcHeight(source: ThumbSource): number {
  return source instanceof HTMLCanvasElement ? source.height : source.naturalHeight
}

function itemLabel(item: PageItem): string {
  return item.kind === 'image' ? item.name : `第 ${item.pageIndex + 1} 页`
}

/* ---------------- 列表维护 ---------------- */

/** 新页面插入位置：有选中页时插到最后一张选中页之后，否则追加到末尾 */
function anchorIndex(): number {
  const selected = selectedItems.value
  if (!selected.length) return items.value.length
  const last = selected[selected.length - 1]
  return items.value.findIndex((item) => item.id === last.id) + 1
}

function insertItem(item: PageItem, at: number): void {
  const list = items.value.slice()
  list.splice(at, 0, item)
  items.value = list
}

/** 取回数组中的响应式代理，直接改原始对象不会触发更新 */
function liveItem(id: string): PageItem | undefined {
  return items.value.find((item) => item.id === id)
}

function removeItem(id: string): void {
  const list = items.value.slice()
  const index = list.findIndex((item) => item.id === id)
  if (index < 0) return
  const [removed] = list.splice(index, 1)
  items.value = list
  if (removed) {
    if (removed.url) URL.revokeObjectURL(removed.url)
    thumbCache.delete(removed.id)
  }
}

function moveItem(from: number, to: number): void {
  if (from < 0 || to < 0 || from >= items.value.length || to >= items.value.length || from === to) return
  const list = items.value.slice()
  const [moved] = list.splice(from, 1)
  list.splice(to, 0, moved)
  items.value = list
}

function clearAll(): void {
  for (const item of items.value) {
    if (item.url) URL.revokeObjectURL(item.url)
  }
  for (const source of pdfSources.values()) destroySource(source)
  pdfSources.clear()
  thumbCache.clear()
  thumbToken++
  items.value = []
  collapsedBooklets.value = new Set()
  showNotice('已清空页面列表')
}

function destroySource(source: PdfSource): void {
  if (!source.doc) return
  try { void source.doc.destroy() } catch { /* 忽略销毁失败 */ }
  source.doc = null
}

/* ---------------- 选择与批量操作 ---------------- */

function toggleCard(item: PageItem): void {
  if (suppressClick) return
  item.selected = !item.selected
}

function toggleSelectAll(): void {
  const next = !allSelected.value
  for (const item of items.value) item.selected = next
}

function clearSelection(): void {
  for (const item of items.value) item.selected = false
}

function rotateSelection(delta: number): void {
  const list = selectedItems.value
  if (!list.length) return
  for (const item of list) {
    item.rotation = normalizeAngle(item.rotation + delta)
    void renderThumb(item)
  }
}

function removeSelection(): void {
  const ids = new Set(selectedItems.value.map((item) => item.id))
  if (!ids.size) return
  for (const item of items.value) {
    if (!ids.has(item.id)) continue
    if (item.url) URL.revokeObjectURL(item.url)
    thumbCache.delete(item.id)
  }
  items.value = items.value.filter((item) => !ids.has(item.id))
  showNotice(`已删除 ${ids.size} 页`)
}

/** 把选中页整体移到最前 / 最后，保持它们之间的相对顺序 */
function moveSelectionTo(edge: 'start' | 'end'): void {
  const picked = selectedItems.value
  if (!picked.length) return
  const ids = new Set(picked.map((item) => item.id))
  const rest = items.value.filter((item) => !ids.has(item.id))
  items.value = edge === 'start' ? [...picked, ...rest] : [...rest, ...picked]
}

/* ---------------- 缩略图 ---------------- */

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    const timer = window.setTimeout(() => {
      img.onload = null
      img.onerror = null
      reject(new Error('图片解析超时，请重试或改用 JPG / PNG'))
    }, 12000)
    img.onload = () => {
      window.clearTimeout(timer)
      resolve(img)
    }
    img.onerror = () => {
      window.clearTimeout(timer)
      reject(new Error('图片无法解码，请改用 JPG / PNG'))
    }
    img.src = url
  })
}

async function renderThumb(item: PageItem): Promise<void> {
  await nextTick()
  if (disposed) return
  const canvas = document.querySelector<HTMLCanvasElement>(`[data-thumb-id="${item.id}"]`)
  const source = thumbCache.get(item.id)
  if (!canvas || !source) return
  const rect = canvas.getBoundingClientRect()
  if (!rect.width || !rect.height) return
  const dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.round(rect.width * dpr)
  canvas.height = Math.round(rect.height * dpr)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.scale(dpr, dpr)

  const angle = normalizeAngle(item.rotation)
  const odd = angle === 90 || angle === 270
  const rawWidth = srcWidth(source)
  const rawHeight = srcHeight(source)
  if (!rawWidth || !rawHeight) return
  const drawWidth = odd ? rawHeight : rawWidth
  const drawHeight = odd ? rawWidth : rawHeight
  const scale = Math.min((rect.width - 10) / drawWidth, (rect.height - 10) / drawHeight)
  const pageWidth = drawWidth * scale
  const pageHeight = drawHeight * scale

  // 浅灰底 + 白色纸张，空白页也能看出页面边界
  ctx.fillStyle = '#eef1f6'
  ctx.fillRect(0, 0, rect.width, rect.height)
  ctx.fillStyle = '#fff'
  ctx.fillRect((rect.width - pageWidth) / 2, (rect.height - pageHeight) / 2, pageWidth, pageHeight)

  ctx.save()
  ctx.translate(rect.width / 2, rect.height / 2)
  ctx.rotate(angle * Math.PI / 180)
  ctx.drawImage(source, -drawWidth * scale / 2, -drawHeight * scale / 2, drawWidth * scale, drawHeight * scale)
  ctx.restore()
}

async function renderAllThumbs(): Promise<void> {
  await nextTick()
  for (const item of items.value) {
    if (item.thumbReady) await renderThumb(item)
  }
}

/* ---------------- 图片页 ---------------- */

/** 按魔数识别真实图片格式：声明类型不可靠（扩展名/浏览器 MIME 可能是错的） */
function sniffImageFormat(bytes: Uint8Array): 'png' | 'jpg' | null {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg'
  return null
}

/** 非 JPG / PNG（webp、bmp、gif、tiff 等）先转成 JPEG，导出时统一直嵌 */
async function normalizeImage(
  bytes: Uint8Array,
  mime: string,
): Promise<{ bytes: Uint8Array; format: 'jpg' | 'png'; img: HTMLImageElement; url: string }> {
  const originalUrl = URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type: mime || 'application/octet-stream' }))
  let img: HTMLImageElement
  try {
    img = await loadImageElement(originalUrl)
  } catch (error) {
    URL.revokeObjectURL(originalUrl)
    throw error
  }
  if (!img.naturalWidth || !img.naturalHeight) {
    URL.revokeObjectURL(originalUrl)
    throw new Error('图片尺寸无效')
  }
  // 真实是 PNG / JPEG 才原字节直嵌；声明与实际不符（如 .png 实为 webp）一律转 JPEG，避免导出时 embedPng/embedJpg 报错
  const sniffed = sniffImageFormat(bytes)
  if (sniffed) {
    return { bytes, format: sniffed, img, url: originalUrl }
  }

  // 其他格式统一转 JPEG：长边超过 6000px 时等比缩小，避免超大画布爆内存
  const longEdge = Math.max(img.naturalWidth, img.naturalHeight)
  const scale = longEdge > 6000 ? 6000 / longEdge : 1
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) {
    URL.revokeObjectURL(originalUrl)
    throw new Error('浏览器无法创建画布')
  }
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => result ? resolve(result) : reject(new Error('图片编码失败')),
      'image/jpeg',
      Math.max(0.5, Math.min(1, quality.value)),
    )
  })
  URL.revokeObjectURL(originalUrl)
  const jpegBytes = new Uint8Array(await blob.arrayBuffer())
  const url = URL.createObjectURL(blob)
  const decoded = await loadImageElement(url)
  return { bytes: jpegBytes, format: 'jpg', img: decoded, url }
}

async function addImage(name: string, bytes: Uint8Array, mime: string, at: number): Promise<number> {
  const item: PageItem = {
    id: uid(), kind: 'image', name, rotation: 0, baseRotation: 0, status: 'loading', error: '',
    selected: false, width: 0, height: 0, bytes: null, format: 'jpg', srcBytes: null, srcFormat: 'jpg',
    enhanced: false, size: bytes.byteLength,
    url: '', thumbReady: false, sourceId: '', sourceName: name, pageIndex: 0,
  }
  insertItem(item, at)
  const live = liveItem(item.id)
  if (!live) return at + 1
  try {
    const normalized = await normalizeImage(bytes, mime)
    live.bytes = normalized.bytes
    live.format = normalized.format
    live.srcBytes = normalized.bytes
    live.srcFormat = normalized.format
    live.url = normalized.url
    live.width = normalized.img.naturalWidth
    live.height = normalized.img.naturalHeight
    live.size = normalized.bytes.byteLength
    thumbCache.set(live.id, normalized.img)
    live.thumbReady = true
    live.status = 'ready'
    void renderThumb(live)
  } catch (error) {
    live.status = 'error'
    live.error = error instanceof Error ? error.message : String(error)
    showNotice(`${name}：${live.error}`, 'error')
  }
  return at + 1
}

/* ---------------- 图片处理（吸色去背景 + 文字增强） ---------------- */

interface EnhanceSettings {
  /** 吸取的背景色（hex），可多次取样 */
  colors: string[]
  /** 颜色容差 0–100（%），越大滤得越宽 */
  tolerance: number
  /** bw：黑白化（打印文字最清晰）；gray：保留灰度只去背景 */
  mode: 'bw' | 'gray'
  /** 黑白分界阈值 0–255（亮度低于该值压成纯黑） */
  threshold: number
}

const processModal = ref(false)
const processBusy = ref(false)
const processTargetId = ref<string | null>(null)
const processColors = ref<string[]>([])
const processTolerance = ref(30)
const processMode = ref<'bw' | 'gray'>('bw')
/** 黑白模式：局部自适应阈值的偏移量 C（越大 → 判黑越严格 → 字越细） */
const processThreshold = ref(14)
const processApplyAll = ref(false)
const processCanvasRef = ref<HTMLCanvasElement | null>(null)
/** 预览用的缩小底图（含 2d 上下文），处理都从它出发，换控制项时秒级刷新 */
let processBase: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } | null = null
let processTimer: number | undefined

const readyImageCount = computed(() =>
  items.value.filter((item) => item.kind === 'image' && item.status === 'ready' && item.srcBytes).length,
)
const enhancedCount = computed(() => items.value.filter((item) => item.enhanced).length)
const processTarget = computed(() => items.value.find((item) => item.id === processTargetId.value) ?? null)
/** 选中的、可处理的图片数 */
const selectedReadyCount = computed(() =>
  items.value.filter((item) => item.kind === 'image' && item.selected && item.status === 'ready' && item.srcBytes).length,
)
/** 选中的、已处理（可还原）的图片数 */
const selectedEnhancedCount = computed(() =>
  items.value.filter((item) => item.kind === 'image' && item.selected && item.enhanced && item.srcBytes).length,
)

function hexToRgb(hex: string): [number, number, number] {
  const v = Number.parseInt(hex.slice(1), 16)
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255]
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1)}`
}

/** 按处理参数渲染：去背景（与取样色距离 < 容差 → 白），黑白模式再把文字压成纯黑 */
function renderEnhanced(source: HTMLImageElement | HTMLCanvasElement, settings: EnhanceSettings, maxEdge: number): HTMLCanvasElement {
  const w = 'naturalWidth' in source ? source.naturalWidth : source.width
  const h = 'naturalHeight' in source ? source.naturalHeight : source.height
  const longEdge = Math.max(w, h)
  const scale = longEdge > maxEdge ? maxEdge / longEdge : 1
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(w * scale))
  canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) throw new Error('浏览器无法创建画布')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height)

  const image = ctx.getImageData(0, 0, canvas.width, canvas.height)
  const data = image.data
  const cols = settings.colors.map(hexToRgb)
  const tol = Math.max(0.02, settings.tolerance / 100) * 441.67
  const tol2 = tol * tol
  if (cols.length) {
    // 暗像素保护：亮度低于 110 的像素大概率是文字笔画，即使颜色接近取样背景也先不抹白，
    // 留给后面的（局部自适应）阈值判定，避免取样色偏深时把笔画整体洗掉。
    const PROTECT_LUM = 110
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]
      const g = data[i + 1]
      const b = data[i + 2]
      if (r * 0.299 + g * 0.587 + b * 0.114 < PROTECT_LUM) continue
      for (const [cr, cg, cb] of cols) {
        const dr = r - cr
        const dg = g - cg
        const db = b - cb
        if (dr * dr + dg * dg + db * db <= tol2) {
          data[i] = 255
          data[i + 1] = 255
          data[i + 2] = 255
          break
        }
      }
    }
  }
  if (settings.mode === 'bw') {
    // 局部自适应阈值：亮度低于「局部均值 - C」才判为黑。
    // 拍照件光照不均、纸面折痕/反光处笔画被局部提亮，全局一刀切会把整条折痕线误判成白背景，
    // 出现贯穿的白色断线；局部均值能跟随光照变化，折痕上的笔画得以保留。
    const w = canvas.width
    const h = canvas.height
    const n = w * h
    const orig = new Uint8Array(n)
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      orig[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8
    }
    const win = Math.max(21, (Math.round(Math.min(w, h) / 25) | 1))
    const half = win >> 1
    const blurred = new Uint16Array(n)
    const rowSum = new Int32Array(w)
    // 水平一维盒滤波（滑动窗口）
    for (let y = 0; y < h; y++) {
      const base = y * w
      let sum = 0
      const initEnd = Math.min(half, w - 1)
      for (let x = 0; x <= initEnd; x++) sum += orig[base + x]
      for (let x = 0; x < w; x++) {
        rowSum[x] = sum
        const outX = x - half
        const inX = x + half + 1
        if (outX >= 0) sum -= orig[base + outX]
        if (inX < w) sum += orig[base + inX]
      }
      for (let x = 0; x < w; x++) {
        const lo = x - half < 0 ? 0 : x - half
        const hi = x + half >= w ? w - 1 : x + half
        blurred[base + x] = (rowSum[x] / (hi - lo + 1)) | 0
      }
    }
    // 垂直一维盒滤波 → 局部均值
    const mean = new Uint16Array(n)
    for (let x = 0; x < w; x++) {
      let sum = 0
      const initEnd = Math.min(half, h - 1)
      for (let y = 0; y <= initEnd; y++) sum += blurred[y * w + x]
      for (let y = 0; y < h; y++) {
        const lo = y - half < 0 ? 0 : y - half
        const hi = y + half >= h ? h - 1 : y + half
        mean[y * w + x] = (sum / (hi - lo + 1)) | 0
        const outY = y - half
        const inY = y + half + 1
        if (outY >= 0) sum -= blurred[outY * w + x]
        if (inY < h) sum += blurred[inY * w + x]
      }
    }
    const c = settings.threshold
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const v = orig[i] < mean[i] - c ? 0 : 255
      data[p] = v
      data[p + 1] = v
      data[p + 2] = v
    }
  }
  ctx.putImageData(image, 0, 0)
  return canvas
}

async function decodeFromBytes(bytes: Uint8Array, format: 'jpg' | 'png'): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type: format === 'png' ? 'image/png' : 'image/jpeg' }))
  try {
    return await loadImageElement(url)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function processSettings(): EnhanceSettings {
  return {
    colors: processColors.value.slice(),
    tolerance: processTolerance.value,
    mode: processMode.value,
    threshold: processThreshold.value,
  }
}

/**
 * 沿图片四边向内取一圈像素，量化聚类出主要背景色（最多 4 个）。
 * 拍照 / 扫描件的背景色集中在页边，这个取样方式比手动点击更快更准。
 */
function clusterBorderColors(d: Uint8ClampedArray, w: number, h: number): string[] {
  const inset = Math.max(1, Math.round(Math.min(w, h) * 0.03))
  const bins = new Map<string, { r: number; g: number; b: number; n: number }>()
  const push = (x: number, y: number) => {
    const i = (y * w + x) * 4
    const r = d[i]
    const g = d[i + 1]
    const b = d[i + 2]
    const key = `${r >> 4}:${g >> 4}:${b >> 4}`
    const bin = bins.get(key)
    if (bin) { bin.r += r; bin.g += g; bin.b += b; bin.n++ }
    else bins.set(key, { r, g, b, n: 1 })
  }
  for (let x = 0; x < w; x += 2) {
    push(x, inset)
    push(x, h - 1 - inset)
  }
  for (let y = 0; y < h; y += 2) {
    push(inset, y)
    push(w - 1 - inset, y)
  }
  const total = (Math.ceil(w / 2) + Math.ceil(h / 2)) * 2
  return [...bins.values()]
    .sort((a, b) => b.n - a.n)
    .filter((bin) => bin.n >= total * 0.05)
    .slice(0, 4)
    .map((bin) => rgbToHex(Math.round(bin.r / bin.n), Math.round(bin.g / bin.n), Math.round(bin.b / bin.n)))
    .filter(isWorthFiltering)
}

/**
 * 判断一个取样色是否值得做「颜色滤除」：
 * - 彩色底（有饱和度，如黄纸、绿底纹）：滤色收益大；
 * - 很浅的近白底：滤掉浅色阴影/污渍，安全；
 * - 中性灰底（扫描件的灰纸）：不要滤！这类颜色和文字笔画、抗锯齿边缘的颜色距离太近，
 *   滤色会把笔画中间调一起抹白，文字反而变细发虚——直接交给黑白局部自适应阈值处理最干净。
 */
function isWorthFiltering(hex: string): boolean {
  const [r, g, b] = hexToRgb(hex)
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const sat = max === 0 ? 0 : (max - min) / max
  const lum = (r * 299 + g * 587 + b * 114) / 1000
  return sat >= 0.12 || lum >= 228
}

/** 从解码后的图片自动取样主要背景色（供一键全部去背景逐张调用） */
function sampleBorderColors(img: HTMLImageElement): string[] {
  const longEdge = Math.max(img.naturalWidth, img.naturalHeight)
  const scale = longEdge > 600 ? 600 / longEdge : 1
  const w = Math.max(8, Math.round(img.naturalWidth * scale))
  const h = Math.max(8, Math.round(img.naturalHeight * scale))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return []
  ctx.drawImage(img, 0, 0, w, h)
  return clusterBorderColors(ctx.getImageData(0, 0, w, h).data, w, h)
}

/** 打开处理面板：优先用选中的图片，否则第一张就绪图片；打开即自动取样背景色 */
function openProcess(): void {
  const pool = items.value.filter((item) => item.kind === 'image' && item.status === 'ready' && item.srcBytes)
  const target = pool.find((item) => item.selected) ?? pool[0]
  if (!target) return
  processTargetId.value = target.id
  processTolerance.value = 30
  processMode.value = 'bw'
  processThreshold.value = 14
  processApplyAll.value = false
  processModal.value = true
  void buildProcessBase()
}

async function buildProcessBase(): Promise<void> {
  const item = processTarget.value
  if (!item?.srcBytes) return
  const img = await decodeFromBytes(item.srcBytes, item.srcFormat)
  const longEdge = Math.max(img.naturalWidth, img.naturalHeight)
  const scale = longEdge > 1400 ? 1400 / longEdge : 1
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  processBase = { canvas, ctx }
  // 打开弹窗即自动取样主要背景色，预览直接呈现去底效果
  processColors.value = clusterBorderColors(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)
  await nextTick()
  refreshProcessPreview()
}

/** 弹窗内重新自动取样：复用预览底图，沿四边聚类主要背景色 */
function autoSampleColors(): void {
  const base = processBase
  if (!base) return
  processColors.value = clusterBorderColors(base.ctx.getImageData(0, 0, base.canvas.width, base.canvas.height).data, base.canvas.width, base.canvas.height)
}

function refreshProcessPreview(): void {
  const canvas = processCanvasRef.value
  if (!canvas || !processBase) return
  try {
    const out = renderEnhanced(processBase.canvas, processSettings(), 1600)
    canvas.width = out.width
    canvas.height = out.height
    canvas.getContext('2d')?.drawImage(out, 0, 0)
  } catch {
    // 画布不可用时静默，等下次参数变化再试
  }
}

watch([processTolerance, processMode, processThreshold, processColors], () => {
  if (!processModal.value) return
  if (processTimer) window.clearTimeout(processTimer)
  processTimer = window.setTimeout(() => refreshProcessPreview(), 120)
})

/** 在预览图上取样背景色：取点击处 3×3 均值（可多次吸取不同深浅的背景） */
function onProcessPick(event: MouseEvent): void {
  const canvas = processCanvasRef.value
  if (!canvas || !processBase) return
  const rect = canvas.getBoundingClientRect()
  const x = Math.max(0, Math.min(canvas.width - 1, Math.round((event.clientX - rect.left) * canvas.width / rect.width)))
  const y = Math.max(0, Math.min(canvas.height - 1, Math.round((event.clientY - rect.top) * canvas.height / rect.height)))
  const sx = Math.max(0, x - 1)
  const sy = Math.max(0, y - 1)
  const w = Math.min(3, canvas.width - sx)
  const h = Math.min(3, canvas.height - sy)
  const d = processBase.ctx.getImageData(sx, sy, w, h).data
  let r = 0
  let g = 0
  let b = 0
  const n = d.length / 4
  for (let i = 0; i < d.length; i += 4) {
    r += d[i]
    g += d[i + 1]
    b += d[i + 2]
  }
  const hex = rgbToHex(Math.round(r / n), Math.round(g / n), Math.round(b / n))
  if (!processColors.value.includes(hex)) {
    processColors.value = [...processColors.value, hex].slice(-8)
  }
}

/** 把处理结果写回页面项（导出链路读 item.bytes，写回后自动生效） */
async function applyEnhanceToItem(item: PageItem, settings: EnhanceSettings): Promise<void> {
  if (!item.srcBytes) return
  const img = await decodeFromBytes(item.srcBytes, item.srcFormat)
  const canvas = renderEnhanced(img, settings, 4500)
  const isBw = settings.mode === 'bw'
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => result ? resolve(result) : reject(new Error('处理后的图片编码失败')),
      isBw ? 'image/png' : 'image/jpeg',
      isBw ? undefined : Math.max(0.5, Math.min(1, quality.value)),
    )
  })
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const url = URL.createObjectURL(blob)
  const decoded = await loadImageElement(url)
  if (item.url) URL.revokeObjectURL(item.url)
  item.bytes = bytes
  item.format = isBw ? 'png' : 'jpg'
  item.url = url
  item.width = decoded.naturalWidth
  item.height = decoded.naturalHeight
  item.size = bytes.byteLength
  item.enhanced = true
  thumbCache.set(item.id, decoded)
  item.thumbReady = true
  void renderThumb(item)
}

async function applyProcess(): Promise<void> {
  const target = processTarget.value
  if (!target || processBusy.value) return
  processBusy.value = true
  try {
    const settings = processSettings()
    const list = processApplyAll.value
      ? items.value.filter((item) => item.kind === 'image' && item.status === 'ready' && item.srcBytes)
      : [target]
    for (const item of list) await applyEnhanceToItem(item, settings)
    showNotice(list.length > 1 ? `已处理 ${list.length} 张图片` : `已处理「${target.name}」`)
    processModal.value = false
  } catch (error) {
    showNotice(`处理失败：${error instanceof Error ? error.message : String(error)}`, 'error')
  } finally {
    processBusy.value = false
  }
}

/** 一键全部去背景：逐张自动取样四边背景色 + 黑白自适应阈值（无需手动吸色） */
async function enhanceAllDefault(): Promise<void> {
  const list = items.value.filter((item) => item.kind === 'image' && item.status === 'ready' && item.srcBytes)
  if (!list.length || processBusy.value) return
  processBusy.value = true
  try {
    for (const item of list) {
      const src = item.srcBytes
      if (!src) continue
      const img = await decodeFromBytes(src, item.srcFormat)
      const colors = sampleBorderColors(img)
      await applyEnhanceToItem(item, { colors, tolerance: 30, mode: 'bw', threshold: 14 })
    }
    showNotice(`已为 ${list.length} 张图片自动去背景（逐张取样四边底色 + 黑白打印模式）`)
  } catch (error) {
    showNotice(`处理失败：${error instanceof Error ? error.message : String(error)}`, 'error')
  } finally {
    processBusy.value = false
  }
}

/** 还原为处理前的原图（公共实现） */
async function restoreItems(targets: PageItem[]): Promise<void> {
  processBusy.value = true
  try {
    for (const item of targets) {
      const url = URL.createObjectURL(new Blob([toArrayBuffer(item.srcBytes!)], { type: item.srcFormat === 'png' ? 'image/png' : 'image/jpeg' }))
      const decoded = await loadImageElement(url)
      if (item.url) URL.revokeObjectURL(item.url)
      item.bytes = item.srcBytes
      item.format = item.srcFormat
      item.url = url
      item.width = decoded.naturalWidth
      item.height = decoded.naturalHeight
      item.size = item.srcBytes!.byteLength
      item.enhanced = false
      thumbCache.set(item.id, decoded)
      void renderThumb(item)
    }
    showNotice(targets.length > 1 ? `已还原 ${targets.length} 张图片` : `已还原「${targets[0].name}」`)
  } catch (error) {
    showNotice(`还原失败：${error instanceof Error ? error.message : String(error)}`, 'error')
  } finally {
    processBusy.value = false
  }
}

/** 全部还原：所有已处理图片恢复原图 */
async function restoreAll(): Promise<void> {
  const targets = items.value.filter((item) => item.enhanced && item.srcBytes)
  if (!targets.length || processBusy.value) return
  await restoreItems(targets)
}

/** 选择图片还原：只还原选中的已处理图片 */
async function restoreSelected(): Promise<void> {
  const targets = items.value.filter((item) => item.selected && item.enhanced && item.srcBytes)
  if (!targets.length || processBusy.value) return
  await restoreItems(targets)
}

function closeProcess(): void {
  if (processTimer) window.clearTimeout(processTimer)
  processModal.value = false
  processBase = null
}

/* ---------------- 效果预览（导出排版结果） ---------------- */

const previewModal = ref(false)
const previewLoading = ref(false)
const previewInfo = ref('')
const previewSheetCount = ref(0)
/** 预览缩放：1 = 适应（约 520px 纸宽），最大 250%，画布按约 4 倍分辨率渲染保证放大后仍清晰 */
const PREVIEW_SHEET_W = 520
const PREVIEW_MAX_ZOOM = 2.5
const previewZoom = ref(1)
const previewSheetWidth = computed(() => `${Math.round(PREVIEW_SHEET_W * previewZoom.value)}px`)

function zoomPreview(delta: number): void {
  previewZoom.value = Math.min(PREVIEW_MAX_ZOOM, Math.max(1, Math.round((previewZoom.value + delta) * 100) / 100))
}

function onPreviewWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey) return
  event.preventDefault()
  zoomPreview(event.deltaY < 0 ? 0.25 : -0.25)
}
/** PDF 页预览渲染缓存：sourceId:pageIndex → 已含页面自带旋转的位图 */
const previewPdfCache = new Map<string, HTMLCanvasElement>()
let previewSession = 0

async function openPreview(): Promise<void> {
  const list = exportList.value
  const liveItems = readyItems.value
  if (!list.length || list.length !== liveItems.length) return
  previewModal.value = true
  previewLoading.value = true
  previewInfo.value = ''
  const session = ++previewSession
  await nextTick()

  const sizes = list.map((item) => pageVisualSize(item))
  let plans: ReturnType<typeof planPdfLayout>
  try {
    plans = planPdfLayout(sizes, layoutOptions.value)
  } catch {
    previewLoading.value = false
    return
  }
  previewSheetCount.value = plans.length
  // 等待 v-for 把每张纸的 canvas 渲染出来，再逐张绘制
  await nextTick()
  await new Promise((resolve) => requestAnimationFrame(resolve))

  // 收集需要的 PDF 页并渲染成预览位图
  const need = new Map<string, Set<number>>()
  for (const plan of plans) {
    for (const cell of plan.pages) {
      const item = liveItems[cell.pageIndex]
      if (item?.kind !== 'pdf') continue
      const set = need.get(item.sourceId) ?? new Set<number>()
      set.add(item.pageIndex)
      need.set(item.sourceId, set)
    }
  }
  for (const [sourceId, pageSet] of need) {
    const source = pdfSources.get(sourceId)
    if (!source) continue
    try {
      const doc = await ensurePdfDoc(source)
      for (const pi of pageSet) {
        if (session !== previewSession) return
        const key = `${sourceId}:${pi}`
        if (previewPdfCache.has(key)) continue
        const page = await doc.getPage(pi + 1)
        const base = page.getViewport({ scale: 1 })
        // 预览画布约 3.8 倍于 A4 显示宽（支持 250% 缩放仍清晰），PDF 渲染精度与之匹配
        const scale = Math.min(2.5, 2000 / Math.max(base.width, base.height))
        const viewport = page.getViewport({ scale })
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.ceil(viewport.width))
        canvas.height = Math.max(1, Math.ceil(viewport.height))
        const ctx = canvas.getContext('2d')
        if (!ctx) continue
        await page.render({ canvasContext: ctx, viewport }).promise
        previewPdfCache.set(key, canvas)
      }
    } catch {
      // 单个来源渲染失败时该来源画占位框
    }
  }
  if (session !== previewSession) return

  for (let i = 0; i < plans.length; i++) {
    if (session !== previewSession) return
    drawPreviewSheet(i, plans[i], liveItems, sizes)
  }
  previewLoading.value = false
  previewInfo.value = `${list.length} 页 → ${plans.length} 张${options.paper === 'source' ? '纸' : options.paper.toUpperCase()}纸`
}

function drawPreviewSheet(
  index: number,
  plan: ReturnType<typeof planPdfLayout>[number],
  list: PageItem[],
  sizes: Array<{ width: number; height: number }>,
): void {
  const canvas = document.querySelector<HTMLCanvasElement>(`[data-sheet-index="${index}"]`)
  if (!canvas) return
  // 高分辨率渲染（约 3.8 倍于适应显示宽，支持 250% 放大到 1:1 以上仍清晰）
  const scale = 2000 / Math.max(plan.width, plan.height)
  canvas.width = Math.max(1, Math.round(plan.width * scale))
  canvas.height = Math.max(1, Math.round(plan.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)

  for (const cell of plan.pages) {
    const item = list[cell.pageIndex]
    const visual = sizes[cell.pageIndex]
    if (!item || !visual || visual.width <= 0) continue
    // cell 坐标是 PDF 点单位（A4 宽 595pt），必须乘画布分辨率 scale 换算成画布像素
    const s = (cell.width / visual.width) * scale
    const drawW = visual.width * s
    const drawH = visual.height * s

    let source: ThumbSource | undefined
    // pdf.js 渲染结果已含页面自带旋转，图片则要用「基础旋转 + 用户旋转」
    let angle = normalizeAngle(item.rotation)
    let uw = drawW
    let uh = drawH
    if (item.kind === 'pdf') {
      source = previewPdfCache.get(`${item.sourceId}:${item.pageIndex}`)
    } else {
      source = thumbCache.get(item.id)
      angle = normalizeAngle(item.baseRotation + item.rotation)
      if (angle === 90 || angle === 270) {
        uw = drawH
        uh = drawW
      }
    }

    ctx.save()
    ctx.translate(cell.x * scale + drawW / 2, cell.y * scale + drawH / 2)
    ctx.rotate(angle * Math.PI / 180)
    if (source) {
      ctx.drawImage(source, -uw / 2, -uh / 2, uw, uh)
    } else {
      ctx.fillStyle = '#f1f5f9'
      ctx.fillRect(-uw / 2, -uh / 2, uw, uh)
      ctx.fillStyle = '#94a3b8'
      ctx.font = '12px sans-serif'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText(item.kind === 'pdf' ? `第 ${item.pageIndex + 1} 页` : item.name.slice(0, 10), 0, 0)
    }
    ctx.restore()

    ctx.strokeStyle = 'rgba(148, 163, 184, .45)'
    ctx.lineWidth = 1
    ctx.strokeRect(cell.x * scale + .5, cell.y * scale + .5, drawW - 1, drawH - 1)
  }
}

function closePreview(): void {
  previewSession++
  previewModal.value = false
  previewLoading.value = false
  previewZoom.value = 1
  previewPdfCache.clear()
}

/* ---------------- PDF 页 ---------------- */

async function ensurePdfDoc(source: PdfSource): Promise<PdfDocumentProxy> {
  if (source.doc) return source.doc
  // pdfjs 会接管（detach）传入的 buffer，必须给副本，原字节留给导出用
  const doc = await pdfjs.getDocument({ data: source.bytes.slice(), isEvalSupported: false }).promise
  source.doc = doc
  return doc
}

async function addPdf(name: string, bytes: Uint8Array, at: number): Promise<number> {
  let info: Awaited<ReturnType<typeof inspectPdf>>
  try {
    // 页数与页面尺寸以 pdf-lib 为准（导出也用它），避免预览解析差异导致丢页
    info = await inspectPdf(bytes)
  } catch (error) {
    showNotice(`解析 PDF 失败：${error instanceof Error ? error.message : String(error)}`, 'error')
    return at
  }
  if (!info.length) {
    showNotice(`${name} 里没有页面`, 'error')
    return at
  }

  const sourceId = `pdf-${Date.now().toString(36)}-${(seq++).toString(36)}`
  const source: PdfSource = { id: sourceId, name, size: bytes.byteLength, bytes, doc: null }
  pdfSources.set(sourceId, source)

  const created: PageItem[] = info.map((page, index) => ({
    id: uid(), kind: 'pdf', name: `${name} · 第 ${index + 1} 页`,
    rotation: 0, baseRotation: normalizeAngle(page.rotation),
    status: 'ready', error: '', selected: false,
    width: page.width, height: page.height,
    // 总大小按页均摊，顶部显示的量级才和文件一致
    bytes: null, format: 'jpg', srcBytes: null, srcFormat: 'jpg', enhanced: false,
    size: Math.round(bytes.byteLength / info.length),
    url: '', thumbReady: false,
    sourceId, sourceName: name, pageIndex: index,
  }))

  const list = items.value.slice()
  list.splice(at, 0, ...created)
  items.value = list

  try {
    const doc = await ensurePdfDoc(source)
    if (doc.numPages !== info.length) {
      showNotice(`${name} 共 ${info.length} 页，其中 ${doc.numPages} 页可生成缩略图`, 'error')
    } else if (!notice.value) {
      // 明确报告解析到的页数与大小，便于核对文件本身是否完整
      showNotice(`已添加 ${name}：${info.length} 页（${formatSize(bytes.byteLength)}）`, 'ok')
    }
    void renderPdfThumbs(sourceId)
  } catch (error) {
    showNotice(`${name} 预览失败，仍可正常导出：${error instanceof Error ? error.message : String(error)}`, 'error')
  }
  return at + created.length
}

/** 逐页渲染 PDF 缩略图；单页失败保留页码占位，不影响导出 */
async function renderPdfThumbs(sourceId: string): Promise<void> {
  const source = pdfSources.get(sourceId)
  if (!source) return
  const token = ++thumbToken
  const targets = items.value.filter((item) => item.sourceId === sourceId)
  const limit = Math.min(targets.length, THUMB_LIMIT)
  for (let i = 0; i < limit; i++) {
    if (token !== thumbToken || disposed) return
    const target = targets[i]
    try {
      const doc = await ensurePdfDoc(source)
      if (target.pageIndex + 1 > doc.numPages) continue
      const page = await doc.getPage(target.pageIndex + 1)
      const base = page.getViewport({ scale: 1 })
      const scale = Math.min(1.6, THUMB_PX / Math.max(1, base.width))
      const viewport = page.getViewport({ scale })
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, Math.ceil(viewport.width))
      canvas.height = Math.max(1, Math.ceil(viewport.height))
      const ctx = canvas.getContext('2d')
      if (!ctx) continue
      await page.render({ canvasContext: ctx, viewport }).promise
      if (token !== thumbToken) return
      const live = liveItem(target.id)
      if (!live) continue
      thumbCache.set(live.id, canvas)
      live.thumbReady = true
      void renderThumb(live)
    } catch {
      // 单页失败保持占位
    }
  }
}

/* ---------------- 添加文件 ---------------- */

function onMixedChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (files.length) void addFiles(files)
}

async function addFiles(files: File[]): Promise<void> {
  const accepted = files.filter((file) => isImageFile(file.name, file.type) || isPdfName(file.name))
  if (!accepted.length) {
    showNotice('请选择图片或 PDF 文件', 'error')
    return
  }
  let at = anchorIndex()
  for (const file of accepted) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (isPdfName(file.name)) at = await addPdf(file.name, bytes, at)
      else at = await addImage(file.name, bytes, file.type || mimeOf(file.name), at)
    } catch (error) {
      showNotice(`${file.name}：${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }
}

async function addPaths(paths: string[]): Promise<void> {
  let at = anchorIndex()
  for (const path of paths) {
    const name = nameFromPath(path)
    try {
      const bytes = await readBytes(path)
      if (isPdfName(name)) at = await addPdf(name, bytes, at)
      else if (IMAGE_EXTS.includes(extOf(name))) at = await addImage(name, bytes, mimeOf(name), at)
    } catch (error) {
      showNotice(`${name}：${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }
}

/* ---------------- 拖放事件 ---------------- */

function onDragOver(event: DragEvent): void {
  event.preventDefault()
  dragActive.value = true
}

function onDragLeave(event: DragEvent): void {
  event.preventDefault()
  dragActive.value = false
}

function onDrop(event: DragEvent): void {
  event.preventDefault()
  event.stopPropagation()
  dragActive.value = false
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (files.length) void addFiles(files)
}

function onRootDragOver(): void {
  if (draggingId.value === null) dragActive.value = true
}

function onRootDrop(event: DragEvent): void {
  if (draggingId.value !== null) return
  const files = Array.from(event.dataTransfer?.files ?? [])
  if (files.length) onDrop(event)
  dragActive.value = false
}

function onCardDragStart(event: DragEvent, item: PageItem): void {
  draggingId.value = item.id
  draggingBooklet.value = null
  suppressClick = true
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', item.id)
  }
}

function onBookletDragStart(event: DragEvent, block: RenderBlock): void {
  draggingBooklet.value = block.bookletId
  draggingId.value = null
  suppressClick = true
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', block.bookletId ?? block.item.id)
  }
}

function onCardDragOver(event: DragEvent, index: number): void {
  if (draggingId.value === null && draggingBooklet.value === null) return
  event.preventDefault()
  event.stopPropagation()
  dropIndex.value = index
}

function onCardDragLeave(index: number): void {
  if (dropIndex.value === index) dropIndex.value = null
}

function onCardDrop(event: DragEvent, index: number): void {
  if (draggingId.value === null && draggingBooklet.value === null) return
  event.preventDefault()
  event.stopPropagation()
  if (draggingBooklet.value) moveBooklet(draggingBooklet.value, index)
  else {
    const from = items.value.findIndex((item) => item.id === draggingId.value)
    if (from >= 0) moveItem(from, index)
  }
  draggingId.value = null
  draggingBooklet.value = null
  dropIndex.value = null
}

function onCardDragEnd(): void {
  draggingId.value = null
  draggingBooklet.value = null
  dropIndex.value = null
  window.setTimeout(() => { suppressClick = false }, 0)
}

/* ---------------- 导出 ---------------- */

function defaultName(): string {
  let base = ''
  const pdfItem = exportItems.value.find((item) => item.kind === 'pdf')
  if (pdfItem) base = pdfItem.sourceName.replace(/\.[^.]+$/, '')
  else if (exportItems.value.length === 1) base = exportItems.value[0].name.replace(/\.[^.]+$/, '')
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  return `${base || 'PDF工具'}-${stamp}.pdf`
}

async function savePdf(name: string, bytes: Uint8Array): Promise<string> {
  if (isTauri()) {
    const target = await save({
      title: '保存 PDF',
      defaultPath: name,
      filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    })
    if (!target) return ''
    await writeBytes(target, bytes)
    return target
  }
  const url = URL.createObjectURL(new Blob([toArrayBuffer(bytes)], { type: 'application/pdf' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = name
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 2000)
  return name
}

function toPdfItem(item: PageItem): PagePdfItem | null {
  if (item.status !== 'ready') return null
  if (item.kind === 'pdf') {
    return {
      kind: 'pdf', width: item.width, height: item.height,
      rotation: item.rotation, baseRotation: item.baseRotation,
      pdf: { sourceId: item.sourceId, pageIndex: item.pageIndex },
    }
  }
  if (!item.bytes) return null
  return {
    kind: 'image', width: item.width, height: item.height, rotation: item.rotation,
    image: { bytes: item.bytes, format: item.format, pixelWidth: item.width, pixelHeight: item.height },
  }
}

async function exportPdf(): Promise<void> {
  if (!canExport.value) return
  busy.value = true
  try {
    const list = exportList.value
    if (!list.length) throw new Error('没有可导出的页面')
    const sources: Record<string, Uint8Array> = {}
    for (const [id, source] of pdfSources) sources[id] = source.bytes
    const result = await buildPagesPdf(list, sources, {
      paper: options.paper,
      orientation: options.orientation,
      perSheet: options.perSheet,
      fit: options.fit,
      scalePercent: options.scalePercent,
      marginPt: marginPt.value,
    })
    const target = await savePdf(defaultName(), result.bytes)
    showNotice(target
      ? `${result.pages} 页已排到 ${result.sheets} 张纸上${target ? `；已保存到 ${target}` : ''}`
      : '已取消保存')
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    showNotice(`生成失败：${/encrypt/i.test(text) ? 'PDF 已加密，需先解除加密再导出' : text}`, 'error')
  } finally {
    busy.value = false
  }
}

/* ---------------- 生命周期 ---------------- */

function attachDragListener(): void {
  if (disposed || !isTauri() || unlistenDrop) return
  const token = ++dragToken
  void getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload
    if (payload.type === 'enter') dragActive.value = true
    else if (payload.type === 'leave') dragActive.value = false
    else if (payload.type === 'drop') {
      dragActive.value = false
      const paths = (payload as { paths?: string[] }).paths ?? []
      if (paths.length) void addPaths(paths)
    }
  }).then((unlisten) => {
    // 切换页面太快时，旧监听器可能在新监听器之后才返回，直接释放
    if (disposed || token !== dragToken || unlistenDrop) unlisten()
    else unlistenDrop = unlisten
  }).catch(() => { /* 非 Tauri 环境由 HTML5 拖放兜底 */ })
}

function detachDragListener(): void {
  dragToken++
  unlistenDrop?.()
  unlistenDrop = null
}

onMounted(() => {
  disposed = false
  attachDragListener()
  void renderAllThumbs()
})

onActivated(() => {
  attachDragListener()
  // KeepAlive 恢复后是新的空白 canvas，按缓存重绘缩略图
  void renderAllThumbs()
})

// 切换缩略图档位会改变 canvas 的 CSS 尺寸，按新尺寸重画（缓存的原图不动）
watch(thumbLevel, () => { void renderAllThumbs() })

onDeactivated(detachDragListener)

onBeforeUnmount(() => {
  disposed = true
  thumbToken++
  detachDragListener()
  if (noticeTimer) window.clearTimeout(noticeTimer)
  for (const item of items.value) {
    if (item.url) URL.revokeObjectURL(item.url)
  }
  for (const source of pdfSources.values()) destroySource(source)
  thumbCache.clear()
})

/** 顶栏按钮直接调用：添加（图片 + PDF 合一）/ 清空 / 生成 PDF；状态供按钮禁用逻辑使用 */
defineExpose({
  openAddPicker, clearAll, exportPdf,
  canExport, busy, itemCount,
})
</script>

<template>
  <div class="pdftool" @dragover.prevent="onRootDragOver" @drop.prevent="onRootDrop">
    <!-- 添加图片 / PDF 合一的选择器（顶栏「添加」按钮与空态按钮都会触发） -->
    <input
      ref="mixedInput" class="pt-hidden" type="file" multiple
      accept="image/*,.jpg,.jpeg,.png,.webp,.bmp,.gif,.tif,.tiff,.pdf,application/pdf" @change="onMixedChange"
    />

    <div class="pt-body">
      <section class="pt-main">
        <div
          v-if="!items.length"
          class="pt-dropzone" :class="{ drag: dragActive }"
          @click="openAddPicker" @dragover.prevent.stop="onDragOver" @dragleave="onDragLeave" @drop.prevent.stop="onDrop"
        >
          <div class="pt-drop-icon"><UploadCloud :size="26" /></div>
          <strong>把图片或 PDF 拖到这里</strong>
          <span>图片与 PDF 页面会统一成一条页面列表，可任意排序、旋转、删除，再输出新 PDF</span>
          <div class="pt-drop-actions">
            <button class="pt-btn" @click.stop="openAddPicker"><ImagePlus :size="14" /> 添加图片或 PDF</button>
          </div>
        </div>

        <template v-else>
          <div class="pt-list-head">
            <span>页面列表 <b>{{ items.length }}</b> 页 · 图片 {{ imageCount }} · PDF {{ pdfCount }} · 输出 <b>{{ sheetCount }}</b> 张纸<template v-if="totalSize"> · {{ formatSize(totalSize) }}</template><template v-if="selectedCount"> · 已选 {{ selectedCount }} 页</template></span>
            <div class="pt-head-right">
              <span class="pt-tip">拖动排序，点卡片选中</span>
              <div class="pt-zoom">
                <button
                  v-for="level in THUMB_LEVELS" :key="level.key"
                  :class="{ on: thumbLevel === level.key }"
                  @click="thumbLevel = level.key"
                >{{ level.label }}</button>
              </div>
            </div>
          </div>
          <div class="pt-grid" :style="gridStyle">
            <template v-for="block in renderBlocks" :key="block.key">
              <!-- 收起的册：叠放成一叠，整册可拖动 / 点击整册选中 / 悬停展开或删除 -->
              <div
                v-if="block.stack && block.members.length > 1" class="pg-card pg-booklet"
                :class="{
                  selected: block.members.every((m) => m.selected),
                  dragging: draggingBooklet === block.bookletId,
                  'drop-target': dropIndex === block.start,
                }"
                draggable="true"
                @click="toggleBooklet(block)"
                @dragstart="onBookletDragStart($event, block)" @dragover="onCardDragOver($event, block.start)"
                @dragleave="onCardDragLeave(block.start)" @drop="onCardDrop($event, block.start)" @dragend="onCardDragEnd"
              >
                <div class="pg-thumb">
                  <canvas v-show="block.item.thumbReady" :data-thumb-id="block.item.id" class="pg-canvas"></canvas>
                  <div v-if="!block.item.thumbReady" class="pg-state">
                    <template v-if="block.item.status === 'loading'">解析中…</template>
                    <template v-else-if="block.item.status === 'error'">
                      <AlertCircle :size="15" /><span>{{ block.item.error }}</span>
                    </template>
                    <template v-else>第 {{ block.item.pageIndex + 1 }} 页</template>
                  </div>
                  <div class="pg-top">
                    <span class="pg-order on">册 · {{ block.members.length }} 页</span>
                  </div>
                  <button class="pg-remove" @click.stop="removeBooklet(block)"><Trash2 :size="14" /></button>
                  <button class="pg-expand" @click.stop="block.bookletId && unfoldBooklet(block.bookletId)"><UnfoldVertical :size="14" /></button>
                  <div class="pg-caption">
                    <span class="pg-name">{{ block.item.kind === 'pdf' ? block.item.sourceName : '图片册' }}</span>
                    <span class="pg-source">整册可拖动 · 展开恢复分页</span>
                  </div>
                </div>
              </div>

              <!-- 单页（含展开册内的页） -->
              <div
                v-else class="pg-card"
                :class="{
                  selected: block.item.selected, dragging: draggingId === block.item.id,
                  'drop-target': dropIndex === block.start, error: block.item.status === 'error',
                }"
                draggable="true"
                @click="toggleCard(block.item)"
                @dragstart="onCardDragStart($event, block.item)" @dragover="onCardDragOver($event, block.start)"
                @dragleave="onCardDragLeave(block.start)" @drop="onCardDrop($event, block.start)" @dragend="onCardDragEnd"
              >
                <div class="pg-thumb">
                  <canvas v-show="block.item.thumbReady" :data-thumb-id="block.item.id" class="pg-canvas"></canvas>
                  <div v-if="!block.item.thumbReady" class="pg-state">
                    <template v-if="block.item.status === 'loading'">解析中…</template>
                    <template v-else-if="block.item.status === 'error'">
                      <AlertCircle :size="15" /><span>{{ block.item.error }}</span>
                    </template>
                    <template v-else>{{ block.item.kind === 'pdf' ? `第 ${block.item.pageIndex + 1} 页` : '无缩略图' }}</template>
                  </div>
                  <div class="pg-top">
                    <span class="pg-order" :class="{ on: block.item.selected }">{{ block.start + 1 }}</span>
                    <span v-if="block.item.kind === 'pdf'" class="pg-kind">PDF</span>
                    <span v-else-if="block.item.enhanced" class="pg-kind on">已处理</span>
                  </div>
                  <button class="pg-remove" @click.stop="removeItem(block.item.id)"><Trash2 :size="14" /></button>
                  <!-- 文字浮层：压在缩略图底部 -->
                  <div class="pg-caption">
                    <span class="pg-name">{{ itemLabel(block.item) }}</span>
                    <span class="pg-source">{{ block.item.kind === 'pdf' ? block.item.sourceName : '图片' }}</span>
                  </div>
                  <!-- 悬停浮层：册内首页多一个「收起」；左移 / 右移 分居两侧 -->
                  <div class="pg-actions" @click.stop>
                    <button :disabled="block.start === 0" @click.stop="moveItem(block.start, block.start - 1)"><ArrowLeft :size="14" /></button>
                    <button
                      v-if="block.bookletHead && block.item.booklet"
                      @click.stop="foldBooklet(block.item.booklet)"
                    ><FoldVertical :size="14" /></button>
                    <button :disabled="block.start === items.length - 1" @click.stop="moveItem(block.start, block.start + 1)"><ArrowRight :size="14" /></button>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </template>
      </section>

      <aside v-show="!props.toolsCollapsed" class="pt-settings" :style="{ width: `${props.toolsWidth || 300}px` }">
        <div class="pt-tools-head"><Wrench :size="14" /> 工具<span>{{ items.length ? `已准备 ${items.length} 页` : '未添加页面' }}</span></div>
        <div class="pt-tools-body">
        <button class="pt-preview-btn" :disabled="!exportReady.length" @click="openPreview"><Eye :size="13" /> 效果预览</button>
        <p class="pt-hint center">按导出设置渲染最终成品，与导出的 PDF 完全一致（共 {{ exportReady.length }} 页 → {{ sheetCount }} 张纸）。</p>

        <div class="pt-divider"></div>

        <div class="pt-settings-head">
          <h3>页面整理</h3>
          <small class="pt-pick">{{ selectedCount }} / {{ items.length }} 已选</small>
        </div>
        <div class="pt-ops">
          <button @click="toggleSelectAll" :disabled="!items.length">{{ allSelected ? '取消全选' : '全选' }}</button>
          <button @click="clearSelection" :disabled="!selectedCount">取消选择</button>
          <button @click="rotateSelection(-90)" :disabled="!selectedCount"><RotateCcw :size="12" /> 左旋</button>
          <button @click="rotateSelection(90)" :disabled="!selectedCount"><RotateCw :size="12" /> 右旋</button>
          <button @click="moveSelectionTo('start')" :disabled="!selectedCount">移到最前</button>
          <button @click="moveSelectionTo('end')" :disabled="!selectedCount">移到最后</button>
          <button @click="groupSelection" :disabled="selectedCount < 2"><Layers :size="12" /> 收成册</button>
          <button @click="ungroupSelection" :disabled="!selectedCount"><UnfoldVertical :size="12" /> 展开成册</button>
          <button @click="groupBySource" :disabled="!items.length"><Layers :size="12" /> 按来源成册</button>
          <button @click="unfoldAll" :disabled="!collapsedBooklets.size"><UnfoldVertical :size="12" /> 一键展开</button>
          <button class="danger" @click="removeSelection" :disabled="!selectedCount"><Trash2 :size="12" /> 删除选中</button>
        </div>
        <p class="pt-hint">同一文件的连续页、连续图片可收成册：整册拖动排序、整册选中旋转删除，点卡片上的「展开」恢复分页。导出与效果预览始终包含列表全部 {{ exportReady.length }} 页（选中只用于旋转、移动、删除等整理操作）。</p>

        <div class="pt-divider"></div>

        <div class="pt-settings-head">
          <h3>图片处理</h3>
          <small class="pt-pick">{{ enhancedCount }} / {{ imageCount }} 已处理</small>
        </div>
        <div class="pt-ops">
          <button @click="openProcess" :disabled="!selectedReadyCount"><Wand2 :size="12" /> 去背景</button>
          <button @click="restoreSelected" :disabled="!selectedEnhancedCount || processBusy">还原原图</button>
          <button @click="enhanceAllDefault" :disabled="!readyImageCount || processBusy"><Wand2 :size="12" /> 全部去背景</button>
          <button @click="restoreAll" :disabled="!enhancedCount || processBusy">全部还原</button>
        </div>
        <p class="pt-hint">拍照 / 扫描件先处理再导出。「去背景」对选中图片精修，「全部去背景」逐张自动取样一键处理；取样色只滤彩色底，灰白纸底会自动跳过（黑白自适应阈值直接压白，文字最清晰）。</p>

        <div class="pt-divider"></div>

        <label class="pt-field">
          <span>JPEG 质量 <b>{{ Math.round(quality * 100) }}%</b></span>
          <input v-model.number="quality" type="range" min="0.6" max="1" step="0.02" />
        </label>
        <div class="pt-note">
          PDF 页以矢量方式复用（不是截图），只调整位置与大小，不重排文字；JPG / PNG 图片直嵌，其他格式按上面的质量转码。
        </div>
        </div>
      </aside>
    </div>

    <div v-if="dragActive" class="pt-drop-hint">松开即可添加到列表</div>

    <!-- 图片处理：吸色去背景 + 文字增强 -->
    <div v-if="processModal" class="pt-modal" @click.self="closeProcess">
      <div class="pt-modal-card">
        <div class="pt-modal-head">
          <h3><Wand2 :size="15" /> 图片处理</h3>
          <span class="pt-modal-file">{{ processTarget?.name }}</span>
          <button class="pt-modal-close" @click="closeProcess"><X :size="16" /></button>
        </div>
        <div class="pt-process-body">
          <div class="pt-process-view">
            <canvas
              ref="processCanvasRef"
              class="pt-process-canvas"
             
              @click="onProcessPick"
            ></canvas>
            <div class="pt-process-tip">在左侧图上点击背景处取样（可多次吸取不同深浅的背景），参数实时预览</div>
          </div>
          <div class="pt-process-side">
            <div class="pt-process-label">背景取样色（{{ processColors.length }}）</div>
            <div class="pt-process-colors">
              <span v-for="hex in processColors" :key="hex" class="pt-process-chip" @click="processColors = processColors.filter((c) => c !== hex)">
                <i :style="{ background: hex }"></i>{{ hex }}
              </span>
              <span v-if="!processColors.length" class="pt-process-none">还没有取样色，可点「自动取样」或点击左侧图片背景处</span>
            </div>
            <div class="pt-process-samplerows">
              <button @click="autoSampleColors">自动取样</button>
              <button v-if="processColors.length" @click="processColors = []">清空取样</button>
            </div>

            <label class="pt-field">
              <span>背景容差 <b>{{ processTolerance }}%</b></span>
              <input v-model.number="processTolerance" type="range" min="4" max="90" step="2" />
            </label>
            <label class="pt-field">
              <span>输出模式</span>
              <select v-model="processMode">
                <option value="bw">黑白（文字最清晰，适合打印）</option>
                <option value="gray">保留灰度（只去背景）</option>
              </select>
            </label>
            <label v-if="processMode === 'bw'" class="pt-field">
              <span>文字粗细（局部对比） <b>{{ processThreshold }}</b></span>
              <input v-model.number="processThreshold" type="range" min="6" max="60" step="2" />
            </label>
            <p class="pt-hint">取样色只用来滤彩色底（黄纸、绿底纹、深色拍照底）。灰白 / 中性灰纸底不需要取样——黑白模式的局部自适应阈值本身就能把灰底压纯白、文字压纯黑，且不会误伤笔画；自动取样遇到这类底色会自动跳过滤色。彩色底时可点左侧图补采（可多次吸取），调大容差滤得更宽。</p>
            <label class="pt-process-all">
              <input v-model="processApplyAll" type="checkbox" />
              <span>用同样参数处理全部 {{ readyImageCount }} 张图片页</span>
            </label>
            <div class="pt-process-actions">
              <button @click="closeProcess">取消</button>
              <button class="primary" :disabled="processBusy" @click="applyProcess">{{ processBusy ? '处理中…' : '应用' }}</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 效果预览：按当前导出设置排版的结果 -->
    <div v-if="previewModal" class="pt-modal" @click.self="closePreview">
      <div class="pt-modal-card wide">
        <div class="pt-modal-head">
          <h3><Eye :size="15" /> 效果预览</h3>
          <span class="pt-modal-file">{{ previewInfo || '正在渲染…' }}</span>
          <div class="pt-zoom-ctrl">
            <button :disabled="previewZoom <= 1" @click="zoomPreview(-0.25)"><Minus :size="13" /></button>
            <span>{{ Math.round(previewZoom * 100) }}%</span>
            <button :disabled="previewZoom >= 2.5" @click="zoomPreview(0.25)"><Plus :size="13" /></button>
            <button v-if="previewZoom > 1" class="fit" @click="previewZoom = 1">适应</button>
          </div>
          <button class="pt-modal-close" @click="closePreview"><X :size="16" /></button>
        </div>
        <div class="pt-preview-body" @wheel="onPreviewWheel">
          <div v-if="previewLoading" class="pt-preview-loading">正在按导出设置排版渲染…</div>
          <div class="pt-preview-loading">带描边的白色矩形即纸张范围，纸外的空白不是页面内容；图片按长宽比完整放入纸张，两侧/上下余白属正常留白。放大后可用滚动条平铺查看细节。</div>
          <div class="pt-preview-sheets">
            <figure v-for="(_, i) in previewSheetCount" :key="i" class="pt-preview-sheet">
              <canvas :data-sheet-index="i" :style="{ width: previewSheetWidth }"></canvas>
              <figcaption>第 {{ i + 1 }} 张</figcaption>
            </figure>
          </div>
        </div>
      </div>
    </div>

    <div v-if="notice" class="pt-notice" :class="notice.kind">
      <component :is="notice.kind === 'ok' ? Check : AlertCircle" :size="14" />
      <span>{{ notice.text }}</span>
    </div>

    <div v-if="busy" class="pt-busy">
      <div class="pt-spinner"></div>
      <strong>正在生成 PDF…</strong>
      <span>文件仅在本地处理</span>
    </div>
  </div>
</template>

<style scoped>
.pdftool {
  position: relative; flex: 1; min-width: 0; min-height: 0;
  display: flex; flex-direction: column; background: var(--bg);
}

/* 顶部操作按钮已上移到应用顶栏（App.vue），这里只保留空态/列表内的小按钮 */
.pt-btn {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px;
  border: 1px solid var(--border); border-radius: 6px; background: #fff; color: #475569; font-size: 12px; white-space: nowrap;
}
.pt-btn:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent); border-color: var(--border-strong); }
.pt-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.pt-btn.primary:hover:not(:disabled) { background: #2d6185; color: #fff; }
.pt-btn.ghost { color: var(--muted); }
.pt-hidden { display: none; }

.pt-body { flex: 1; min-height: 0; display: flex; }
.pt-main { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; gap: 10px; padding: 14px 16px 16px; }

.pt-dropzone {
  flex: 1; min-height: 0; border: 1.5px dashed var(--border-strong); border-radius: 10px;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
  background: #fbfdff; color: var(--muted); cursor: pointer; transition: border-color .15s, background .15s;
}
.pt-dropzone:hover, .pt-dropzone.drag { border-color: var(--accent); background: var(--accent-soft); color: var(--accent); }
.pt-drop-icon { width: 46px; height: 46px; border-radius: 50%; display: grid; place-items: center; background: #eaf2f8; color: var(--accent); }
.pt-dropzone strong { font-size: 13px; font-weight: 600; color: #405569; }
.pt-dropzone span { font-size: 11px; }
.pt-drop-actions { display: flex; gap: 8px; margin-top: 4px; }

.pt-list-head { flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 11px; color: var(--muted); padding: 0 2px; }
.pt-list-head b { color: var(--accent); font-weight: 600; }
.pt-head-right { display: flex; align-items: center; gap: 10px; min-width: 0; }
.pt-tip { color: #a1adbb; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pt-zoom { flex: none; display: inline-flex; padding: 2px; gap: 2px; border-radius: 7px; background: var(--panel-alt); }
.pt-zoom button {
  height: 20px; padding: 0 8px; border: none; border-radius: 5px; background: transparent;
  color: var(--muted); font-size: 10px; line-height: 20px; cursor: pointer;
}
.pt-zoom button:hover { color: var(--accent); }
.pt-zoom button.on { background: #fff; color: var(--accent); font-weight: 600; box-shadow: 0 1px 3px rgba(15, 23, 42, .12); }

/* 页面卡片 */
.pt-grid {
  flex: 1; min-height: 0; overflow-y: auto; align-content: start;
  display: grid; grid-template-columns: repeat(var(--cols, 6), minmax(0, 1fr));
  gap: 12px; padding: 2px 2px 8px;
}
.pg-card {
  border: 1px solid var(--border); border-radius: 9px; padding: 6px; background: #fff;
  cursor: grab; transition: border-color .12s, box-shadow .12s, opacity .12s;
}
.pg-card:hover { border-color: var(--border-strong); box-shadow: 0 3px 12px rgba(15, 23, 42, .07); }
.pg-card.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
.pg-card.dragging { opacity: .42; }
.pg-card.drop-target { border-color: var(--accent); box-shadow: inset 0 0 0 1px var(--accent); }
.pg-card.error { border-color: #efc7c5; }
.pg-thumb { position: relative; aspect-ratio: 1 / 1.38; border-radius: 6px; overflow: hidden; background: #f4f6f9; }
.pg-canvas { display: block; width: 100%; height: 100%; }
.pg-state {
  position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 5px; padding: 6px; font-size: 11px; color: var(--muted); text-align: center;
}
.pg-state.error { color: #c1534f; }
.pg-top { position: absolute; top: 4px; left: 4px; display: flex; align-items: center; gap: 3px; max-width: calc(100% - 40px); }
.pg-order {
  flex: none; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 9px;
  display: grid; place-items: center; background: rgba(36, 48, 64, .7); color: #fff;
  font-size: 10px; line-height: 1; font-variant-numeric: tabular-nums;
}
.pg-order.on { background: var(--accent); }
.pg-kind {
  flex: none; height: 15px; padding: 0 5px; border-radius: 8px;
  display: grid; place-items: center; background: rgba(46, 97, 133, .8); color: #fff;
  font-size: 9px; line-height: 1; letter-spacing: .2px;
}
.pg-remove {
  position: absolute; top: 4px; right: 4px; width: 26px; height: 26px; padding: 0;
  border: none; border-radius: 50%; line-height: 0;
  display: grid; place-items: center; background: rgba(36, 48, 64, .62); color: #fff;
  cursor: pointer; opacity: 0; transition: opacity .12s, background .12s;
}
.pg-remove svg { display: block; }
.pg-remove:hover { background: #c1534f; }
.pg-card:hover .pg-remove, .pg-card:focus-within .pg-remove { opacity: 1; }

/* 收起的册：右上角「展开」按钮（在删除按钮左侧） */
.pg-expand {
  position: absolute; top: 4px; right: 34px; width: 26px; height: 26px; padding: 0;
  border: none; border-radius: 50%; line-height: 0;
  display: grid; place-items: center; background: rgba(36, 48, 64, .62); color: #fff;
  cursor: pointer; opacity: 0; transition: opacity .12s, background .12s;
}
.pg-expand svg { display: block; }
.pg-expand:hover { background: var(--accent); }
.pg-card:hover .pg-expand, .pg-card:focus-within .pg-expand { opacity: 1; }

/* 收起的册：卡片后面叠两张微旋转的纸，呈现「一叠」效果 */
.pg-booklet { position: relative; z-index: 0; }
.pg-booklet::before, .pg-booklet::after {
  content: ''; position: absolute; background: #fff; border: 1px solid var(--border);
  border-radius: 9px; z-index: -1; transition: box-shadow .12s;
}
.pg-booklet::before { inset: 2px -3px -3px 2px; transform: rotate(1.5deg); }
.pg-booklet::after { inset: 2px 2px -3px -3px; transform: rotate(-1.3deg); }
.pg-booklet:hover::before, .pg-booklet:hover::after { box-shadow: 0 3px 12px rgba(15, 23, 42, .07); }
.pg-booklet.selected { border-color: var(--accent); }
.pg-booklet.selected::before, .pg-booklet.selected::after { border-color: var(--accent); }

/* 文字浮层：压在缩略图底部，常显 */
.pg-caption {
  position: absolute; left: 0; right: 0; bottom: 0; padding: 16px 7px 5px;
  display: flex; flex-direction: column; gap: 1px; pointer-events: none;
  background: linear-gradient(180deg, rgba(20, 28, 38, 0) 0%, rgba(20, 28, 38, .58) 62%);
}
.pg-name { font-size: 10.5px; line-height: 1.35; color: #fff; font-weight: 500; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pg-source { font-size: 9px; line-height: 1.3; color: rgba(255, 255, 255, .78); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

/* 悬停浮层：左移 / 右移 分居缩略图中部两侧 */
.pg-actions {
  position: absolute; top: 50%; left: 4px; right: 4px; transform: translateY(-50%);
  display: flex; justify-content: space-between; align-items: center;
  opacity: 0; transition: opacity .13s; pointer-events: none;
}
.pg-card:hover .pg-actions, .pg-card:focus-within .pg-actions { opacity: 1; pointer-events: auto; }
.pg-actions button {
  width: 26px; height: 26px; padding: 0; border: none; border-radius: 50%; line-height: 0;
  display: grid; place-items: center; background: rgba(28, 38, 50, .78); color: #fff; cursor: pointer;
  backdrop-filter: blur(2px); box-shadow: 0 2px 8px rgba(15, 23, 42, .25);
}
.pg-actions button svg { display: block; }
.pg-actions button:hover:not(:disabled) { background: var(--accent); }
.pg-actions button:disabled { opacity: .3; cursor: default; }

/* 右侧工具栏：与浏览页 .tools 同款（白底通栏 + 粘性标题） */
.pt-settings {
  flex: none; width: 300px; overflow-y: auto; background: #fff;
  border-left: 1px solid var(--border); padding: 0 14px 14px;
}
.pt-tools-head {
  position: sticky; top: 0; z-index: 5; height: 38px; margin: 0 -14px; flex: none;
  display: flex; align-items: center; gap: 6px; padding: 0 14px;
  border-bottom: 1px solid var(--border); color: var(--accent); font-size: 12px; background: #fff;
}
.pt-tools-head span { margin-left: auto; color: #b3bdc9; font-size: 11px; }
.pt-tools-body { padding-top: 14px; }
.pt-settings-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
.pt-settings h3 { margin: 0; font-size: 13px; font-weight: 600; color: #35465a; }
.pt-pick { font-size: 10px; color: var(--muted); }
.pt-field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 13px; }
.pt-field > span { font-size: 11px; color: var(--muted); display: flex; justify-content: space-between; }
.pt-field > span b { color: var(--accent); font-weight: 600; }
.pt-field select { width: 100%; height: 30px; font-size: 12px; }
.pt-field input[type="range"] { width: 100%; accent-color: var(--accent); }
.pt-input { width: 100%; height: 30px; font-size: 12px; padding: 0 8px; border: 1px solid var(--border); border-radius: 6px; background: #fff; }
.pt-note { margin-top: 4px; padding: 9px 10px; border-radius: 7px; background: var(--panel-alt); color: var(--muted); font-size: 10px; line-height: 1.6; }
.pt-divider { height: 1px; background: var(--border); margin: 4px 0 12px; }
.pt-ops { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.pt-ops button {
  display: inline-flex; align-items: center; justify-content: center; gap: 4px;
  height: 28px; border: 1px solid var(--border); border-radius: 6px; background: #fff;
  color: #475569; font-size: 11px; cursor: pointer;
}
.pt-ops button:hover:not(:disabled) { background: var(--accent-soft); color: var(--accent); border-color: var(--border-strong); }
.pt-ops button:disabled { opacity: .42; cursor: default; }
.pt-ops button.danger { grid-column: span 2; color: #b64f4b; border-color: #efd5d3; }
.pt-ops button.span-2 { grid-column: span 2; }

/* 效果预览按钮 */
.pt-preview-btn {
  width: 100%; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 32px; border: 1px solid var(--accent); border-radius: 7px;
  background: var(--accent-soft); color: var(--accent); font-size: 12px; font-weight: 600; cursor: pointer;
}
.pt-preview-btn:hover:not(:disabled) { background: var(--accent); color: #fff; }
.pt-preview-btn:disabled { opacity: .42; cursor: default; }

/* 通用弹窗 */
.pt-modal {
  position: fixed; inset: 0; z-index: 60; display: grid; place-items: center;
  background: rgba(15, 23, 42, .48); backdrop-filter: blur(2px);
}
.pt-modal-card {
  width: min(880px, calc(100vw - 48px)); max-height: calc(100vh - 64px);
  display: flex; flex-direction: column; background: #fff; border-radius: 12px;
  box-shadow: 0 18px 48px rgba(15, 23, 42, .28); overflow: hidden;
}
.pt-modal-card.wide { width: min(960px, calc(100vw - 48px)); }
.pt-modal-head {
  flex: none; display: flex; align-items: center; gap: 10px; padding: 12px 16px;
  border-bottom: 1px solid var(--border);
}
.pt-modal-head h3 { display: inline-flex; align-items: center; gap: 6px; margin: 0; font-size: 13px; font-weight: 600; color: #2c3e52; }
.pt-modal-file { flex: 1; min-width: 0; font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pt-modal-close {
  flex: none; width: 26px; height: 26px; padding: 0; border: none; border-radius: 7px;
  display: grid; place-items: center; background: transparent; color: var(--muted); cursor: pointer;
}
.pt-modal-close:hover { background: var(--panel-alt); color: #2c3e52; }

/* 图片处理面板 */
.pt-process-body { flex: 1; min-height: 0; display: flex; gap: 0; }
.pt-process-view {
  flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 8px; padding: 14px; background:
    linear-gradient(45deg, #f3f6fa 25%, transparent 25%, transparent 75%, #f3f6fa 75%),
    linear-gradient(45deg, #f3f6fa 25%, transparent 25%, transparent 75%, #f3f6fa 75%);
  background-size: 18px 18px; background-position: 0 0, 9px 9px; overflow: auto;
}
.pt-process-canvas { max-width: 100%; max-height: calc(100% - 30px); object-fit: contain; cursor: crosshair; background: #fff; box-shadow: 0 2px 10px rgba(15, 23, 42, .12); }
.pt-process-tip { flex: none; font-size: 11px; color: var(--muted); }
.pt-process-side {
  flex: none; width: 250px; padding: 14px 16px; border-left: 1px solid var(--border);
  overflow-y: auto; display: flex; flex-direction: column; gap: 10px;
}
.pt-process-label { font-size: 11px; font-weight: 600; color: #3c4a5b; }
.pt-process-colors { display: flex; flex-wrap: wrap; gap: 5px; min-height: 24px; }
.pt-process-chip {
  display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 8px;
  border: 1px solid var(--border); border-radius: 11px; font-size: 10px; color: #475569; cursor: pointer;
}
.pt-process-chip:hover { border-color: #e2b7b3; color: #b64f4b; }
.pt-process-chip i { width: 12px; height: 12px; border-radius: 50%; border: 1px solid rgba(15, 23, 42, .18); }
.pt-process-none { font-size: 10px; color: var(--muted); }
.pt-process-samplerows { display: flex; gap: 6px; margin: 6px 0 2px; }
.pt-process-samplerows button { height: 22px; padding: 0 9px; border: 1px solid var(--border); border-radius: 6px; background: #fff; color: var(--muted); font-size: 10px; cursor: pointer; }
.pt-process-samplerows button:hover { color: var(--accent); border-color: var(--border-strong); background: var(--accent-soft); }
.pt-process-samplerows button:last-child:hover { color: #b64f4b; border-color: #e2b7b3; background: #fdf3f2; }
.pt-process-all { display: flex; align-items: center; gap: 6px; font-size: 11px; color: #475569; cursor: pointer; }
.pt-process-all input { accent-color: var(--accent); }
.pt-process-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 2px; }
.pt-process-actions button {
  height: 30px; border: 1px solid var(--border); border-radius: 7px; background: #fff;
  color: #475569; font-size: 12px; cursor: pointer;
}
.pt-process-actions button:hover:not(:disabled) { border-color: var(--border-strong); }
.pt-process-actions button.primary { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
.pt-process-actions button.primary:hover:not(:disabled) { background: #2d6185; }

/* 效果预览 */
.pt-preview-body { flex: 1; min-height: 0; overflow: auto; padding: 16px; background: var(--panel-alt); }
.pt-preview-loading { text-align: center; font-size: 12px; color: var(--muted); padding: 8px 0; }
.pt-preview-sheets { display: flex; flex-direction: column; align-items: center; gap: 14px; }
.pt-preview-sheet { margin: 0; display: flex; flex-direction: column; align-items: center; gap: 4px; }
.pt-preview-sheet canvas { height: auto; background: #fff; box-shadow: 0 2px 12px rgba(15, 23, 42, .16); outline: 1.5px solid var(--border-strong); outline-offset: -1px; }
.pt-preview-sheet figcaption { font-size: 10px; color: var(--muted); }
.pt-zoom-ctrl { display: flex; align-items: center; gap: 3px; margin-right: 8px; }
.pt-zoom-ctrl button {
  display: inline-flex; align-items: center; justify-content: center;
  width: 22px; height: 22px; padding: 0; border: 1px solid var(--border);
  border-radius: 6px; background: #fff; color: #46586c; cursor: pointer;
}
.pt-zoom-ctrl button:hover:not(:disabled) { border-color: var(--border-strong); color: #2c3e52; }
.pt-zoom-ctrl button:disabled { opacity: .4; cursor: default; }
.pt-zoom-ctrl button.fit { width: auto; padding: 0 8px; font-size: 11px; }
.pt-zoom-ctrl span { min-width: 40px; text-align: center; font-size: 11px; color: var(--muted); font-variant-numeric: tabular-nums; }
.pt-ops button.danger:hover:not(:disabled) { background: #fdf3f2; color: #b64f4b; border-color: #e2b7b3; }
.pt-ops button.span-2 { grid-column: span 2; }
.pt-hint.center { text-align: center; }
.pt-hint { margin: 9px 0 0; font-size: 10px; line-height: 1.6; color: #a1adbb; }

.pt-drop-hint {
  position: absolute; inset: 8px; z-index: 25; display: grid; place-items: center;
  border: 2px dashed var(--accent); border-radius: 12px; background: rgba(234, 242, 248, .82);
  color: var(--accent); font-size: 13px; font-weight: 600; pointer-events: none;
}
.pt-notice {
  position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 20;
  max-width: min(80%, 640px); display: flex; align-items: center; gap: 7px;
  padding: 8px 13px; border-radius: 8px; font-size: 11px; color: #fff; background: #35465a;
  box-shadow: 0 8px 24px rgba(15, 23, 42, .18);
}
.pt-notice.error { background: #b64f4b; }
.pt-busy {
  position: absolute; inset: 0; z-index: 30; display: flex; flex-direction: column;
  align-items: center; justify-content: center; gap: 9px; background: rgba(238, 241, 246, .72);
  backdrop-filter: blur(2px);
}
.pt-busy strong { font-size: 13px; color: #35465a; }
.pt-busy span { font-size: 11px; color: var(--muted); }
.pt-spinner { width: 30px; height: 30px; border: 3px solid #d7e4ef; border-top-color: var(--accent); border-radius: 50%; animation: pt-spin .8s linear infinite; }
@keyframes pt-spin { to { transform: rotate(360deg); } }
</style>
