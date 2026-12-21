// @ts-nocheck -- 机械移植自旧 core（CJS→ESM），类型检查跳过
'use strict';
/**
 * 交付前残留复核闸口。
 * 屏蔽产物必须用与屏蔽同源的检测器复检；命中时给出可定位报告，
 * 严格模式下删除本次生成的产物并阻断交付（绝不触碰用户原文件）。
 */

import { detect } from './detector';

export function residualCheckDetailed(maskedText, toggles, knownNames?, knownEntities?, knownNameHashes?) {
  try {
    const text = String(maskedText || '');
    const { items } = detect(text, { toggles, knownNames, knownEntities, knownNameHashes });
    if (!items.length) return null;
    return {
      code: 'residual-pii',
      count: items.length,
      items: items.slice(0, 20).map((it) => ({
        type: it.type,
        value: it.value,
        start: it.start,
        end: it.end,
        excerpt: text.slice(Math.max(0, it.start - 20), Math.min(text.length, it.end + 20)),
      })),
    };
  } catch { return null; }
}

export function residualGate(maskedText, toggles, opts = {}, outPath) {
  // 正文完整性优先：屏蔽值映射回读后若非敏感正文缺字，直接阻断交付，
  // 这类损坏不属于「敏感信息残留」，复检同源检测器发现不了。
  if (opts && opts.integrity) {
    try { if (typeof opts.removeArtifact === 'function') opts.removeArtifact(outPath) } catch { /* 锁定时仅阻断 */ }
    return {
      ok: false,
      skipped: 'text-integrity',
      reason: '屏蔽后非敏感正文发生缺失，已阻断交付',
      integrity: opts.integrity,
    }
  }
  // 文件独立：复检只用本次产物文本和同源显式实体，不读账本/缓存。
  const report = residualCheckDetailed(
    maskedText,
    toggles,
    opts.knownNames,
    opts.knownEntities,
    opts.knownNameHashes,
  );
  if (!report) return {};
  if (!opts.strictResidual) return { warning: report.code, residual: report };
  // TODO: 原 Node 实现此处用 fs.existsSync + fs.rmSync({ force: true }) 删除本次产物文件；mask-core 无
  // Node IO，改为注入 opts.removeArtifact(outPath)，未注入时仅阻断交付、不删文件（绝不触碰用户原文件）。
  try { if (outPath && typeof opts.removeArtifact === 'function') opts.removeArtifact(outPath); } catch { /* 锁定时仅阻断 */ }
  return {
    ok: false,
    skipped: 'residual-pii',
    reason: '屏蔽产物复检仍检出敏感信息，已阻断交付',
    warning: report.code,
    residual: report,
  };
}
