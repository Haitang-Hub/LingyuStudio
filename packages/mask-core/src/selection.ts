// @ts-nocheck -- 与 masker/xmltext 同源的机械移植风格，类型检查跳过
'use strict';
/**
 * 显式文本范围的屏蔽与定向还原（工作室「查找屏蔽 / 全部还原」）
 *
 * 与自动管线的区别：不跑全文档检测，只在给定文本范围内构造编辑——
 *  - maskXmlRanges：在 Office XML 逻辑块里按「去空白归一化」查找给定文本的
 *    全部出现，逐处构造统一形态的屏蔽编辑（≤4 字按字数用 *，≥5 字用
 *    ......尾两字，尾部带〔文本·编码〕可还原；形态见 buildFieldMasked）。
 *  - restoreXmlRanges：只还原指定编码的出现（含修饰部分整体还原），文档里
 *    其它编码的屏蔽保持不动。
 */

import { buildFieldMasked, cleanEdits, restoreEdits } from './masker';
import { collectBlocks, transformXmlText } from './xmltext';

/** 文本级编辑（供界面在内存中同步 Word 改动，无需重新翻开文件） */
export interface TextEdit {
  from: string
  to: string
  /** 是否区分大小写（查找替换的 Aa 开关）；缺省不区分 */
  caseSensitive?: boolean
}

/** 去除全部空白（归一化匹配与 Word 渲染文本的差异只可能来自空白） */
function stripWs(s) {
  return String(s || '').replace(/\s+/g, '');
}

/** 把 [start,end) 的替换分摊到 parts：替换值落在首个片段，其余片段删掉覆盖部分 */
function replaceRangeInParts(parts: string[], start: number, end: number, replacement: string): string[] {
  // start/end 是「原始 parts 拼接文本」上的坐标；a/b 也按原始 parts 定位。
  // 后续片段的偏移必须基于原始 parts 前缀和计算——若用已被替换过的 out 前缀和，
  // 首片段的替换值变长会让 base 偏大，导致后续片段 s/e 被 clamp 到 0，
  // 覆盖部分删不干净（跨片段的住址/机构会残留半截原文）。
  const bases: number[] = [];
  let cursor = 0;
  for (const p of parts) { bases.push(cursor); cursor += p.length; }

  let a = parts.length - 1;
  for (let i = 0; i < parts.length; i++) {
    if (bases[i] + parts[i].length > start) { a = i; break; }
  }
  let b = a;
  for (let i = 0; i < parts.length; i++) {
    if (bases[i] + parts[i].length > start && bases[i] < end) b = i;
  }

  const out = parts.slice();
  for (let i = a; i <= b; i++) {
    const s = Math.max(0, Math.min(out[i].length, start - bases[i]));
    const e = Math.max(s, Math.min(out[i].length, end - bases[i]));
    out[i] = out[i].slice(0, s) + (i === a ? String(replacement ?? '') : '') + out[i].slice(e);
  }
  return out;
}

/**
 * 把文件处理时产生的编辑应用到界面内存文本的片段数组。
 * 匹配规则与 Office 管道一致（忽略空白、可选区分大小写）；每条编辑只替换
 * 第一处，多条同值编辑按序消费，天然支持「全部替换 N 处」与「逐个替换」。
 */
export function applyEditsToParts(parts: string[], edits: TextEdit[]): string[] {
  let out = (parts || []).map((s) => String(s ?? ''));
  for (const edit of edits || []) {
    const target = stripWs(edit.from);
    if (!target) continue;
    const needle = edit.caseSensitive ? target : lowerSameLength(target);
    const joined = out.join('');
    const { norm, map } = normIndexMap(joined);
    const hay = edit.caseSensitive ? norm : lowerSameLength(norm);
    const at = hay.indexOf(needle);
    if (at < 0) continue;
    const rawStart = map[at];
    const rawEnd = map[at + needle.length - 1] + 1;
    out = replaceRangeInParts(out, rawStart, rawEnd, edit.to);
  }
  return out;
}

/**
 * 跨页版本：按文档顺序在 pending 里查找编辑，命中即从待办列表移除，
 * 保证同一条编辑（尤其「替换第 N 处」）只消费一次，不会在每页重复替换。
 */
export function consumeEditsInParts(parts: string[], pending: TextEdit[]): string[] {
  let out = (parts || []).map((s) => String(s ?? ''));
  for (let i = 0; i < pending.length;) {
    const edit = pending[i];
    const target = stripWs(edit.from);
    if (!target) { pending.splice(i, 1); continue; }
    const needle = edit.caseSensitive ? target : lowerSameLength(target);
    const joined = out.join('');
    const { norm, map } = normIndexMap(joined);
    const hay = edit.caseSensitive ? norm : lowerSameLength(norm);
    const at = hay.indexOf(needle);
    if (at < 0) { i++; continue; }
    const rawStart = map[at];
    const rawEnd = map[at + needle.length - 1] + 1;
    out = replaceRangeInParts(out, rawStart, rawEnd, edit.to);
    pending.splice(i, 1);
  }
  return out;
}

