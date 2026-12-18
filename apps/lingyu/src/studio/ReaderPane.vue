<script setup lang="ts">
/**
 * 自包含阅读窗格：用于原文件 / 修改后对比分栏。
 * PDF 走版式页（pdfjs 渲染到 canvas），Word 走阅读流（跨页拼接的连续段落），
 * 与工作室正常浏览保持一致的呈现方式。仅负责展示，不接入搜索/框选/高亮。
 */
import { ref, computed, watch, shallowRef, onMounted, onUnmounted, nextTick } from 'vue'
import { pdfjs } from '@lingyu/engine'
import { readBytes } from '@lingyu/mask-core'
import type { DocIR, DocBlock, DocHeadingHint, DocTextItem } from '@lingyu/shared'

const props = defineProps<{
  doc: DocIR | null
  zoom: number
  label: string
  tone?: 'plain' | 'accent'
}>()

type PdfDocumentProxy = Awaited<ReturnType<typeof pdfjs.getDocument>['promise']>

interface PageView {
  id: string
  kind: 'text' | 'word' | 'pdf'
  blocks: DocBlock[]
  text: string
  textItems?: DocTextItem[]
  width?: number
  height?: number
  sourceIndex?: number
}

const PAGE_SIZE = 8
const scrollEl = ref<HTMLElement | null>(null)
const pdfSource = shallowRef<PdfDocumentProxy | null>(null)
let pdfToken = 0
const renderedPages = ref<Record<number, boolean>>({})
const renderEpoch = ref(0)
const renderTasks = new Map<number, { epoch: number; task: { cancel(): void } | null }>()
let observer: IntersectionObserver | null = null
let resizeObserver: ResizeObserver | null = null
let resizeTimer: number | undefined

const pages = computed<PageView[]>(() => {
  const d = props.doc
  if (!d) return []
  const blocks = d.blocks ?? []
  if (d.pages?.length) {
    return d.pages.map((pg) => ({
      id: pg.id,
      kind: pg.kind,
      blocks: (pg.blockIds ?? []).map((id) => blocks.find((b) => b.id === id)).filter((b): b is DocBlock => Boolean(b)),
      text: pg.text,
      textItems: pg.textItems,
      width: pg.width,
      height: pg.height,
      sourceIndex: pg.sourceIndex,
    }))
  }
  const result: PageView[] = []
  for (let i = 0; i < blocks.length; i += PAGE_SIZE) {
    const group = blocks.slice(i, i + PAGE_SIZE)
    result.push({ id: `vp${result.length}`, kind: 'text', blocks: group, text: group.map((b) => b.text).join('\n') })
  }
  return result.length ? result : [{ id: 'vp0', kind: 'text', blocks: [], text: '' }]
})

const isPdf = computed(() => props.doc?.format === 'pdf')
const isCanvasPage = (pg: PageView) => Boolean(pg.width && pg.height && (isPdf.value || pg.textItems?.length))

/* ---------- Word 阅读流：跨页拼接的连续段落（复刻工作室阅读模式） ---------- */
interface ReadSegSource { text: string; start: number; end: number; page: number }
interface ReadPara {
  heading: boolean
  center: boolean
  indent: boolean
  items: ReadSegSource[]
  /** 表格行单元格，对比栏同样按表格结构展示 */
  cells?: string[]
}

const normText = (t: string) => t.replace(/\s+/g, '')
function headingHint(text: string): DocHeadingHint | undefined {
  const key = normText(text)
  if (!key) return undefined
  return props.doc?.headingHints?.find((h) => normText(h.text) === key)
}
function matchOutline(pageIndex: number, text: string): boolean {
  const t = normText(text)
  if (!t) return false
  return (props.doc?.outline ?? []).some((o) => {
    if (o.pageIndex !== pageIndex) return false
    const title = normText(o.title).replace(/…$/, '')
    return !!title && (t === title || t.startsWith(title) || title.startsWith(t))
  })
}

