/**
 * 图片转 PDF 的纯排版层（浏览器环境，依赖 pdf-lib）。
 *
 * 图片解码、旋转、裁切与 JPEG 重编码由展示层完成；本模块只负责：
 *  - 按纸张 / 方向 / 页边距计算每页尺寸（PDF 点，1px = 0.75pt）
 *  - 把已处理好的 JPEG / PNG 字节嵌入 PDF，并按 contain / cover / stretch 摆放
 */
import { PDFDocument } from 'pdf-lib'

export type ImgPdfPageSize = 'a4' | 'a3' | 'letter' | 'original'
export type ImgPdfOrientation = 'auto' | 'portrait' | 'landscape'
export type ImgPdfFit = 'contain' | 'cover' | 'stretch'

export interface ImgPdfPageInput {
  /** 已处理好的图片字节（JPEG 或 PNG） */
  bytes: Uint8Array
  kind: 'jpg' | 'png'
  /** 图片像素宽高（用于缩放排版） */
  width: number
  height: number
}

export interface ImgPdfOptions {
  pageSize: ImgPdfPageSize
  orientation: ImgPdfOrientation
  fit: ImgPdfFit
  /** 页边距，单位 PDF 点（pt） */
  marginPt: number
}

const PAGE_POINTS: Record<Exclude<ImgPdfPageSize, 'original'>, [number, number]> = {
  a4: [595.28, 841.89],
  a3: [841.89, 1190.55],
  letter: [612, 792],
}

/** 计算一页的 PDF 尺寸；auto 按图片方向在纵向纸张上自动翻转 */
export function imgPdfPageSize(
  options: Pick<ImgPdfOptions, 'pageSize' | 'orientation'>,
  imageWidth: number,
  imageHeight: number,
): [number, number] {
  let width: number
  let height: number
  if (options.pageSize === 'original') {
    width = Math.max(1, imageWidth * 0.75)
    height = Math.max(1, imageHeight * 0.75)
  } else {
    ;[width, height] = PAGE_POINTS[options.pageSize]
  }

  if (options.orientation === 'portrait' && width > height) {
    ;[width, height] = [height, width]
  } else if (options.orientation === 'landscape' && width < height) {
    ;[width, height] = [height, width]
  } else if (options.orientation === 'auto' && options.pageSize !== 'original' && imageWidth > imageHeight && width < height) {
    ;[width, height] = [height, width]
  }
  return [width, height]
}

/** 生成 PDF；页序即数组顺序 */
export async function buildImagePdf(pages: ImgPdfPageInput[], options: ImgPdfOptions): Promise<Uint8Array> {
  if (!pages.length) throw new Error('没有可导出的图片')
  const pdf = await PDFDocument.create()

  for (const page of pages) {
    const [pageWidth, pageHeight] = imgPdfPageSize(options, page.width, page.height)
    const margin = Math.max(0, Math.min(options.marginPt, Math.min(pageWidth, pageHeight) / 2 - 1))
    const areaWidth = Math.max(1, pageWidth - margin * 2)
    const areaHeight = Math.max(1, pageHeight - margin * 2)

    let drawWidth: number
    let drawHeight: number
    if (options.fit === 'stretch') {
      drawWidth = areaWidth
      drawHeight = areaHeight
    } else {
      const scale = options.fit === 'cover'
        ? Math.max(areaWidth / page.width, areaHeight / page.height)
        : Math.min(areaWidth / page.width, areaHeight / page.height)
      drawWidth = page.width * scale
      drawHeight = page.height * scale
    }

    const image = page.kind === 'png' ? await pdf.embedPng(page.bytes) : await pdf.embedJpg(page.bytes)
    const pdfPage = pdf.addPage([pageWidth, pageHeight])
    pdfPage.drawImage(image, {
      x: (pageWidth - drawWidth) / 2,
      y: (pageHeight - drawHeight) / 2,
      width: drawWidth,
      height: drawHeight,
    })
  }

  return pdf.save()
}