/** 转小写但保持字符数不变，保证小写后的下标仍能映射回原文偏移 */
function lowerSameLength(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const l = s[i].toLowerCase();
    out += l.length === 1 ? l : s[i];
  }
  return out;
}

/**
 * 归一化文本 + 每个归一化字符 → 原始偏移的映射。
 * 返回 { norm, map }：norm 第 i 个字符对应原文 map[i] 位置。
 */
function normIndexMap(text) {
  const src = String(text || '');
  const chars = [];
  const map = [];
  for (let i = 0; i < src.length; i++) {
    if (/\s/.test(src[i])) continue;
    chars.push(src[i]);
    map.push(i);
  }
  return { norm: chars.join(''), map };
}

/**
 * 在单个命中的原文范围内构造屏蔽编辑。
 * 输入式屏蔽默认用伪类型「text」；选择性屏蔽传入检测条目的真实类型，
 * 编码括号写成〔类型·编码〕（如〔姓名·a1b2c3〕）。
 * 跨节点时分段长度记入编码（与 maskEdits 的 partLens 语义一致——屏蔽值
 * 整体落首节点，还原时逐段回填）。
 * @returns 编辑数组（start/end 为块内偏移），恒为一条整段编辑
 */
function buildRangeEdits(rangeText, offset, vault, opts, bounds, type = 'text') {
  const inner = bounds.filter((b) => b > offset && b < offset + rangeText.length).sort((a, b) => a - b);
  let code;
  if (inner.length) {
    const cuts = [offset, ...inner, offset + rangeText.length];
    const lens = [];
    for (let k = 0; k < cuts.length - 1; k++) lens.push(cuts[k + 1] - cuts[k]);
    code = vault.ensureCode(type, rangeText, lens);
  } else {
    code = vault.ensureCode(type, rangeText);
  }
  return [{
    start: offset,
    end: offset + rangeText.length,
    replacement: buildFieldMasked(stripWs(rangeText), code, { type, maskStyle: opts.maskStyle }),
    countType: type,
  }];
}

/**
 * 把给定文本的全部出现按屏蔽方式写进一份 Office XML。
 * @param {string} xml 单个部件（document.xml / header 等）的 XML
 * @param {Array<string|{value:string,type?:string}>} texts 要屏蔽的原文；字符串按伪类型 text，
 *        对象传入检测条目的真实类型（name/org/…）以生成〔类型·编码〕
 * @param {Vault} vault
 * @param {{toggles?:any, maskStyle?:string}} opts
 * @returns {{xml:string, count:number, counts:Record<string,number>}}
 */
export function maskXmlRanges(xml, texts, vault, opts = {}) {
  const targets = (texts || []).map((t) => (t && typeof t === 'object'
    ? { text: stripWs(t.value), type: t.type || 'text' }
    : { text: stripWs(t), type: 'text' })).filter((t) => t.text);
  if (!targets.length) return { xml: String(xml || ''), count: 0, counts: {}, edits: [] };
  const blocks = collectBlocks(xml);
  const perBlock = new Map(); // 非空块序号 -> 编辑数组（与 transformXmlText 的遍历序对齐）
  const counts = {};
  const textEdits: TextEdit[] = [];
  let count = 0;
  let ordinal = 0;

  blocks.forEach((b) => {
    if (!b.text) return;
    const myOrd = ordinal++;
    const { norm, map } = normIndexMap(b.text);
    if (!norm) return;
    const bounds = b.nodes.map((n) => n.off);
    const consumed = []; // 已分配的原文区间，避免多目标/重复匹配互相踩踏
    const edits = [];
    const overlaps = (s, e) => consumed.some(([a, b2]) => s < b2 && e > a);
    for (const target of targets) {
      const tn = target.text;
      let from = 0;
      while (from <= norm.length - tn.length) {
        const at = norm.indexOf(tn, from);
        if (at < 0) break;
        from = at + tn.length;
        const rawStart = map[at];
        const rawEnd = map[at + tn.length - 1] + 1;
        if (overlaps(rawStart, rawEnd)) continue;
        const rangeText = b.text.slice(rawStart, rawEnd);
        const itemEdits = buildRangeEdits(rangeText, rawStart, vault, opts, bounds, target.type);
        consumed.push([rawStart, rawEnd]);
        edits.push(...itemEdits);
        for (const e of itemEdits) {
          textEdits.push({ from: b.text.slice(e.start, e.end), to: e.replacement });
        }
        count += itemEdits.length;
        for (const e of itemEdits) counts[e.countType] = (counts[e.countType] || 0) + 1;
      }
    }
    if (edits.length) perBlock.set(myOrd, { edits });
  });

  if (!perBlock.size) return { xml: String(xml || ''), count: 0, counts, edits: [] };

  // transformXmlText 逐个非空块调用 transform（空块跳过）：用递增序号对齐预计算编辑
  let cursor = 0;
  const r = transformXmlText(xml, () => {
    const hit = perBlock.get(cursor++);
    return hit ? { edits: hit.edits, count: hit.edits.length } : { edits: [], count: 0 };
  });
  return { xml: r.xml, count, counts, edits: textEdits };
}