function textPageParas(pg: PageView, pageIndex: number): ReadPara[] {
  if (pg.blocks.length) {
    return pg.blocks.map((b) => {
      const hint = headingHint(b.text)
      return {
        heading: Boolean(hint) || matchOutline(pageIndex, b.text), center: hint?.center ?? false, indent: false,
        items: [{ text: b.text, start: 0, end: b.text.length, page: pageIndex }],
      }
    })
  }
  return (pg.text || '').split('\n').map((t) => {
    const hint = headingHint(t)
    return {
      heading: Boolean(hint) || matchOutline(pageIndex, t), center: hint?.center ?? false, indent: false,
      items: [{ text: t, start: 0, end: t.length, page: pageIndex }],
    }
  })
}

interface RowBox { x0: number; x1: number; yTop: number; fs: number; items: DocTextItem[] }
function groupPageParas(pg: PageView, pageIndex: number): ReadPara[] {
  const sorted = [...(pg.textItems ?? [])].sort((a, b) => (a.y - b.y) || (a.x - b.x))
  if (!sorted.length || !pg.width || !pg.height) return []
  const pw = pg.width, ph = pg.height
  const heights = sorted.map((it) => it.height).sort((a, b) => a - b)
  const medH = heights[Math.floor(heights.length / 2)] || 0.01
  const rowTol = medH * 0.45
  const rows: RowBox[] = []
  let cur: RowBox | null = null
  for (const it of sorted) {
    const cy = it.y + it.height / 2
    if (cur && Math.abs(cy - (cur.yTop + cur.fs / 2)) <= rowTol) {
      cur.items.push(it)
      cur.x0 = Math.min(cur.x0, it.x); cur.x1 = Math.max(cur.x1, it.x + it.width)
      cur.yTop = Math.min(cur.yTop, it.y)
    } else {
      cur = { x0: it.x, x1: it.x + it.width, yTop: it.y, fs: it.height, items: [it] }
      rows.push(cur)
    }
  }
  for (const r of rows) {
    r.items.sort((a, b) => a.x - b.x)
    const hs = r.items.map((i) => i.height).sort((a, b) => a - b)
    r.fs = hs[Math.floor(hs.length / 2)] || medH
  }
  const isPageNoRow = (r: RowBox) => {
    const t = normText(r.items.map((i) => i.text).join(''))
    if (!t || t.length > 7) return false
    if (!/^[0-9IVXLCivxlc\-–—.\s]+$/.test(t)) return false
    return r.yTop + r.fs > ph * 0.9 || r.yTop < ph * 0.075
  }
  const contentRows = rows.filter((r) => !isPageNoRow(r))
  if (!contentRows.length) return []
  const marginX = Math.min(...contentRows.map((r) => r.x0))
  const maxRight = Math.max(...contentRows.map((r) => r.x1))
  const paras: ReadPara[] = []
  let buf: RowBox[] = []
  const flush = () => {
    if (!buf.length) return
    const first = buf[0]
    const joined = normText(buf.flatMap((r) => r.items).map((i) => i.text).join(''))
    const hint = headingHint(joined)
    const heading = Boolean(hint) || matchOutline(pageIndex, joined)
    const charW = (first.fs * ph) / pw
    const center = hint?.center ?? (buf.length === 1 && (first.x0 - marginX) > charW * 5 && (maxRight - first.x1) > charW * 5)
    const indent = !heading && !center && (first.x0 - marginX) > charW * 1.15
    paras.push({
      heading, center, indent,
      items: buf.flatMap((r) => r.items).map((i) => ({ text: i.text, start: i.start, end: i.end, page: pageIndex })),
    })
    buf = []
  }
  contentRows.forEach((r, ri) => {
    // Word 原文标题独占一段，保证居中与加粗按原格式呈现
    const rowIsHeading = Boolean(headingHint(normText(r.items.map((i) => i.text).join(''))))
    if (rowIsHeading && buf.length) flush()
    if (ri) {
      const prev = contentRows[ri - 1]
      const fs = Math.max(prev.fs, r.fs)
      const charW = (fs * ph) / pw
      const pitch = r.yTop - prev.yTop
      const indentStart = (r.x0 - marginX) > charW * 1.15
      const atMargin = (r.x0 - marginX) <= charW * 0.5
      const prevShort = (maxRight - prev.x1) > charW * 2
      if (indentStart || pitch > fs * 2.3 || (prevShort && atMargin)) flush()
    }
    buf.push(r)
    if (rowIsHeading) flush()
  })
  flush()
  return paras
}

