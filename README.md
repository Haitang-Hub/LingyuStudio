# 灵屿工作室

纯本地的文档工作台与敏感信息屏蔽工具。文档解析、脱敏判定、编码映射、PDF / 图片遮盖全部在本机完成，不上传任何内容；用于在不改变原文件的前提下，把案卷、合同、报表里的个人信息处理成可交付副本。

- **平台**：Windows 10 / 11（WebView2）
- **技术栈**：Tauri 2（Rust + Vue 3.5 + TypeScript + Vite），pnpm workspace
- **当前版本**：v0.1.0 · [版本记录](CHANGELOG.md)

---

## 三种形态

同一个应用提供三个入口，数据互通、设置共享。

| 入口 | 定位 | 典型用法 |
| --- | --- | --- |
| **工作室主窗** | 文档处理台 | 阅读与编辑 Word / PDF / 文本、编排页面、OCR 识字、查看关于与更新 |
| **灵屿岛胶囊** | 屏幕顶部的常驻小助手 | 拖入文件即脱敏、复制编码即还原、随时展开面板 |
| **灵屿岛面板** | 胶囊展开后的控制台 | 选文件、快速查找、文本恢复、调外观与检测策略 |

三者共用同一份 `settings.json`、检测规则与映射库：任一处调整屏蔽方式或检测项，其余窗口立即同步。产物统一写入配置的文件根目录，原位置文件永不改动。

---

## 功能一览

### 工作室主窗（五个视图）

左侧栏切换，底部两个固定入口：

1. **浏览** — Word / PDF / 文本阅读器。缩略图与目录跳转、全文搜索与完全匹配替换、缩放翻页、修改前后双栏对比；敏感信息粉色高亮，可查找屏蔽、全部还原、PDF 框选涂黑，支持撤销 / 重做与下载 / 转 PDF。Word 走可编辑文本视图，PDF 走版式视图。
2. **PDF 工具** — 图片与 PDF 页面混排，拖拽排序、旋转、删除、多选批量操作、按来源成册折叠；统一设置纸张 / 方向 / 每页页数 / 缩放 / 页边距，导出时 PDF 页以 Form XObject 复用，保持矢量清晰。
3. **OCR 扫描** — 导入图片 / PDF 页 / 剪贴板位图，或全屏框选截图；本机 RapidOCR 识别文字行与四点框，支持排除区域、按行 / 段落 / 全文审阅编辑、批量串行识别与导出 TXT。
4. **灵屿岛**（固定入口）— 整体开关胶囊与面板；文本域编辑胶囊空闲文案（一行一条、每条 16 字、最多 60 条）；内置十项使用说明，涵盖拖入文件、面板页签、剪贴板还原、检测范围与安全边界。保存后即时同步，支持一键恢复默认。
5. **关于**（固定入口）— 版本徽章与更新状态、项目功能说明、安全要点、从 GitHub Releases 拉取的最近 5 条版本记录（网络受限时自动走镜像，离线显示内置记录）；可检查更新、打开发布页、给仓库点 Star。发现新版本时入口显示红色「新」角标。

主窗关闭按钮是「隐藏」而非销毁，程序继续在托盘常驻；双击程序图标或点击托盘「显示/隐藏工作室」即可唤起。

### 灵屿岛胶囊

- 接收原生拖放的文件 / 文件夹，直接屏蔽或还原；处理中显示阶段与进度，完成后轮播结果。
- 800ms 轮询剪贴板，发现 `〔类型·编码〕` 即提示可还原，结果写回剪贴板。
- 按住可沿屏幕顶部拖动换位；右键或超时收起为顶边线段，鼠标悬停唤回。
- 表情反馈、时段问候、空闲文案轮换、成功动效。
- **开机自启只唤起灵屿岛**：胶囊常驻、工作室保持隐藏；双击程序或点托盘图标再打开工作室。
- 总开关关闭后，胶囊与面板隐藏，托盘中相关项同步禁用；胶囊不再响应悬停唤回与面板展开。

### 灵屿岛面板（五个页签）