/**
 * 只还原指定编码的出现（含修饰部分整体还原），其它编码的屏蔽保持不动。
 * @param {string} xml 单个部件的 XML
 * @param {string[]} codes 编码 hex 列表
 * @param {Vault} vault
 * @returns {{xml:string, count:number, missing:string[]}} count 为还原的出现次数
 */
export function restoreXmlRanges(xml, codes, vault) {
  const wanted = new Set((codes || []).map((c) => String(c || '').toLowerCase()).filter(Boolean));
  if (!wanted.size) return { xml: String(xml || ''), count: 0, missing: [], edits: [] };
  const missing = [];
  const textEdits: TextEdit[] = [];
  const r = transformXmlText(xml, (blockText) => {
    if (!blockText.includes('〔')) return { edits: [], count: 0 };
    const x = restoreEdits(blockText, vault, wanted);
    for (const c of x.missing) if (!missing.includes(c)) missing.push(c);
    const edits = cleanEdits(x.edits);
    for (const e of edits) textEdits.push({ from: blockText.slice(e.start, e.end), to: e.replacement });
    return { edits, count: edits.length };
  });
  return { xml: r.xml, count: r.count, missing, edits: textEdits };
}

/**
 * Word 查找替换：在 Office XML 逻辑块里把给定文本改为新文本。
 * 匹配忽略空白（与 Word 跨 run 排版一致）；大小写是否敏感由 opts.caseSensitive 决定。
 * opts.ordinal 指定替换全局第 N 处（0 基），不传则替换全部。
 * 跨 <w:t> run 的命中由 transformXmlText 合并处理，不改写标签与 run 结构。
 * 替换为空串即删除命中文本。
 * @returns {{xml:string, count:number, ordinalAfter:number}}
 */
export function replaceXmlText(xml, from, to, opts = {}) {
  const target = stripWs(from);
  const empty = { xml: String(xml || ''), count: 0, ordinalAfter: 0, edits: [] as TextEdit[] };
  if (!target) return empty;
  const replacement = String(to == null ? '' : to);
  const caseSensitive = !!opts.caseSensitive;
  const needle = caseSensitive ? target : lowerSameLength(target);
  const wantOrdinal = Number.isFinite(opts.ordinal) ? opts.ordinal : null;
  let ordinal = Number.isFinite(opts.ordinalStart) ? opts.ordinalStart : 0;
  const blocks = collectBlocks(xml);
  const perBlock = new Map();
  const textEdits: TextEdit[] = [];
  let blockNo = 0;
  let count = 0;

  blocks.forEach((b) => {
    if (!b.text) return;
    const myOrd = blockNo++;
    const { norm, map } = normIndexMap(b.text);
    if (!norm) return;
    const hay = caseSensitive ? norm : lowerSameLength(norm);
    const edits = [];
    let cursor = 0;
    while (cursor <= hay.length - needle.length) {
      const at = hay.indexOf(needle, cursor);
      if (at < 0) break;
      if (wantOrdinal === null || ordinal === wantOrdinal) {
        const rawStart = map[at];
        const rawEnd = map[at + needle.length - 1] + 1;
        edits.push({ start: rawStart, end: rawEnd, replacement });
        textEdits.push({ from: b.text.slice(rawStart, rawEnd), to: replacement, caseSensitive });
        count++;
      }
      ordinal++;
      cursor = at + needle.length;
    }
    if (edits.length) perBlock.set(myOrd, { edits });
  });

  if (!perBlock.size) return { xml: String(xml || ''), count: 0, ordinalAfter: ordinal, edits: [] };
  let cursor = 0;
  const r = transformXmlText(xml, () => {
    const hit = perBlock.get(cursor++);
    return hit ? { edits: hit.edits, count: hit.edits.length } : { edits: [], count: 0 };
  });
  return { xml: r.xml, count, ordinalAfter: ordinal, edits: textEdits };
}
