/**
 * 智能处理流程（移植自旧 main/importer.js，不生成工作副本）
 *  1. 直接读取拖入/选择的文件内容，按内容及映射库判断屏蔽或还原
 *  2. 只在根目录写出结果文件：「文件名_屏蔽.ext」或「文件名_还原.ext」
 *  3. 「同名文件」设置作用于结果文件：保留两份（自动加序号）或覆盖同名
 *  4. 拖入的原位置文件永不改动；设置「移入回收站」时，处理完成后把根目录外的
 *     原位置文件移入系统回收站（可找回）
 */
import {
  collectPaths, maskFile, restoreFile,
  maskedPathOf, restoredPathOf, outputNameOf, detectFileIntent,
  LEGACY_EXTS, isPdf, isImage,
  skipReasonForError,
  redactPdfFile, redactImageFile,
  TYPE_LABEL,
  disabledDetectLabels,
} from '@lingyu/mask-core'
import { isInsideRoot } from '@lingyu/mask-core'
import * as io from '@lingyu/mask-core'
import { basename, dirname, extOf, join } from '@lingyu/mask-core'
import type { Store } from '@lingyu/mask-core'
import { broadcast } from './bus'
import { EVENT } from '@lingyu/shared'

export function summarize(counts: Record<string, number>): string {
  return Object.entries(counts || {})
    .filter(([, n]) => n > 0)
    .map(([t, n]) => `${(TYPE_LABEL as any)[t] || t}×${n}`)
    .join('、')
}

/** 同名策略解析（异步版 uniqueTargetName/resolveConflictName：name.ext → name_02.ext …） */
async function resolveConflict(
  dir: string, name: string, ext: string, policy: string,
  extraBlocked?: (full: string) => Promise<boolean>,
): Promise<{ name: string; action: 'new' | 'overwrite' | 'keep' }> {
  const plain = name + ext
  const plainFull = join(dir, plain)
  if (!(await io.fileExists(plainFull)) && !(extraBlocked && await extraBlocked(plainFull))) {
    return { name: plain, action: 'new' }
  }
  if (policy === 'overwrite') return { name: plain, action: 'overwrite' }
  for (let i = 2; i < 1000; i++) {
    const serial = String(i).padStart(2, '0')
    const full = join(dir, `${name}_${serial}${ext}`)
    if (!(await io.fileExists(full)) && !(extraBlocked && await extraBlocked(full))) {
      return { name: `${name}_${serial}${ext}`, action: 'keep' }
    }
  }
  return { name: `${name}_${Date.now()}${ext}`, action: 'keep' }
}

/**
 * 依同名策略算出结果文件路径。
 * virtual 只是沿用原有命名规则的「虚拟目标」，不会在磁盘上创建工作副本。
 */
async function resolveOutputPath(root: string, src: string, intent: 'mask' | 'restore', policy: string) {
  // .doc 的结果以 .docx 落地，冲突检测也必须按 .docx 名字计算
  const virtual = join(root, basename(outputNameOf(src)))
  // 命名统一：屏蔽产物一律 _屏蔽，还原产物一律 _还原。
  // PDF / 图片虽为不可逆遮盖，但产物同样用 _屏蔽（只是不可还原、不写映射库）。
  const base = intent === 'restore' ? restoredPathOf(virtual) : maskedPathOf(virtual)
  const dir = dirname(base)
  const ext = '.' + extOf(base)
  const name = basename(base).slice(0, -ext.length)
  const resolved = await resolveConflict(dir, name, ext, policy)
  return { out: join(dir, resolved.name), base, action: resolved.action }
}

export interface ImportDone {
  error?: string
  results: any[]
  total: number
  masked: number
  restored: number
  restoredTotal: number
  restoreMissing: number
  alreadyMasked: number
  irreversible: number
  noPii: number
  skipped: number
  firstSkipReason: string
  pdfNoText: number
  locked: number
  convertFailed: number
  convertReason: string
  totalPII: number
  trashed: number
  overwritten: number
  /** 被关闭（默认应开启）的检测项中文名，空串表示全开 */
  offToggles: string
}

