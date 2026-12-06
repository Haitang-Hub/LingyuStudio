/**
 * PDF 不可逆遮盖（浏览器环境移植自旧 core/pdfredact.js）
 *
 * 设计要点不变：
 *  - 不复用 maskText 的可还原编码，也不写 vault：PDF 分支一次性涂黑，无法还原。
 *  - 文本 PDF：pdfjs 取文本层与字形坐标，detect() 命中后映射到页面矩形。
 *  - 图片 / 扫描 PDF：pdfjs 渲染成位图，OCR 走 Tauri 命令（引擎进程由 Rust 常驻管理）。
 *  - 遮盖方式：命中页渲染后画不透明黑框，以图片嵌入新 PDF；未命中页直接复制原页。
 */
import { PDFDocument } from 'pdf-lib'
import pdfjs from './pdfjs'
import { detect } from './detector'
import { TYPE_LABEL } from './masker'
import { collectEntities, mergeEntities, createEntities } from './entities'
import { residualCheckDetailed } from './residual'
import * as pdfflow from './pdfflow'
import { basename, dirname, extOf, join } from './paths'
import { bytesToBase64, readBytes, ocrRecognize, writeBytes, removeFile } from './tauri-io'

const REDACTED_SUFFIX = '_屏蔽'
const REDACTED_SUFFIX_RE = new RegExp(`${REDACTED_SUFFIX}(?:_\\d{1,3})?$`)

/** PDF 不可逆遮盖结果路径：xxx_屏蔽.pdf（命名与全项目统一） */
export function redactedPathOf(p: string): string {
  const base = basename(p)
  const ext = extOf(p)
  const stem = ext ? base.slice(0, base.length - ext.length - 1) : base
  return join(dirname(p), `${stem.replace(REDACTED_SUFFIX_RE, '')}${REDACTED_SUFFIX}${ext ? '.' + ext : ''}`)
}

/* ---------------- 文本层定位 ---------------- */

/** pdfjs 文本项 → 检测流（pdfflow）：视觉行拼段 + 字符级字形框映射 */
async function pageTextWithBoxes(page: any) {
  const tc = await page.getTextContent()
  const items: any[] = []
  for (const it of tc.items as any[]) {
    if (typeof it.str !== 'string' || !it.str) continue
    items.push({ str: it.str, transform: it.transform, width: it.width, height: it.height })
  }
  return pdfflow.buildFlowFromItems(items as any)
}

/** 命中区间 → 涂黑区域：跨行命中按行拆分（并集会横盖整行） */
function boxesFromHits(hits: any, chars: any) {
  return pdfflow.boxesFromHits(hits, chars)
}

/** 命中区域绘制：矩形组合并填充；quad 组（倾斜 OCR 文字）按扫掠四边形外扩后多边形填充 */
function drawRedactBoxes(ctx: CanvasRenderingContext2D, groups: any[], padding: number, style: any = {}) {
  const rects: any[] = []
  const quads: any[] = []
  for (const g of groups || []) {
    if (Array.isArray((g as any).quad)) quads.push(g)
    else rects.push(g)
  }
  const white = style.blockColor === 'white'
  ctx.fillStyle = white ? '#ffffff' : '#000000'
  const drawn: Array<{ x: number; y: number; w: number; h: number; type?: string }> = []
  for (const b of mergeBoxes(rects, padding)) {
    ctx.fillRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1)
    drawn.push({ x: b.x1, y: b.y1, w: b.x2 - b.x1, h: b.y2 - b.y1, type: b.type })
  }
  for (const g of quads) {
    const poly = pdfflow.expandQuad(g.quad, padding)
    ctx.beginPath()
    poly.forEach((p: any, i: number) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])))
    ctx.closePath()
    ctx.fill()
    const bb = g.bbox || { x1: poly[0][0], y1: Math.min(...poly.map((p: any) => p[1])), y2: Math.max(...poly.map((p: any) => p[1])) }
    drawn.push({ x: bb.x1, y: bb.y1, w: Math.max(...poly.map((p: any) => p[0])) - bb.x1, h: Math.max(1, bb.y2 - bb.y1), type: g.type })
  }
  // 可选：在遮挡块上叠加类型标注；黑块白字、白块黑字，固定用检测项类型
  if (style.showLabel && drawn.length) {
    ctx.fillStyle = white ? '#000000' : '#ffffff'
    ctx.textBaseline = 'middle'
    for (const b of drawn) {
      const label = (TYPE_LABEL as Record<string, string>)[String(b.type || '')] || '已屏蔽'
      // 字号取遮挡块高度的 60%（垂直居中绘制）：块高全占会顶到边缘，60% 留出呼吸感
      const size = Math.max(1, Math.round(b.h * 0.6))
      ctx.font = `${size}px sans-serif`
      ctx.fillText(label, b.x + 1, b.y + b.h / 2, Math.max(1, b.w - 2))
    }
  }
}