| 页签 | 主要能力 |
| --- | --- |
| 概览 | 选择 / 拖入文件，配置根目录，查看最近屏蔽记录 |
| 快速查找 | 根目录递归索引、文件名搜索、类别筛选、重建索引；回车打开、Shift+回车定位 |
| 文本恢复 | 粘贴含编码的文本实时还原，可复制结果；检测不到编码时明确提示 |
| 外观 | 8 套主题、强调色、透明度 / 圆角 / 字号 / 磨砂、图片或视频背景、面板宽高预设、界面动效 |
| 设置 | 导入方式、同名策略、屏蔽方式、15 类检测项开关、自动收起时长、映射库位置、开机自启 |

### 托盘菜单

显示/隐藏工作室、启用灵屿岛、显示/隐藏胶囊、位置复位、文件根目录快速查找、开机自启、退出。左键点击托盘图标直接打开工作室。

---

## 脱敏与还原

- **检测项（15 类，可单独开关）**：手机号、身份证号、银行卡号、邮箱、中文姓名、家庭住址、护照号、车牌号、案号、执业证号、机构名称、固定电话、籍贯、统一社会信用代码、社交账号（默认关闭）。性别、年龄、生日、民族依法不屏蔽。
- **格式**：45+ 文本扩展名（UTF-8 / UTF-16LE / GBK）；docx / xlsx / pptx 只替换 OOXML 文本节点并清洗元数据；老式 .doc / .dot 经 LibreOffice → Word / WPS COM 转为临时 docx 后处理。
- **屏蔽方式**：
  - `labeled`（默认）：`张*〔姓名·ab12cd〕`，保留残片，可凭映射库还原；
  - `generic`：`〔姓名·ab12cd〕`，版式影响小，可还原；
  - `plain`：`〔已屏蔽〕`，不含编码，无法从产物还原。
- **映射库**：`〔类型·6~12 位十六进制编码〕` ↔ 原文，DPAPI 按用户加密保存在应用数据目录的 `vault.bin`。编码未改动即可还原，即使从文件中复制到别处。映射库是还原的**唯一钥匙**，损坏、移动或删除后屏蔽文件无法还原；请勿手动修改。
- **PDF / 图片**：OCR 定位敏感区域 → 黑框覆盖 → 栅格化或重编码，**不可逆**，不写映射库。工作室中另提供手动框选涂黑。
- **交付前复核**：产物用同源检测器复检，命中敏感信息时给出可定位报告；严格模式阻断交付。删除产物的动作依赖调用方注入 `removeArtifact`，未注入时仅阻断、不删除。
- **文件安全**：单文件 ≥20MB 或单批 ≥200 个受支持文件时跳过；系统锁文件不处理；结果写入根目录的 `xxx_屏蔽.ext` / `xxx_还原.ext`，原位置文件永不改动；可选将根目录外的原文件移入回收站。

---

## 技术架构

```
原生拖放 / 选择 ─┐
剪贴板监听 ─────┼→ 意图判定 → 格式处理 → 残留复核 → 写根目录产物
工作室编辑 ─────┘                └→ 映射库 / 历史记录落盘
```

- **Rust 只做必须原生的事**：文件字节读写与编码探测、DPAPI 加解密、RapidOCR-json 常驻子进程、目录索引与递归监听、剪贴板轮询、Word COM / LibreOffice 转换、区域截图、托盘与三个窗口的装配。
- **TypeScript 负责业务判定**：检测与实体规则、编码映射、OOXML 文本处理、PDF / 图片遮盖绘制、DocIR 解析、全部界面交互。
- **跨窗口同步**：三个 WebView 各自持有 Store，统一经 Rust 读写同一份 JSON / 映射库；变更通过 Tauri 全局事件广播（`settings:changed`、`history:changed`、`vault:changed`、`clip:found` 等）。
- **持久化文件**（应用数据目录）：`settings.json`、`history.json`、`workspace.json`、`vault.bin`、`work/`（工作副本）、`appearance/`（面板背景）。损坏的 JSON / 映射库会先备份为 `.corrupt` 再按空数据处理。