function paraEndsOpen(para: ReadPara): boolean {
  const t = normText(para.items.map((i) => i.text).join(''))
  return t.length > 0 && !/[。！？…”』」）)]$/.test(t)
}
function canStitch(prev: ReadPara, next: ReadPara): boolean {
  if (prev.heading || prev.center) return false
  if (next.heading || next.center || next.indent) return false
  return paraEndsOpen(prev)
}
/** Word 表单：用 OOXML 阅读单元还原表格行，避免对比栏也把表单拉平 */
function unitsParas(units: NonNullable<DocIR['readingUnits']>, pageList: PageView[]): ReadPara[] {
  const out: ReadPara[] = []
  let cursor = 0
  const locate = (text: string): number => {
    const key = text.replace(/\s+/g, '').slice(0, 12)
    if (!key) return Math.min(cursor, Math.max(0, pageList.length - 1))
    for (let step = 0; step < pageList.length; step++) {
      const p = (cursor + step) % pageList.length
      if ((pageList[p]?.text ?? '').replace(/\s+/g, '').includes(key)) {
        cursor = p
        return p
      }
    }
    return Math.min(cursor, Math.max(0, pageList.length - 1))
  }
  for (const unit of units) {
    const page = locate(unit.text)
    if (unit.kind === 'table' && unit.cells?.length) {
      out.push({
        heading: false, center: false, indent: false, cells: unit.cells,
        items: unit.cells.map((text, i) => ({ text, start: i, end: i + text.length, page })),
      })
    } else if (unit.text) {
      out.push({
        heading: false, center: false, indent: false,
        items: [{ text: unit.text, start: 0, end: unit.text.length, page }],
      })
    }
  }
  return out
}

const readView = computed<ReadPara[]>(() => {
  const units = props.doc?.readingUnits
  if (units?.length) return unitsParas(units, pages.value)
  const lists = pages.value.map((pg, pageIndex) =>
    pg.textItems?.length && pg.width && pg.height ? groupPageParas(pg, pageIndex) : textPageParas(pg, pageIndex))
  const out: ReadPara[] = []
  for (let p = 0; p < lists.length; p++) {
    for (let i = 0; i < lists[p].length; i++) {
      const para = lists[p][i]
      const prev = out[out.length - 1]
      if (p > 0 && i === 0 && prev && canStitch(prev, para)) {
        prev.items.push(...para.items)
        continue
      }
      out.push(para)
    }
  }
  return out
})

/* ---------- PDF 版式渲染 ---------- */
function resetState(): void {
  pdfToken++
  for (const rec of renderTasks.values()) rec.task?.cancel()
  renderTasks.clear()
  renderedPages.value = {}
  const prev = pdfSource.value
  pdfSource.value = null
  if (prev) void prev.destroy()
}

async function ensurePdfSource(): Promise<void> {
  const d = props.doc
  const token = ++pdfToken
  // Word 阅读流只用 DocIR 文本，无需转 PDF；避免两栏各跑一次缓慢的 Word COM
  if (!d || d.format !== 'pdf') return
  try {
    const bytes = await readBytes(d.sourcePath ?? '')
    if (token !== pdfToken) return
    const loaded = await pdfjs.getDocument({ data: bytes, isEvalSupported: false }).promise
    if (token !== pdfToken) { void loaded.destroy(); return }
    if (loaded.numPages !== pages.value.length) { void loaded.destroy(); return }
    pdfSource.value = loaded
    bumpEpoch()
  } catch {
    // 渲染源不可用：保留文本回退
  }
}

function bumpEpoch(): void {
  renderEpoch.value++
  nextTick(setupObserver)
}

