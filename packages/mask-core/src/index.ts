/**
 * 灵屿 · 脱敏核心（浏览器环境）
 * 从旧灵屿岛 src/core 移植：检测/实体/屏蔽/还原/PDF·图片遮盖/Office XML 文本处理。
 * 环境依赖（文件字节、DPAPI 映射库、OCR、目录监听）通过 Tauri 命令注入，
 * 绑定见 tauri-io.ts，契约见 @lingyu/shared。
 */

// 纯逻辑（可直接用于展示层与工具页）
export * from './detector'
export * from './entities'
export * from './masker'
export * from './pdfflow'
export * from './xmltext'
export * from './consistency'
export * from './appearance'
export * from './layout'
export * from './themes'
export * from './imports'
export * from './residual'
export * from './selection'

// 环境（Tauri 宿主能力）
export * from './tauri-io'
export * from './paths'
export * from './store'

// 管道与格式处理
export * from './pipeline'
export * from './pdfproc'
export * from './imgpdf'
export * from './pdflayout'
export * from './pagepdf'
export * from './docxformat'
export * from './docconvert'
