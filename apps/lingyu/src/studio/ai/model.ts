/**
 * OpenAI-compatible 模型客户端。
 * 配置存 settings.ai（走 maskStore.saveSettings，与岛内共享）；
 * 实际 HTTP 由 Rust ai_chat 命令经系统 curl 发起，绕开 WebView CSP。
 */
import { aiChat, aiModels } from '@lingyu/mask-core'
import { DEFAULT_AI_MODEL, type AiModelConfig, type AiChatResult } from '@lingyu/shared'
import { maskStore, ensureStore, saveMaskSettings } from '../mask-actions'
import { assertClean } from './pipeline'

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  tool_calls?: unknown[]
  tool_call_id?: string
  name?: string
}

export interface ToolDef {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatOptions {
  messages: ChatMessage[]
  tools?: ToolDef[]
  toolChoice?: 'auto' | 'none'
  temperature?: number
  maxTokens?: number
  /** 调用方已断言过的原文片段列表；缺省时本模块按 messages 自行收集不可行，故要求传入 */
  secrets: string[]
}

/** 对话超时固定由代码控制，不再暴露给用户设置 */
const CHAT_TIMEOUT_SEC = 60
/** 连通性测试的超时（秒），比正式对话短，避免长时间等待 */
const TEST_TIMEOUT_SEC = 30

/** 清洗模型名数组：去空白、去空项、去重 */
function normalizeNames(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return [...new Set(v.filter((x): x is string => typeof x === 'string').map(x => x.trim()).filter(Boolean))]
}

/** 读取模型配置；未配置时返回默认值（baseUrl 为空 = 未启用） */
export async function getModelConfig(): Promise<AiModelConfig> {
  await ensureStore()
  const raw = (maskStore.settings as any)?.ai
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AI_MODEL }
  return {
    baseUrl: String(raw.baseUrl || ''),
    apiKey: String(raw.apiKey || ''),
    model: typeof raw.model === 'string' ? raw.model.trim() : DEFAULT_AI_MODEL.model,
    temperature: Number.isFinite(Number(raw.temperature)) ? Number(raw.temperature) : 0.2,
    customModels: normalizeNames(raw.customModels),
    hiddenModels: normalizeNames(raw.hiddenModels),
  }
}

/** 保存模型配置（apiKey 只写本地 settings.json，不进日志、不出网） */
export async function setModelConfig(patch: Partial<AiModelConfig>): Promise<AiModelConfig> {
  const cur = await getModelConfig()
  const next = { ...cur, ...patch }
  await saveMaskSettings({ ai: next })
  return next
}

/**
 * 拉取模型列表（同时作为连通性测试）：GET /models，不传业务数据。
 * 过去的探测用 chat/completions 发一个假模型名，很多端点会按未知模型返回 400。
 */
export async function fetchModels(cfg?: AiModelConfig): Promise<{ ok: boolean; models: string[]; message: string }> {
  const c = cfg || await getModelConfig()
  if (!c.baseUrl.trim()) return { ok: false, models: [], message: '请先填写模型地址' }
  if (!c.apiKey.trim()) return { ok: false, models: [], message: '请先填写 API Key' }
  const r = await aiModels(normalizeBaseUrl(c.baseUrl), c.apiKey)
  return r.ok
    ? { ok: true, models: r.models, message: `连接成功，拉取到 ${r.models.length} 个模型` }
    : { ok: false, models: [], message: r.error || '连接失败' }
}

/**
 * 测试「当前选中的模型」是否真的可调用：
 * 用 cfg.model 发一次最小 chat/completions 请求（1 个 token），
 * 与 fetchModels() 的 GET /models 不同，这里会走真实的模型推理端点。
 */
export async function testModel(cfg?: AiModelConfig): Promise<{ ok: boolean; message: string }> {
  const c = cfg || await getModelConfig()
  if (!c.baseUrl.trim()) return { ok: false, message: '请先填写 API 地址' }
  if (!c.apiKey.trim()) return { ok: false, message: '请先填写 API Key' }
  if (!c.model.trim()) return { ok: false, message: '请先选择或添加模型' }
  const body = JSON.stringify({
    model: c.model,
    messages: [{ role: 'user', content: 'ping' }],
    max_tokens: 1,
    temperature: 0,
  })
  try {
    const r = await aiChat(normalizeBaseUrl(c.baseUrl), c.apiKey, body, TEST_TIMEOUT_SEC)
    return r.ok
      ? { ok: true, message: `${c.model} 连接成功（HTTP ${r.status}）` }
      : { ok: false, message: `${c.model} 连接失败：${r.error || `HTTP ${r.status}`}` }
  } catch (e) {
    return { ok: false, message: `${c.model} 连接失败：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 规范化 baseUrl：允许用户输入 /v1 或完整地址，统一到这里 */
export function normalizeBaseUrl(input: string): string {
  return String(input || '').trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '').replace(/\/models$/, '')
}

export interface ChatResult {
  ok: boolean
  message?: ChatMessage
  error?: string
  raw?: AiChatResult
}

/**
 * 发起一次 chat/completions 调用。
 * 出网前强制 assertClean —— 即使调用方忘了，这里也会拦下。
 */
export async function chat(options: ChatOptions): Promise<ChatResult> {
  const cfg = await getModelConfig()
  if (!cfg.baseUrl.trim()) return { ok: false, error: '未配置模型地址，请先在设置中填写' }
  if (!cfg.apiKey.trim()) return { ok: false, error: '未配置 API Key' }

  assertClean(options.messages, options.secrets)
  if (options.tools?.length) assertClean(options.tools, options.secrets)

  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: options.messages,
    temperature: options.temperature ?? cfg.temperature,
    max_tokens: options.maxTokens || 2048,
  }
  if (options.tools?.length) {
    body.tools = options.tools
    body.tool_choice = options.toolChoice || 'auto'
  }
  // body 组装完成后再断言一次（防止 tools / messages 之外的字段引入原文）
  assertClean(body, options.secrets)

  let r: AiChatResult
  try {
    r = await aiChat(normalizeBaseUrl(cfg.baseUrl), cfg.apiKey, JSON.stringify(body), CHAT_TIMEOUT_SEC)
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!r.ok) return { ok: false, error: r.error || `HTTP ${r.status}`, raw: r }

  try {
    const json = JSON.parse(r.body)
    const choice = json?.choices?.[0]
    if (!choice) return { ok: false, error: '模型响应缺少 choices', raw: r }
    const msg = choice.message as ChatMessage | undefined
    if (!msg) return { ok: false, error: '模型响应缺少 message', raw: r }
    return { ok: true, message: msg, raw: r }
  } catch {
    return { ok: false, error: '模型响应不是合法 JSON', raw: r }
  }
}

/** 要求模型只返回 JSON 对象（结构化抽取用） */
export async function chatJson(
  system: string,
  userText: string,
  secrets: string[],
  maxTokens = 2048,
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  const messages: ChatMessage[] = [
    { role: 'system', content: system + '\n只输出合法 JSON 对象，不要 Markdown 代码块，不要解释。' },
    { role: 'user', content: userText },
  ]
  assertClean(messages, secrets)
  const res = await chat({ messages, secrets, maxTokens })
  if (!res.ok || !res.message) return { ok: false, error: res.error }
  let text = res.message.content || ''
  // 兼容模型偶尔裹代码块
  text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  try {
    return { ok: true, data: JSON.parse(text) }
  } catch {
    return { ok: false, error: '模型未返回合法 JSON' }
  }
}
