/**
 * 灵屿岛文案契约
 * 说明页里的功能 / 规则条目，以及胶囊实际显示的提示文案，都来自同一份配置。
 * 配置随 settings.json 落盘，三个窗口共享；缺字段或损坏时回退到内置默认值。
 */

export interface IslandCopyFeature {
  title: string
  body: string
  tags: string[]
}

export interface IslandCopyRule {
  title: string
  body: string
}

export interface IslandCopy {
  /** 说明页顶部简介 */
  intro: string
  features: IslandCopyFeature[]
  rules: IslandCopyRule[]
  /** 胶囊空闲时轮换的文案，每行一条 */
  pillIdleLines: string[]
  /** 鼠标悬停在胶囊上显示的提示 */
  pillHoverTip: string
  /** 空闲文案池末尾保留的功能提示 */
  pillDropTip: string
  /** 页面底部说明 */
  footnote: string
}

export const DEFAULT_ISLAND_COPY: IslandCopy = {
  intro: '灵屿岛是悬在屏幕顶端的本地小助手：拖入文件即脱敏，复制编码即还原，所有处理都留在本机。',
  features: [
    {
      title: '胶囊常驻',
      body: '顶部胶囊接收拖入的文件或文件夹，直接执行屏蔽或还原；处理中显示阶段与进度，完成后反馈结果。按住可沿屏幕顶部拖动换位，右键或超时收起为顶部线段，鼠标悬停唤回。',
      tags: ['拖入即处理', '剪贴板识别', '自动收起', '表情反馈'],
    },
    {
      title: '面板五页签',
      body: '点击胶囊展开面板：概览选择文件与查看最近记录，快速查找按文件名定位，文本恢复粘贴编码还原，外观切换主题、背景与面板尺寸，设置管理检测项与处理策略。',
      tags: ['概览', '快速查找', '文本恢复', '外观与设置'],
    },
    {
      title: '与工作室联动',
      body: '胶囊、面板和工作室共用同一份设置、检测规则与映射库。在任一处调整屏蔽方式或检测项，其他窗口立即同步；产物都写入配置的文件根目录，原文件永不改动。',
      tags: ['设置同步', '映射库共享', '跨窗口一致'],
    },
    {
      title: '全程本机处理',
      body: '文件解析、脱敏判定、编码映射与 PDF / 图片遮盖均在本机完成，不上传文档内容。映射库使用 Windows DPAPI 按用户加密落盘。',
      tags: ['无云端', 'DPAPI 加密', '离线 OCR'],
    },
  ],
  rules: [
    {
      title: '文本屏蔽可还原',
      body: '默认生成「张*〔姓名·ab12cd〕」这样的编码，保留残片且可用映射库还原；「通用编码」不保留残片，版式影响更小。复制带编码的片段到任意位置，只要编码未改动都能还原。',
    },
    {
      title: 'plain 与图片遮盖不可逆',
      body: '「仅已屏蔽」产物不含编码，无法从产物自动还原。PDF / 图片经 OCR 定位后以黑框或白框覆盖并栅格化，属于不可逆遮盖，不写映射库。请保留原文件。',
    },
    {
      title: '映射库是唯一钥匙',
      body: '编码 ↔ 原文保存在应用数据目录的 vault.bin，由 Windows DPAPI 加密。损坏、移动或删除后屏蔽文件将无法还原；请勿手动修改该文件，也不要在屏蔽后修改编码。',
    },
    {
      title: '文件安全边界',
      body: '结果写入文件根目录的「xxx_屏蔽.ext / xxx_还原.ext」，原位置文件永不改动。单文件 ≥20MB 或单批 ≥200 个受支持文件时跳过；系统锁文件不处理。可选将根目录外的原文件移入回收站。',
    },
    {
      title: '检测范围与例外',
      body: '手机号、身份证号、银行卡号、邮箱、姓名、地址等 15 类信息可单独开关，社交账号默认关闭。性别、年龄、生日、民族依法不屏蔽；交付前会用同源检测器复检残留。',
    },
  ],
  pillIdleLines: [
    '戳一下，灵感 +1',
    '小本本记着呢：今天已被戳 3 次',
    '再戳我就更可爱给你看',
    '今日可爱指标已超标',
    '章鱼三个心脏，省着点用',
    '蜂蜜不会过期，困意会',
    '我不内耗，我只耗电',
    '摸鱼是战略性喘气',
    '元气满满地……先歇十分钟',
    '摸摸头，今天也辛苦了',
    '记得喝水，顺便看看远处',
    '别急，一件一件来',
  ],
  pillHoverTip: '拖动换位 · 左键展开面板 · 右键隐藏',
  pillDropTip: '把文件丢给我，我来屏蔽',
  footnote: '文案保存在本机设置中；编辑后点击保存即生效，恢复默认可还原内置说明。',
}

/** 字符串字段裁剪：空值回退，避免把异常类型写进 settings.json */
function text(value: unknown, fallback: string, max: number): string {
  if (typeof value !== 'string') return fallback
  const s = value.trim()
  return s ? s.slice(0, max) : fallback
}

/** 字符串数组裁剪：控制条数与单条长度，防止胶囊文案被撑爆 */
function lines(value: unknown, fallback: string[], maxCount: number, maxLen: number): string[] {
  if (!Array.isArray(value)) return [...fallback]
  const out = value
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim().slice(0, maxLen))
    .filter(Boolean)
    .slice(0, maxCount)
  return out.length ? out : [...fallback]
}

/** 规范化外部写入的灵屿岛文案；返回结构完整、长度安全的新对象 */
export function normalizeIslandCopy(raw: unknown): IslandCopy {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<IslandCopy>
  const features = Array.isArray(r.features) && r.features.length
    ? r.features.slice(0, 12).map((f, i) => ({
      title: text(f?.title, DEFAULT_ISLAND_COPY.features[i]?.title || '功能', 40),
      body: text(f?.body, '', 500),
      tags: lines(f?.tags, [], 8, 20),
    }))
    : DEFAULT_ISLAND_COPY.features.map((f) => ({ ...f, tags: [...f.tags] }))
  const rules = Array.isArray(r.rules) && r.rules.length
    ? r.rules.slice(0, 12).map((item, i) => ({
      title: text(item?.title, DEFAULT_ISLAND_COPY.rules[i]?.title || '规则', 40),
      body: text(item?.body, '', 500),
    }))
    : DEFAULT_ISLAND_COPY.rules.map((item) => ({ ...item }))

  return {
    intro: text(r.intro, DEFAULT_ISLAND_COPY.intro, 240),
    features,
    rules,
    pillIdleLines: lines(r.pillIdleLines, DEFAULT_ISLAND_COPY.pillIdleLines, 60, 16),
    pillHoverTip: text(r.pillHoverTip, DEFAULT_ISLAND_COPY.pillHoverTip, 60),
    pillDropTip: text(r.pillDropTip, DEFAULT_ISLAND_COPY.pillDropTip, 60),
    footnote: text(r.footnote, DEFAULT_ISLAND_COPY.footnote, 240),
  }
}
