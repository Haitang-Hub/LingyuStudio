/**
 * Agent 工具注册表与执行器。
 * 工具在**本地**执行；传给模型的参数与返回给模型的结果都必须是脱敏形态。
 * 敏感原文只存在于 maskStore.vault 中，工具产物在展示/落盘前 detokenize。
 */
import type { ToolDef, ChatMessage } from './model'
import { chat, getModelConfig } from './model'
import { assertClean, detokenize, tokenize } from './pipeline'
import { ingestFile, readTemplate } from './ingest'
import { buildXlsx } from './xlsx'
import { buildMinutesDocx } from './minutes'
import { checkFields, emptyCase, extractFields, type CaseFields } from './fields'
import { save } from '@tauri-apps/plugin-dialog'
import { writeBytes } from '@lingyu/mask-core'

export interface AgentContext {
  /** 会话内已脱敏的文档文本（key = 文件名） */
  docs: Map<string, string>
  /** 当前字段（脱敏形态） */
  fields: CaseFields
  templateBytes: Uint8Array | null
  templatePath: string
  /** 产生的本地文件路径 */
  outputs: string[]
}

export function newAgentContext(): AgentContext {
  return {
    docs: new Map(), fields: emptyCase(), templateBytes: null, templatePath: '', outputs: [],
  }
}

/** 工具定义（OpenAI function calling 格式） */
export const TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'read_document',
      description: '读取已上传文档的文本内容。只能在用户已上传的文档中选择；返回的是脱敏后文本。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '文档文件名' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'extract_case_fields',
      description: '从已上传的起诉状中抽取案件字段（当事人、金额、案由等），返回结构化 JSON。',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: '起诉状文件名' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'validate_fields',
      description: '对当前案件字段做本地规则校验：金额合计、身份证校验位、手机号、利率口径。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'generate_excel',
      description: '按用户指定的案管导入模板，把当前案件字段写成一行 Excel 并保存到本地。返回保存路径。',
      parameters: {
        type: 'object',
        properties: { startNo: { type: 'number', description: '案件编号起始值，未指定则 1' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'describe_mapping',
      description: '查询当前脱敏映射库中编码的类型分布（不含原文），用于说明哪些字段已被保护。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_minutes_doc',
      description: '根据起诉状编写调解笔录时使用：把你写好的笔录全文（每行一段）保存到本机 DOCX。文本必须是脱敏形态，〔类型·编码〕占位符原样保留，本地会自动还原原文后落盘。可先 read_document 参考用户上传的示例格式。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '调解笔录全文，每行一段；敏感信息一律用〔类型·编码〕占位符，禁止猜测原文' },
        },
        required: ['text'],
      },
    },
  },
]

/** 工具执行结果：content 给模型（必须脱敏），display 给界面（可还原） */
export interface ToolOutcome {
  ok: boolean
  content: string
  display?: string
  outputs?: string[]
  fields?: CaseFields
}

