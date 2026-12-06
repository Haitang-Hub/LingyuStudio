// Vite 资源后缀导入（?url）的模块声明（不依赖 vite/client）
declare module '*?url' {
  const src: string
  export default src
}