function setupObserver(): void {
  observer?.disconnect()
  const container = scrollEl.value
  if (!container || !isPdf.value) return
  observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const index = Number((entry.target as HTMLElement).dataset.page)
      if (Number.isInteger(index)) void renderPage(index)
    }
  }, { root: container, rootMargin: '600px 0px' })
  for (const el of Array.from(container.querySelectorAll<HTMLElement>('[data-page]'))) observer.observe(el)
}

async function renderPage(index: number): Promise<void> {
  if (!isPdf.value) return
  const pageEl = scrollEl.value?.querySelector<HTMLElement>(`[data-page="${index}"]`)
  const canvas = pageEl?.querySelector<HTMLCanvasElement>('canvas.reader-image')
  const source = pdfSource.value
  const pg = pages.value[index]
  if (!pageEl || !canvas || !source || !pg || !isCanvasPage(pg)) return
  const epoch = renderEpoch.value
  const previous = renderTasks.get(index)
  if (previous && previous.epoch === epoch) return
  previous?.task?.cancel()
  const record: { epoch: number; task: { cancel(): void } | null } = { epoch, task: null }
  renderTasks.set(index, record)
  try {
    const pageNo = (pg.sourceIndex ?? index) + 1
    const pdfPage = await source.getPage(pageNo)
    if (renderTasks.get(index) !== record) return
    const cssWidth = pageEl.clientWidth || Math.round(920 * props.zoom)
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    const pageWidth = Math.max(1, pg.width || 595)
    const scale = Math.min(Math.max(0.05, (cssWidth / pageWidth) * dpr), 2560 / pageWidth)
    const viewport = pdfPage.getViewport({ scale })
    canvas.width = Math.max(1, Math.floor(viewport.width))
    canvas.height = Math.max(1, Math.floor(viewport.height))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const task = pdfPage.render({ canvasContext: ctx, viewport })
    record.task = task
    await task.promise
    if (renderTasks.get(index) !== record) return
    renderedPages.value = { ...renderedPages.value, [index]: true }
  } catch {
    // 取消/失败：保持文本回退
  } finally {
    if (renderTasks.get(index) === record) record.task = null
  }
}

function pageStyle(pg: PageView): Record<string, string | number> {
  const style: Record<string, string | number> = {
    width: `${Math.round(920 * props.zoom)}px`,
    maxWidth: props.zoom <= 1 ? '100%' : 'none',
  }
  if (isCanvasPage(pg) && pg.width && pg.height) {
    style.minHeight = '0px'
    style.aspectRatio = `${pg.width} / ${pg.height}`
  }
  return style
}

/** 供外层目录/缩略图跳转调用：PDF 定位到页，Word 定位到包含该页的首个段落 */
function scrollToPage(pageIndex: number, topRatio = 0): void {
  const container = scrollEl.value
  if (!container) return
  nextTick(() => {
    if (isPdf.value) {
      const nodes = Array.from(container.querySelectorAll<HTMLElement>('[data-page]'))
      let target = nodes.find((n) => Number(n.dataset.page) === pageIndex)
      if (!target) {
        for (const n of nodes) if (Number(n.dataset.page) <= pageIndex) target = n
      }
      if (!target) return
      const top = target.offsetTop + Math.max(0, Math.min(1, topRatio)) * target.offsetHeight
      container.scrollTo({ top: Math.max(0, top - 12), behavior: 'smooth' })
      return
    }
    const pi = readView.value.findIndex((p) => p.items.some((it) => it.page === pageIndex))
    const el = container.querySelector<HTMLElement>(`[data-para="${pi >= 0 ? pi : 0}"]`)
    if (el) container.scrollTo({ top: Math.max(0, el.offsetTop - 12), behavior: 'smooth' })
  })
}

