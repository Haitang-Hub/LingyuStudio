/**
 * pdfjs 浏览器加载（唯一入口）
 * worker 走 Vite ?url 资源；DOM 环境下 pdfjs 自带画布工厂，无需 Node 时代的垫片。
 */
import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl

export default pdfjs
