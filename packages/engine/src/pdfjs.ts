/**
 * pdfjs 浏览器加载（engine 版，与 mask-core 的加载器各自独立、互不依赖）
 */
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export default pdfjs
