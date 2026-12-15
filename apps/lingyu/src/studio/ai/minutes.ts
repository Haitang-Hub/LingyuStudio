/**
 * 调解笔录 DOCX 组装（纯本地）。
 *
 * 安全边界：入参必须是**已还原**的正文，本模块只负责排版与打包；
 * 脱敏 → 断言 → 还原由 tools.ts / pipeline.ts 完成，模型永远看不到原文。
 * 用 fflate 直接拼最小 OOXML 包，不依赖 Word COM 或第三方文档库。
 */
import { zipSync, strToU8 } from 'fflate'

function escXml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

/** 每行一段；前两段（调解组织名、文书名）按标题居中黑体 22pt，其余仿宋 16pt、首行缩进 2 字、行距 25pt */
export function buildMinutesDocx(paragraphs: string[]): Uint8Array {
  const body = paragraphs.map((text, i) => {
    const title = i < 2
    const rPr = `<w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="${title ? '黑体' : '仿宋'}"/><w:sz w:val="${title ? '44' : '32'}"/><w:szCs w:val="${title ? '44' : '32'}"/>${title ? '<w:b/>' : ''}</w:rPr>`
    const pPr = `<w:pPr><w:jc w:val="${title ? 'center' : 'both'}"/><w:spacing w:line="500" w:lineRule="exact"/>${title ? '' : '<w:ind w:firstLineChars="200"/>'}${rPr}</w:pPr>`
    return `<w:p>${pPr}<w:r>${rPr}<w:t xml:space="preserve">${escXml(text)}</w:t></w:r></w:p>`
  }).join('')

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}` +
    `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>` +
    `</w:body></w:document>`

  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `</Types>`

  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`

  return zipSync({
    '[Content_Types].xml': strToU8(contentTypes),
    '_rels/.rels': strToU8(rels),
    'word/document.xml': strToU8(documentXml),
  })
}