/** padding 扩展并合并同行重叠框（判定同行：垂直重叠 > 矮框高 60% 且水平近邻） */
function mergeBoxes(boxes: any[], padding: number) {
  const padded = boxes.map((b) => ({
    x1: b.x1 - padding, y1: b.y1 - padding,
    x2: b.x2 + padding, y2: b.y2 + padding,
    type: b.type,
  }))
  const out: any[] = []
  for (const b of padded) {
    let merged = false
    for (let i = 0; i < out.length; i++) {
      const a = out[i]
      const hA = a.y2 - a.y1, hB = b.y2 - b.y1
      const yOverlap = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1)
      const xOverlap = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1)
      const sameLine = yOverlap > Math.min(hA, hB) * 0.6
      const nearOnX = xOverlap >= -padding * 2
      if (sameLine && nearOnX) {
        out[i] = {
          x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1),
          x2: Math.max(a.x2, b.x2), y2: Math.max(a.y2, b.y2),
          type: a.type || b.type,
        }
        merged = true
        break
      }
    }
    if (!merged) out.push(b)
  }
  return out
}

/* ---------------- 页面渲染 ---------------- */

async function renderPage(page: any, dpi: number) {
  const scale = dpi / 72
  const vp1 = page.getViewport({ scale: 1 })
  const vp = page.getViewport({ scale })
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(vp.width))
  canvas.height = Math.max(1, Math.round(vp.height))
  const ctx = canvas.getContext('2d')!
  await page.render({ canvasContext: ctx, viewport: vp }).promise
  return { canvas, ctx, vp, vp1, scale }
}