export async function executeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: AgentContext,
  secrets: string[],
): Promise<ToolOutcome> {
  try {
    switch (name) {
      case 'read_document': {
        const key = String(args.name || '')
        const doc = ctx.docs.get(key)
        if (!doc) return { ok: false, content: `未找到文档 ${key}；已上传：${[...ctx.docs.keys()].join('、') || '无'}` }
        assertClean(doc, secrets)
        return { ok: true, content: doc, display: await detokenize(doc) }
      }
      case 'extract_case_fields': {
        const key = String(args.name || [...ctx.docs.keys()][0] || '')
        const doc = ctx.docs.get(key)
        if (!doc) return { ok: false, content: '没有可抽取的文档，请先上传起诉状' }
        const r = await extractFields(doc, secrets)
        if (!r.ok || !r.fields) return { ok: false, content: r.error || '抽取失败' }
        ctx.fields = r.fields
        const display = await detokenize(JSON.stringify(r.fields, null, 2))
        return { ok: true, content: JSON.stringify(r.fields), display, fields: r.fields }
      }
      case 'validate_fields': {
        const checks = await checkFields(ctx.fields)
        const text = checks.map((c) => `[${c.level}] ${c.text}`).join('\n')
        return { ok: true, content: text, display: text }
      }
      case 'generate_excel': {
        if (!ctx.templateBytes) return { ok: false, content: '未配置案管导入模板，请先在 Excel 工具页或设置中选择模板文件' }
        if (Number.isFinite(args.startNo)) ctx.fields.startNo = Number(args.startNo)
        const r = await buildXlsx(ctx.templateBytes, ctx.fields, 4)
        const target = await save({
          title: '保存案管导入表', defaultPath: '案管导入_生成.xlsx',
          filters: [{ name: 'Excel', extensions: ['xlsx'] }],
        })
        if (!target) return { ok: true, content: '用户取消保存', display: '用户取消保存' }
        await writeBytes(target, r.bytes)
        ctx.outputs.push(target)
        const msg = `已写入第 ${r.row} 行：${target}${r.warnings.length ? '\n提示：' + r.warnings.join('；') : ''}`
        return { ok: true, content: msg, display: msg, outputs: [target] }
      }
      case 'describe_mapping': {
        const { codeCount } = await import('./pipeline')
        const total = await codeCount([...ctx.docs.values()].join('\n'))
        const msg = `当前会话共 ${total} 处脱敏编码，原文仅存于本机加密映射库`
        return { ok: true, content: msg, display: msg }
      }
      case 'write_minutes_doc': {
        const text = String(args.text || '')
        if (!text.trim()) return { ok: false, content: '笔录内容为空，请先起草调解笔录全文' }
        // 出网前的最后一道闸：模型给的必须是脱敏形态
        assertClean(text, secrets)
        const restored = await detokenize(text)
        const paras = restored.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        if (!paras.length) return { ok: false, content: '笔录内容为空' }
        const bytes = buildMinutesDocx(paras)
        const target = await save({
          title: '保存调解笔录', defaultPath: '调解笔录.docx',
          filters: [{ name: 'Word 文档', extensions: ['docx'] }],
        })
        if (!target) return { ok: true, content: '用户取消保存', display: '用户取消保存' }
        await writeBytes(target, bytes)
        ctx.outputs.push(target)
        const msg = `调解笔录已生成（${paras.length} 段）：${target}`
        return { ok: true, content: msg, display: msg, outputs: [target] }
      }
      default:
        return { ok: false, content: `未知工具：${name}` }
    }
  } catch (e) {
    return { ok: false, content: `工具执行失败：${e instanceof Error ? e.message : String(e)}` }
  }
}

/** 把本地文件加入会话：读取 → 脱敏 → 入 ctx；返回可给模型的摘要 */
export async function attachFile(path: string, ctx: AgentContext): Promise<{ name: string; masked: string; secrets: string[]; note?: string }> {
  const doc = await ingestFile(path)
  const { masked, secrets } = await tokenize(doc.text)
  ctx.docs.set(doc.name, masked)
  return { name: doc.name, masked, secrets, note: doc.note }
}

/**
 * Agent 主循环：模型 → 工具调用 → 本地执行 → 回灌 → 最终答复。
 * 每轮回灌的工具结果都经过 assertClean。
 */
export async function runAgent(
  messages: ChatMessage[],
  ctx: AgentContext,
  secrets: string[],
  onStep?: (label: string, detail?: string) => void,
): Promise<{ ok: boolean; answer?: string; messages: ChatMessage[]; error?: string }> {
  const work = [...messages]
  const cfg = await getModelConfig()
  for (let turn = 0; turn < 8; turn++) {
    onStep?.(`第 ${turn + 1} 轮`, '模型思考中…')
    const res = await chat({ messages: work, tools: TOOLS, secrets, maxTokens: 2048 })
    if (!res.ok || !res.message) return { ok: false, messages: work, error: res.error || '模型调用失败' }
    const msg = res.message
    work.push(msg)

    const calls = (msg.tool_calls || []) as Array<{
      id: string
      function: { name: string; arguments: string }
    }>
    if (!calls.length) {
      const answer = await detokenize(msg.content || '')
      return { ok: true, answer, messages: work }
    }

    for (const call of calls) {
      let args: Record<string, unknown> = {}
      try { args = JSON.parse(call.function.arguments || '{}') } catch { /* 空参数按 {} 处理 */ }
      onStep?.(`执行工具 ${call.function.name}`, JSON.stringify(args).slice(0, 120))
      const out = await executeTool(call.function.name, args, ctx, secrets)
      assertClean(out.content, secrets)
      work.push({
        role: 'tool', tool_call_id: call.id, name: call.function.name, content: out.content,
      })
    }
    // 保守起见：每轮结束都重新断言整个上下文
    assertClean(work, secrets)
    if (!cfg.baseUrl) break
  }
  return { ok: false, messages: work, error: '工具调用轮次超过上限（8 轮），已停止' }
}