### 目录结构

```text
LingyuStudio/
├─ apps/lingyu/
│  ├─ src-tauri/
│  │  ├─ src/commands/    files·vault·storage·ocr·convert·index·clipboard·screen·window·bg·system
│  │  ├─ src/main.rs      三窗口 / 托盘 / 事件装配
│  │  ├─ capabilities/    最小权限（含 updater:default）
│  │  └─ resources/       RapidOCR-json 离线引擎 + Word COM PowerShell 脚本
│  └─ src/
│     ├─ studio/           App.vue · ReaderPane · PdfToolView · OcrScanView · IslandGuideView · mask-actions · stores/studio
│     └─ island/           PillApp · PanelApp · pill.js · panel.js · api 桥 · importer · search · bus
├─ packages/
│  ├─ shared/              DocIR、StudioSession、灵屿岛文案契约、Tauri 命令与事件契约
│  ├─ mask-core/           检测 / 实体 / 屏蔽 / 还原 / PDF·图片遮盖 / 存储 / 布局
│  └─ engine/              pdfjs 文本层与 docx 解析、大纲推断
├─ .github/workflows/release.yml   标签触发的 Windows 发布与更新清单生成
├─ CHANGELOG.md            版本记录（应用「关于」页与 GitHub Releases 的内容来源）
├─ 启动灵屿.bat
└─ package.json            pnpm workspace 脚本入口
```

---

## 运行与开发

前置：Windows 10/11、Node.js 20+、pnpm 12.23.0、Rust（MSVC 工具链）。

```bash
pnpm install
pnpm dev          # Vite + Rust 编译，启动工作室 / 胶囊 / 面板 / 托盘
pnpm build        # release 构建
pnpm typecheck    # vue-tsc + tsc 全包类型检查
pnpm dev:web      # 仅前端 dev server，无 Rust 后端能力
```

`启动灵屿.bat` 直接运行已构建的 `apps/lingyu/src-tauri/target/release/lingyu.exe`；首次运行会先调用 `tauri build --no-bundle` 构建一次再启动。

可选外部依赖：
- **OCR**：`resources/engine/RapidOCR-json.exe`（已随包携带）；
- **docx → pdf**：Word COM（PowerShell 脚本），需安装 Word；
- **.doc / .dot → docx**：优先 LibreOffice，降级到 Word / WPS COM。

---

## 版本记录与更新

- 完整变更见 [CHANGELOG.md](CHANGELOG.md)，每次发布把对应版本的说明写入 GitHub Releases，应用「关于」页会显示最近 5 条。
- 推送 `v*` 标签触发 `.github/workflows/release.yml`：只构建 NSIS 安装包（中文产品名与 WiX 的 1252 代码页不兼容），生成签名与 `latest.json` 并上传 Release。
- 应用内「关于 → 检查更新」从 `releases/latest/download/latest.json` 拉取，校验签名后下载安装。
- 签名私钥通过仓库 Secrets `TAURI_SIGNING_PRIVATE_KEY` 提供；私钥丢失后已发布版本将无法收到有效更新。

---

## 已知边界

- PDF 与图片一律不可逆遮盖；`plain` 屏蔽方式不含编码，无法从产物自动还原。
- 映射库文件请勿手动修改、移动或重命名；编码被改动后无法还原。
- 全屏应用 / 截图时自动隐藏胶囊（`fullscreenAutoHide`）目前仅是设置项预留，尚未实现 Win32 前台窗检测。
- 窗口 z 序被压沉底时暂无 moveTop 兜底；面板开合动画是 CSS 内容级效果，Tauri 无窗口透明度 API。
- 脱敏图片管道不支持 tif / tiff（依赖浏览器解码器）；PDF 工具中的 tif / tiff 取决于 WebView2 解码能力。
- 工作室文档内容只驻内存，`workspace.json` 仅保存会话指针与工作副本路径；打开期间每 3 秒比对源文件指纹，外部修改会提示重新加载。
