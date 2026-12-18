export { formatOf, SUPPORTED_IMPORT } from './formats'
export { parseDocx, parseDocxWithPreview, parsePdf, parseDocxReadingUnits } from './adapters'
export { inferOutline } from './outline'
/** pdfjs-dist 实例（worker 已配好），供阅读器实时渲染页面/缩略图 */
export { default as pdfjs } from './pdfjs'