/** 目录条目定位：Word 按标题文本匹配段落，PDF 用页内 top 比例 */
function scrollToOutline(item: { title: string; pageIndex: number; top?: number }): void {
  if (!isPdf.value) {
    let title = item.title.replace(/\s+/g, '')
    if (title.endsWith('…')) title = title.slice(0, -1)
    const pi = readView.value.findIndex((p) => {
      if (!p.items.some((it) => it.page === item.pageIndex)) return false
      const t = p.items.map((i) => i.text).join('').replace(/\s+/g, '')
      return t === title || t.startsWith(title) || title.startsWith(t)
    })
    if (pi >= 0) {
      nextTick(() => {
        const el = scrollEl.value?.querySelector<HTMLElement>(`[data-para="${pi}"]`)
        if (el) scrollEl.value?.scrollTo({ top: Math.max(0, el.offsetTop - 12), behavior: 'smooth' })
      })
      return
    }
  }
  scrollToPage(item.pageIndex, isPdf.value ? (item.top ?? 0) : 0)
}

defineExpose({ scrollToPage, scrollToOutline })

watch(() => props.doc?.id, () => {
  resetState()
  void ensurePdfSource()
})
watch(() => props.zoom, () => bumpEpoch())

onMounted(() => {
  void ensurePdfSource()
  if (scrollEl.value) {
    resizeObserver = new ResizeObserver(() => {
      window.clearTimeout(resizeTimer)
      resizeTimer = window.setTimeout(bumpEpoch, 160)
    })
    resizeObserver.observe(scrollEl.value)
  }
})
onUnmounted(() => {
  pdfToken++
  observer?.disconnect(); observer = null
  resizeObserver?.disconnect(); resizeObserver = null
  window.clearTimeout(resizeTimer)
  for (const rec of renderTasks.values()) rec.task?.cancel()
  renderTasks.clear()
  if (pdfSource.value) void pdfSource.value.destroy()
})
</script>

<template>
  <section class="reader-pane" :class="{ 'pane-accent': tone === 'accent' }">
    <div class="reader-pane-head">
      <span class="pane-badge">{{ label }}</span>
      <span class="pane-name">{{ doc?.name || '—' }}</span>
      <span class="pane-count">{{ pages.length }} 页</span>
    </div>
    <div v-if="!doc" class="pane-empty">无文档</div>
    <div v-else-if="isPdf" ref="scrollEl" class="reader-scroll pane-scroll">
      <div v-for="(pg, i) in pages" :key="pg.id" class="reader-page" :data-page="i" :style="pageStyle(pg)">
        <canvas v-show="renderedPages[i]" class="reader-image"></canvas>
        <div v-if="!renderedPages[i]" class="reader-text" :style="{ fontSize: `${Math.round(14 * zoom)}px` }">
          <template v-if="pg.blocks.length">
            <div v-for="b in pg.blocks" :key="b.id" class="reader-line">{{ b.text || '（空行）' }}</div>
          </template>
          <template v-else-if="pg.text">
            <div v-for="(line, li) in pg.text.split('\n')" :key="li" class="reader-line">{{ line }}</div>
          </template>
        </div>
      </div>
    </div>
    <div v-else ref="scrollEl" class="reader-scroll read-scroll pane-scroll">
      <div class="read-article" :style="{ fontSize: `${(16 * zoom).toFixed(1)}px` }">
        <template v-for="(para, pi) in readView" :key="pi">
          <div v-if="para.cells?.length" class="read-para read-table-row" :data-para="pi"
            :style="{ gridTemplateColumns: `repeat(${para.cells.length}, minmax(0, 1fr))` }">
            <span v-for="(cell, ci) in para.cells" :key="ci" class="read-cell">{{ cell }}</span>
          </div>
          <p v-else class="read-para" :data-para="pi"
            :class="{ 'read-heading': para.heading, 'read-center': para.center, 'read-indent': para.indent }">{{ para.items.map((it) => it.text).join('') }}</p>
        </template>
        <div v-if="!readView.length" class="reader-empty">没有可显示的文本</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.reader-pane { display: flex; flex-direction: column; flex: 1 1 0; min-width: 0; min-height: 0; background: #e9edf3; border-right: 1px solid #cdd6e2; }
.reader-pane:last-child { border-right: none; }
.pane-empty { flex: 1; display: grid; place-items: center; color: #94a3b8; font-size: 12px; }
.pane-scroll { padding: 14px 12px 24px; }
</style>