/**
 * @param inputPaths 拖入/选择的原始路径（可含目录）
 * @param store    本窗口的 Store 实例（设置/映射库/历史；落盘经 Rust，跨窗口一致）
 */
export async function importAndMask(inputPaths: string[], store: Store): Promise<ImportDone> {
  const root = (store.settings.rootDir || '').trim()
  if (!root) {
    const done: ImportDone = {
      error: 'no-root', results: [], total: 0,
      masked: 0, restored: 0, restoredTotal: 0, restoreMissing: 0,
      alreadyMasked: 0, noPii: 0, skipped: 0, locked: 0, convertFailed: 0, convertReason: '',
      totalPII: 0, trashed: 0, overwritten: 0, irreversible: 0,
      firstSkipReason: '', pdfNoText: 0, offToggles: '',
    }
    broadcast(EVENT.MASK_DONE, done)
    return done
  }

  const rootNorm = /[\\/]$/.test(root) ? root.slice(0, -1) : root
  const discard = store.settings.importBehavior === 'discard'
  const conflictPolicy = store.settings.conflictPolicy || 'keep'
  const files = await collectPaths(inputPaths)
  const results: any[] = []
  let totalPII = 0, vaultDirty = false, trashed = 0, overwritten = 0

  // 透明化：本批屏蔽前，把被关掉（默认应开启）的检测项整理成提示文案。
  // 「只屏蔽了一部分」多半是开关没开造成的，完成提示与历史摘要都要带出这条线索。
  const offLabels = disabledDetectLabels(store.settings.toggles)
  const offTogglesSuffix = offLabels.length
    ? `；已关闭检测项：${offLabels.slice(0, 4).join('、')}${offLabels.length > 4 ? ' 等' : ''}`
    : ''

  // 老式 .doc 批量提示（转换在 normalizeSource 内按需触发并缓存）
  const legacyCount = files.filter((f) => LEGACY_EXTS.has(extOf(f))).length
  if (legacyCount > 0) broadcast(EVENT.MASK_CONVERTING, { count: legacyCount })

  // 文件之间互相独立：各通道只从自身内容确认实体，不预扫、不共享账本、不读写跨文件缓存。
  for (let i = 0; i < files.length; i++) {
    const src = files[i]
    broadcast(EVENT.MASK_PROGRESS, { i: i + 1, total: files.length, path: src })
    let r: any
    let pdf = false
    let image = false
    let nameAction = '' // 同名策略的实际动作（overwrite/keep）
    try {
      pdf = isPdf(src)
      image = isImage(src)
      // PDF / 图片永不还原，也不按 vault 编码判断意图
      const intent: 'mask' | 'restore' = pdf || image ? 'mask' : await detectFileIntent(src, store.vault)
      const resolved = await resolveOutputPath(rootNorm, src, intent, conflictPolicy)
      let { out } = resolved
      const { action } = resolved
      nameAction = action

      // 不跳过任何文件：若结果路径恰好与源文件重合，改用一个不冲突的序号名继续处理，
      // 保证「原位置文件永不改动」的同时，每次拖入都会真正重新处理。
      if (out.replace(/\//g, '\\').toLowerCase() === src.replace(/\//g, '\\').toLowerCase()) {
        const outExt = '.' + extOf(out)
        const outStem = basename(out).slice(0, -outExt.length)
        const alt = await resolveConflict(dirname(out), outStem, outExt, 'keep',
          async (full) => full.replace(/\//g, '\\').toLowerCase() === src.replace(/\//g, '\\').toLowerCase() || await io.fileExists(full))
        out = join(dirname(out), alt.name)
      }

      if (pdf || image) {
        const cfg = store.settings.pdfRedact || {}
        const redactOpts: any = {
          strictResidual: !!store.settings.strictResidual,
        }
        r = pdf
          ? await redactPdfFile(src, store.vault, store.settings.toggles, out, { ...redactOpts, dpi: cfg.dpi })
          : await redactImageFile(src, store.vault, store.settings.toggles, out, redactOpts)
      } else if (intent === 'restore') {
        r = await restoreFile(src, store.vault, out)
      } else {
        r = await maskFile(src, store.vault, store.settings.toggles, out, undefined, {
          strictResidual: !!store.settings.strictResidual,
          maskStyle: store.settings.maskStyle,
        })
      }
      r.action = intent
      r.origPath = src
      r.outputPath = out

      // 丢弃模式只作用于根目录外的原位置文件；根目录里用户自己的文件绝不动。
      // 处理失败（含 .doc 转换失败、格式不支持、读取出错）时绝不移动原文件。
      if (discard && !isInsideRoot(src, rootNorm) && r.ok === true
        && r.skipped !== 'already-masked') {
        try {
          await io.deleteToTrash(src)
          r.trashed = true
          trashed++
        } catch { r.trashed = false }
      }
    } catch (err: any) {
      r = { ok: false, path: src, skipped: skipReasonForError(err), reason: String((err && err.message) || err) }
    }

    if (r.ok && r.count > 0) {
      // 「已覆盖」只统计真实写盘成功：同名策略选了覆盖但处理失败/未产出的文件不进绿色提示
      if (nameAction === 'overwrite') overwritten++
      totalPII += r.count
      // PDF / 图片遮盖不写 vault、不产生可还原编码，因此无需持久化映射库
      if (!pdf && !image) vaultDirty = true
      await store.addHistory({
        origPath: r.origPath,
        maskedPath: r.maskedPath || r.redactedPath,
        count: r.count,
        counts: r.counts || {},
        summary: summarize(r.counts) + offTogglesSuffix,
        irreversible: (pdf || image) || undefined,
      })
      broadcast(EVENT.HISTORY_CHANGED)
    }
    results.push(r)
  }
  if (vaultDirty) {
    await store.persistVault()
    // 本批新增了映射编码 → 通知界面刷新「映射 N 条」，无需重启才能看到
    broadcast(EVENT.VAULT_CHANGED, { size: store.vault.size })
  }

  const restoreResults = results.filter((r) => r.action === 'restore')
  const done: ImportDone = {
    results,
    total: files.length,
    masked: results.filter((r) => r.ok && r.action === 'mask' && r.count > 0).length,
    restored: restoreResults.filter((r) => r.ok && r.resolved > 0).length,
    restoredTotal: restoreResults.reduce((n, r) => n + (r.ok ? (r.resolved || 0) : 0), 0),
    restoreMissing: restoreResults.reduce((n, r) => n + ((r.missing && r.missing.length) || 0), 0),
    alreadyMasked: results.filter((r) => r.skipped === 'already-masked').length,
    irreversible: results.filter((r) => r.ok && r.irreversible && r.count > 0).length,
    noPii: results.filter((r) => r.ok && r.skipped === 'no-pii').length,
    skipped: results.filter((r) => r.skipped && !['no-pii', 'already-masked'].includes(r.skipped)).length,
    firstSkipReason: (() => {
      const hit = results.find((r) => r.skipped && r.reason
        && !['no-pii', 'already-masked'].includes(r.skipped))
      const reason = hit && hit.reason ? String(hit.reason) : ''
      return reason.length > 160 ? reason.slice(0, 160) + '…' : reason
    })(),
    pdfNoText: results.filter((r) => r.skipped === 'pdf-no-text').length,
    locked: results.filter((r) => r.skipped === 'locked').length,
    convertFailed: results.filter((r) => r.skipped === 'legacy-convert').length,
    convertReason: (() => {
      // Rust 侧带「.doc 转换失败：」前缀，这里去掉避免与外层文案重复
      const hit = results.find((r) => r.skipped === 'legacy-convert' && r.reason)
      const reason = hit ? String(hit.reason).replace(/^\.doc 转换失败：?/, '') : ''
      return reason.length > 160 ? reason.slice(0, 160) + '…' : reason
    })(),
    totalPII,
    trashed,
    overwritten,
    offToggles: offLabels.join('、'),
  }
  broadcast(EVENT.MASK_DONE, done)
  return done
}
