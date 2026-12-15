/**
 * 多格式文档 → 纯文本（供脱敏管道使用）。
 * docx/pdf 用 @lingyu/engine 解析；txt/md/csv 走 Rust 编码探测读文本；
 * 图片走本机 RapidOCR；xlsx 用 fflate 读 sharedStrings + sheet XML。
 */
import { parseDocx, parsePdf, formatOf } from '@lingyu/engine'
import { readBytes, readText, ocrRecognize, ocrAvailable } from '@lingyu/mask-core'
import { unzipSync, strFromU8 } from 'fflate'
import { isOoxml, legacyXlsToXlsx } from './xlsx'

export interface Ingested {
  name: string
  text: string
  format: string
  note?: string
}

const TEXT_EXT = new Set(['txt', 'md', 'csv', 'json', 'xml', 'log'])
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'bmp', 'webp'])

/** 从文件路径读取并转文本；全程本地解析，不触网 */
export async function ingestFile(path: string): Promise<Ingested> {
  const name = path.split(/[\\/]/).pop() || path
  const ext = formatOf(name).toLowerCase()
  try {
    if (TEXT_EXT.has(ext)) {
      // 文本走 Rust 编码探测（GBK/UTF-16 等），比前端解码准
      const r = await readText(path)
      return { name, format: ext, text: r.text }
    }
    return await ingestFromBytes(name, ext, await readBytes(path))
  } catch (e) {
    throw new Error(`${name}：${e instanceof Error ? e.message : String(e)}`)
  }
}

/**
 * 从内存字节解析（拖放入口用：HTML5 File 只有内容没有磁盘路径）。
 * 文本文件按 UTF-8 解码，破坏字节较多时回退 GBK。
 */
export async function ingestBytes(name: string, bytes: Uint8Array): Promise<Ingested> {
  const ext = formatOf(name).toLowerCase()
  try {
    if (TEXT_EXT.has(ext)) return { name, format: ext, text: decodeTextBytes(bytes) }
    return await ingestFromBytes(name, ext, bytes)
  } catch (e) {
    throw new Error(`${name}：${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 文本字节解码：优先 UTF-8，替换符占比高说明是 GBK 等本地编码 */
function decodeTextBytes(bytes: Uint8Array): string {
  const utf8 = new TextDecoder('utf-8').decode(bytes)
  const bad = (utf8.match(/\uFFFD/g) || []).length
  if (bad && bad > Math.max(2, utf8.length / 200)) {
    try { return new TextDecoder('gbk').decode(bytes) } catch { /* 无 GBK 表时用 UTF-8 结果 */ }
  }
  return utf8
}

async function ingestFromBytes(name: string, ext: string, bytes: Uint8Array): Promise<Ingested> {
  if (ext === 'docx') {
    const parsed = parseDocx(bytes, (i) => `a-${i}`)
    return { name, format: ext, text: parsed.blocks.map((b) => b.text).filter(Boolean).join('\n') }
  }
  if (ext === 'pdf') {
    const parsed = await parsePdf(bytes, (i) => `a-${i}`)
    return { name, format: ext, text: parsed.blocks.map((b) => b.text).filter(Boolean).join('\n') }
  }
  if (IMAGE_EXT.has(ext)) {
    if (!(await ocrAvailable())) throw new Error('本机 OCR 引擎不可用')
    let b64 = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      b64 += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    const r = await ocrRecognize(btoa(b64))
    return {
      name, format: ext,
      text: (r.lines || []).map((l) => l.text).join('\n'),
      note: `OCR 识别 ${r.lines?.length || 0} 行`,
    }
  }
  if (ext === 'xlsx' || ext === 'xlsm' || ext === 'xls') {
    // 旧版 .xls 是 OLE2 二进制，先转成 OOXML 再按 XML 读
    return { name, format: ext, text: xlsxToText(isOoxml(bytes) ? bytes : legacyXlsToXlsx(bytes)) }
  }
  throw new Error(`暂不支持的格式：.${ext}`)
}

/** xlsx → 文本：sharedStrings + 各 sheet 的行文本 */
function xlsxToText(bytes: Uint8Array): string {
  const files = unzipSync(bytes)
  let shared: string[] = []
  if (files['xl/sharedStrings.xml']) {
    const xml = strFromU8(files['xl/sharedStrings.xml'])
    shared = [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) =>
      [...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => decodeXml(t[1])).join(''))
  }
  const out: string[] = []
  for (const key of Object.keys(files).filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k)).sort()) {
    const xml = strFromU8(files[key])
    for (const row of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const cell of row[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cell[1]
        const body = cell[2]
        if (/t="s"/.test(attrs)) {
          const v = body.match(/<v>(\d+)<\/v>/)
          if (v) cells.push(shared[Number(v[1])] || '')
        } else {
          const t = body.match(/<t[^>]*>([\s\S]*?)<\/t>/)
          cells.push(t ? decodeXml(t[1]) : (body.match(/<v>([^<]*)<\/v>/)?.[1] || ''))
        }
      }
      const line = cells.join('\t').trim()
      if (line) out.push(line)
    }
  }
  return out.slice(0, 2000).join('\n')
}

function decodeXml(s: string): string {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, '&')
}

/** 模板文件单独读取（xlsx 原样字节，供 OOXML 写入） */
export async function readTemplate(path: string): Promise<Uint8Array> {
  return readBytes(path)
}
