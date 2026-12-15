/**
 * AI 功能共用脱敏管道（Excel 工具 / Agent 对话）。
 *
 * 安全边界（不可绕过）：
 *  1. 任何文本在交给模型前，必须经过 tokenize() 用 generic 样式替换为纯编码；
 *  2. assertClean() 在每次调用前二次断言载荷不含任何原文片段；
 *  3. 映射库复用 maskStore.vault —— 全应用唯一、DPAPI 加密落盘；
 *  4. 模型返回的文本必须经 detokenize() 才能在界面展示 / 写文件。
 *
 * 本模块不负责模型 I/O，只负责「原文 → token → 断言 → token → 原文」。
 */
import { maskText, restoreText, CODE_RE } from '@lingyu/mask-core'
import { maskStore, ensureStore } from '../mask-actions'

export interface Tokenized {
  /** 纯编码文本，可安全出网 */
  masked: string
  /** 原文片段（只留本地，用于断言与还原） */
  secrets: string[]
  /** 检测条目类型统计 */
  counts: Record<string, number>
}

/** 全局唯一映射库（惰性初始化，由 ensureStore 保证只加载一次） */
export async function vault() {
  await ensureStore()
  return maskStore.vault
}

/**
 * 原文 → 纯 token 文本。
 * 用 generic 样式：〔手机号·ab12cd〕，不带 138****5678 之类残片，
 * 避免模型从残片推断出原文，也避免地址尾字泄露。
 */
export async function tokenize(text: string): Promise<Tokenized> {
  const v = await vault()
  const { masked, items, counts } = maskText(text || '', v, {
    maskStyle: 'generic',
    // 不传 toggles：使用检测器默认全开策略，宁可多屏蔽，不可漏屏蔽
  })
  // 去重、过滤空值，保留长度>=2 的片段；单字符（如姓名单字）无断言价值
  const seen = new Set<string>()
  const secrets: string[] = []
  for (const it of items as Array<{ value: string }>) {
    const value = String(it?.value || '').trim()
    if (value.length < 2 || seen.has(value)) continue
    seen.add(value)
    secrets.push(value)
  }
  return { masked, secrets, counts }
}

/**
 * 出网前断言：序列化载荷不得含任何原文敏感片段。
 * 命中即抛错，调用方必须终止请求——这是最后一道闸，不是提示。
 */
export function assertClean(payload: unknown, secrets: string[]): void {
  const blob = JSON.stringify(payload ?? '')
  const leaked = secrets.filter((s) => s && blob.includes(s))
  if (leaked.length) {
    // 断言消息只给类型提示，不回显原文本身
    throw new Error(`脱敏边界被突破：载荷含 ${leaked.length} 处原文片段，已阻断出网`)
  }
}

/**
 * token 文本 → 原文文本。模型回复、工具产物在展示或写文件前必须经过这里。
 * 未映射的编码原样保留（模型可能编造编码，不会破坏已有内容）。
 */
export async function detokenize(text: string): Promise<string> {
  const v = await vault()
  return restoreText(text || '', v).text
}

/** 统计文本中可还原编码数量，用于界面提示 */
export async function codeCount(text: string): Promise<number> {
  const v = await vault()
  const re = new RegExp(CODE_RE.source, 'g')
  let m: RegExpExecArray | null
  let n = 0
  while ((m = re.exec(text || '')) !== null) {
    if (v.lookup(m[2])) n++
  }
  return n
}

/**
 * 把「脱敏文本 + 补充说明」组装成模型载荷，并在返回前断言。
 * 所有对模型的调用都应走这里，避免各页面各写一套漏掉断言。
 */
export async function buildSafeMessages(
  system: string,
  userText: string,
  extra?: unknown[],
): Promise<{ messages: unknown[]; secrets: string[] }> {
  const { masked, secrets } = await tokenize(userText)
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content: masked },
    ...(extra || []),
  ]
  assertClean(messages, secrets)
  return { messages, secrets }
}