/** 画布 → PNG 字节（同步 dataURL，页面尺寸 ≤ 数千像素时可接受） */
function canvasToPngBytes(canvas: HTMLCanvasElement): Uint8Array {
  const url = canvas.toDataURL('image/png')
  const b64 = url.slice(url.indexOf(',') + 1)
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** PDF 用户空间坐标（y 向上）→ 画布像素坐标（y 向下），兼容页面旋转 */
function pdfBoxesToPixels(boxes: any[], vp: any) {
  return boxes.map((b) => {
    const r = vp.convertToViewportRectangle([b.x1, b.y1, b.x2, b.y2])
    return {
      x1: Math.min(r[0], r[2]), y1: Math.min(r[1], r[3]),
      x2: Math.max(r[0], r[2]), y2: Math.max(r[1], r[3]),
      type: b.type,
    }
  })
}

/* ---------------- OCR（Rust 常驻引擎） ---------------- */

/** 对一张位图跑 OCR，返回带像素框的文字块 */
async function runOcr(imageBytes: Uint8Array): Promise<any[]> {
  try {
    const res = await ocrRecognize(bytesToBase64(imageBytes))
    if (res.code === 101) return []
    if (res.code !== 100) throw new Error((res as any).error || `OCR 引擎返回错误码 ${res.code}`)
    return res.lines as any[]
  } catch (err: any) {
    if (String(err).includes('未找到 RapidOCR-json 引擎')) {
      throw Object.assign(new Error(String(err)), { code: 'OCR_ENGINE_NOT_FOUND' })
    }
    throw err
  }
}

/** OCR 文字块 → 检测流：块内剥空格、块间按行距启发式拼段，字符框块内等宽内插 */
function ocrTextWithBoxes(blocks: any[]) {
  return pdfflow.buildFlowFromBlocks(blocks)
}

/**
 * 产物复核：重新渲染涂黑页 → OCR → 用同一实体表检测。
 * 用于发现「黑框与文字错位」这类仅靠编辑坐标无法察觉的泄漏。
 */
async function verifyRedactedPages(outBytes: Uint8Array, pages: Set<number>, detectOpts: any, dpi: number) {
  const doc = await pdfjs.getDocument({ data: outBytes, isEvalSupported: false }).promise
  const findings: any[] = []
  try {
    for (const pn of [...pages].sort((a, b) => a - b)) {
      const page = await doc.getPage(pn)
      const r = await renderPage(page, dpi)
      const blocks = await runOcr(canvasToPngBytes(r.canvas))
      if (!blocks.length) continue
      const info = ocrTextWithBoxes(blocks)
      const report = residualCheckDetailed(info.text, detectOpts.toggles, undefined, detectOpts.knownEntities)
      for (const it of report ? report.items : []) findings.push({ page: pn, ...it })
    }
  } finally {
    try { await doc.destroy(); } catch { /* ignore */ }
  }
  return findings
}

/* ---------------- 主流程 ---------------- */

/**
 * PDF 不可逆遮盖（两遍处理）：
 *  1. 收集：文本页取检测流；扫描页渲染 + OCR（块暂存）；全文档段落语料收集实体表。
 *  2. 检测：套用全文档实体表逐页检测；命中页渲染 + 涂黑 + 以图片嵌入；未命中页复制原页。
 */
export async function redactPdfFile(
  filePath: string,
  toggles: any,
  outPath: string | undefined,
  opts: any = {},
): Promise<any> {
  let pdf: any = null
  try {
    const bytes = await readBytes(filePath)
    const dpi = Math.max(96, Math.min(400, Number(opts.dpi) || 200))
    const padding = Number(opts.padding) || 2
    const redactStyle = {
      blockColor: opts.blockColor === 'white' ? 'white' : 'black',
      showLabel: !!opts.showLabel,
    }
    // 文件独立：只从本 PDF 自身预扫确认实体；不读账本、缓存或其他文件的实体。
    const knownIn = createEntities()
    const detectOptionsRef: any = { toggles, knownEntities: knownIn }
    // pdfjs 会把 data.buffer transfer 给 worker，传入的 Uint8Array 随即失效；
    // 下面 PDFDocument.load(bytes) 复制未命中页时还要用原始字节，必须传副本。
    pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise
    const total = pdf.numPages

    const counts: Record<string, number> = {}
    const hitPages = new Set<number>()
    let count = 0
    let usedOcr = false
    const pageFlows = new Map<number, any>()
    const ocrBlocks = new Map<number, any[]>()
    const corpus: string[] = []

    // ── 第一遍：收集（文本层流 + 扫描页 OCR），不检测 ──
    for (let pn = 1; pn <= total; pn++) {
      const page = await pdf.getPage(pn)
      const info = await pageTextWithBoxes(page)
      if (info.text.trim()) {
        pageFlows.set(pn, info)
        corpus.push(...info.text.split('\n'))
        continue
      }
      // 无文本层：渲染 + OCR，块暂存（第二遍检测时用）
      const r = await renderPage(page, dpi)
      let blocks: any[]
      try {
        blocks = await runOcr(canvasToPngBytes(r.canvas))
      } catch (err: any) {
        try { await pdf.destroy(); } catch { /* ignore */ }
        pdf = null
        if (err.code === 'OCR_ENGINE_NOT_FOUND') {
          return { ok: false, path: filePath, skipped: 'pdf-no-text', reason: String(err.message || err) }
        }
        throw err
      }
      usedOcr = true
      ocrBlocks.set(pn, blocks)
      const ocrInfo = ocrTextWithBoxes(blocks)
      corpus.push(...ocrInfo.text.split('\n'))
    }

    if (pageFlows.size === 0 && ocrBlocks.size === 0) {
      try { await pdf.destroy(); } catch { /* ignore */ }
      pdf = null
      return { ok: true, path: filePath, count: 0, skipped: 'no-pii' }
    }

    // 全文档实体表 = 本 PDF 自身语料自收集
    const selfKnown = corpus.some((s) => s.trim()) ? collectEntities(corpus, { toggles }) : null
    const known = mergeEntities(knownIn, selfKnown)
    detectOptionsRef.knownEntities = known

    // ── 第二遍：按命中情况逐页组装 ──
    let outDoc: PDFDocument | null = null
    let srcLib: PDFDocument | null = null
    let copyUnavailable = false // pdf-lib 读不了源文件时退化为整页栅格化
    const pendingCopies: number[] = [] // 首个命中页之前的干净页，延后补进输出（保持页序）

    const embedRendered = async (pn: number) => {
      const page = await pdf!.getPage(pn)
      const r = await renderPage(page, dpi)
      const png = canvasToPngBytes(r.canvas)
      const img = await outDoc!.embedPng(png as any)
      const outPage = outDoc!.addPage([r.vp1.width, r.vp1.height])
      outPage.drawImage(img, { x: 0, y: 0, width: r.vp1.width, height: r.vp1.height })
    }

    const ensureOut = async () => {
      if (outDoc) return
      outDoc = await PDFDocument.create()
      try {
        srcLib = await PDFDocument.load(bytes as any, { ignoreEncryption: true, updateMetadata: false })
      } catch {
        srcLib = null
        copyUnavailable = true
      }
      while (pendingCopies.length) {
        const idx = pendingCopies.shift()!
        if (copyUnavailable) {
          await embedRendered(idx + 1)
        } else {
          const [copied] = await outDoc.copyPages(srcLib!, [idx])
          outDoc.addPage(copied)
        }
      }
    }

    const copyPage = async (idx: number) => {
      if (!outDoc) { pendingCopies.push(idx); return }
      if (copyUnavailable) { await embedRendered(idx + 1); return }
      const [copied] = await outDoc.copyPages(srcLib!, [idx])
      outDoc.addPage(copied)
    }

    for (let pn = 1; pn <= total; pn++) {
      const idx = pn - 1
      const flow = pageFlows.get(pn)
      const blocks = ocrBlocks.get(pn)
      if (!flow && !blocks) { await copyPage(idx); continue }

      // 先检测（不渲染）：命中才光栅化，未命中页照抄原页
      let boxes: any[] = []
      if (flow) {
        const res = detect(flow.text, detectOptionsRef)
        if (res.items.length) {
          hitPages.add(pn)
          const page = await pdf.getPage(pn)
          const vp = page.getViewport({ scale: dpi / 72 })
          boxes = pdfBoxesToPixels(boxesFromHits(res.items, flow.chars), vp)
          count += res.items.length
          for (const it of res.items) counts[it.type] = (counts[it.type] || 0) + 1
        }
      } else {
        const ocrInfo = ocrTextWithBoxes(blocks as any[])
        const res = (blocks as any[]).length ? detect(ocrInfo.text, detectOptionsRef) : { items: [] }
        if (res.items.length) {
          hitPages.add(pn)
          boxes = boxesFromHits(res.items, ocrInfo.chars)
          count += res.items.length
          for (const it of res.items) counts[it.type] = (counts[it.type] || 0) + 1
        }
      }
      if (!boxes.length) { await copyPage(idx); continue }

      // 命中页：渲染 + 涂黑 + 以图片嵌入
      const page = await pdf.getPage(pn)
      const r = await renderPage(page, dpi)
      await ensureOut()
      drawRedactBoxes(r.ctx, boxes, padding * r.scale, redactStyle)

      const png = canvasToPngBytes(r.canvas)
      const img = await outDoc!.embedPng(png as any)
      const outPage = outDoc!.addPage([r.vp1.width, r.vp1.height])
      outPage.drawImage(img, { x: 0, y: 0, width: r.vp1.width, height: r.vp1.height })
    }

    try { await pdf.destroy(); } catch { /* ignore */ }
    pdf = null

    if (!outDoc || count === 0) {
      return { ok: true, path: filePath, count: 0, skipped: 'no-pii' }
    }

    // 清掉元数据：产物里不留作者 / 主题 / 关键词 / XMP 线索
    // （outDoc 由 ensureOut 闭包赋值，TS 收窄失效，这里用显式别名）
    const finalDoc = outDoc as unknown as PDFDocument
    try {
      finalDoc.setTitle(''); finalDoc.setAuthor(''); finalDoc.setSubject('')
      finalDoc.setKeywords(['']); finalDoc.setCreator(''); finalDoc.setProducer('')
    } catch { /* ignore */ }

    const outBytes = await finalDoc.save()
    const out = outPath || redactedPathOf(filePath)
    await writeBytes(out, outBytes)
    const result: any = {
      ok: true, path: filePath, redactedPath: out, count, counts,
      irreversible: true, ocr: usedOcr,
    }
    // 交付前复核：只对涂黑页重新 OCR，检查黑框是否真的盖住文字
    if (opts.verifyOutput !== false && hitPages.size) {
      try {
        const findings = await verifyRedactedPages(outBytes, hitPages, detectOptionsRef, Math.min(dpi, 150))
        if (findings.length) {
          const report = { code: 'residual-pii', count: findings.length, items: findings.slice(0, 20) }
          if (opts.strictResidual) {
            try { await removeFile(out); } catch { /* 锁定时仅阻断 */ }
            return {
              ok: false, path: filePath, skipped: 'residual-pii',
              reason: 'PDF 产物复核仍检出敏感信息，已阻断交付',
              warning: report.code, residual: report,
            }
          }
          result.warning = report.code
          result.residual = report
        }
      } catch (err: any) {
        result.verification = 'unavailable'
        result.verificationReason = String((err && err.message) || err)
      }
    }
    return result
  } catch (err: any) {
    if (pdf) { try { await pdf.destroy(); } catch { /* ignore */ } }
    return {
      ok: false,
      path: filePath,
      skipped: err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') ? 'locked' : 'error',
      reason: String((err && err.message) || err),
    }
  }
}

/**
 * 手动遮盖（工作室「查找屏蔽 / 鼠标框选」）：对给定页（1 基）的归一化矩形涂黑。
 * rectsPerPage：页号 → 矩形数组（0-1 归一化，左上原点 y 向下，与阅读器文本层同坐标系）。
 * 只处理给了矩形的页：渲染 → 按矩形涂黑 → 以图片嵌入；其余页复制原页。
 * 不跑检测、不写 vault、不做 OCR 复核（人工指定区域无需复核）。
 */
export async function redactPdfRects(
  filePath: string,
  rectsPerPage: Record<number, Array<{ x: number; y: number; width: number; height: number }>>,
  outPath: string | undefined,
  opts: any = {},
): Promise<any> {
  let pdf: any = null
  try {
    const wanted = Object.keys(rectsPerPage || {})
      .map((k) => Math.round(Number(k)))
      .filter((pn) => Number.isFinite(pn) && pn >= 1 && rectsPerPage[pn]?.length)
    if (!wanted.length) {
      return { ok: false, path: filePath, skipped: 'no-rects', reason: '没有可遮盖的区域' }
    }
    const bytes = await readBytes(filePath)
    const dpi = Math.max(96, Math.min(400, Number(opts.dpi) || 200))
    const redactStyle = {
      blockColor: opts.blockColor === 'white' ? 'white' : 'black',
      showLabel: !!opts.showLabel,
    }
    // 同上：传副本给 pdfjs，原始 bytes 留给 PDFDocument.load 复制未涂黑页（保住文本层）
    pdf = await pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false }).promise
    const total = pdf.numPages
    const bad = wanted.find((pn) => pn > total)
    if (bad) {
      try { await pdf.destroy(); } catch { /* ignore */ }
      pdf = null
      return { ok: false, path: filePath, skipped: 'bad-page', reason: `页码 ${bad} 超出文档范围（共 ${total} 页）` }
    }

    let outDoc: PDFDocument | null = null
    let srcLib: PDFDocument | null = null
    let copyUnavailable = false
    const pendingCopies: number[] = [] // 首个涂黑页之前的干净页，延后补进输出（保持页序）
    const pageSet = new Set(wanted)
    let count = 0
    for (const pn of wanted) count += rectsPerPage[pn].length

    const embedRendered = async (pn: number, rects?: any[]) => {
      const page = await pdf!.getPage(pn)
      const r = await renderPage(page, dpi)
      if (rects?.length) {
        // 归一化（0-1）→ 当前视口像素（左上原点 y 向下，与文本层一致）
        const boxes = rects.map((b) => ({
          x1: b.x * r.vp.width, y1: b.y * r.vp.height,
          x2: (b.x + b.width) * r.vp.width, y2: (b.y + b.height) * r.vp.height,
        }))
        drawRedactBoxes(r.ctx, boxes, 0, redactStyle)
      }
      const png = canvasToPngBytes(r.canvas)
      const img = await outDoc!.embedPng(png as any)
      const outPage = outDoc!.addPage([r.vp1.width, r.vp1.height])
      outPage.drawImage(img, { x: 0, y: 0, width: r.vp1.width, height: r.vp1.height })
    }

    const ensureOut = async () => {
      if (outDoc) return
      outDoc = await PDFDocument.create()
      try {
        srcLib = await PDFDocument.load(bytes as any, { ignoreEncryption: true, updateMetadata: false })
      } catch {
        srcLib = null
        copyUnavailable = true
      }
      while (pendingCopies.length) {
        const idx = pendingCopies.shift()!
        if (copyUnavailable) await embedRendered(idx + 1)
        else {
          const [copied] = await outDoc.copyPages(srcLib!, [idx])
          outDoc.addPage(copied)
        }
      }
    }

    const copyPage = async (idx: number) => {
      if (!outDoc) { pendingCopies.push(idx); return }
      if (copyUnavailable) { await embedRendered(idx + 1); return }
      const [copied] = await outDoc.copyPages(srcLib!, [idx])
      outDoc.addPage(copied)
    }

    for (let pn = 1; pn <= total; pn++) {
      if (!pageSet.has(pn)) { await copyPage(pn - 1); continue }
      await ensureOut()
      await embedRendered(pn, rectsPerPage[pn])
    }

    try { await pdf.destroy(); } catch { /* ignore */ }
    pdf = null

    const finalDoc = outDoc as unknown as PDFDocument
    try {
      finalDoc.setTitle(''); finalDoc.setAuthor(''); finalDoc.setSubject('')
      finalDoc.setKeywords(['']); finalDoc.setCreator(''); finalDoc.setProducer('')
    } catch { /* ignore */ }

    const outBytes = await finalDoc.save()
    const out = outPath || redactedPathOf(filePath)
    await writeBytes(out, outBytes)
    return { ok: true, path: filePath, redactedPath: out, count, irreversible: true }
  } catch (err: any) {
    if (pdf) { try { await pdf.destroy(); } catch { /* ignore */ } }
    return {
      ok: false,
      path: filePath,
      skipped: err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') ? 'locked' : 'error',
      reason: String((err && err.message) || err),
    }
  }
}

export { REDACTED_SUFFIX, REDACTED_SUFFIX_RE }
