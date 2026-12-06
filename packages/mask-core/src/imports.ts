// @ts-nocheck -- 机械移植自旧 core（CJS→ESM），类型检查跳过
'use strict';
/**
 * 导入与分类（纯函数，可独立测试）
 *  - 拖入/选择的文件直接读取，只在根目录生成屏蔽/还原结果，不生成工作副本
 *  - 结果文件同名时：keep → 自动加序号 _02/_03…；overwrite → 覆盖同名结果
 */

import { join } from './paths';

/** 判断路径是否位于根目录内（Windows 大小写不敏感，统一分隔符后前缀比较） */
export function isInsideRoot(p, root) {
  if (!p || !root) return false;
  const norm = (s) => String(s).replace(/[\\/]+/g, '\\').replace(/[\\/]+$/, '').toLowerCase();
  const a = norm(p);
  const b = norm(root);
  return a.startsWith(b + '\\') || a === b;
}

/**
 * 在 dir 中为 (name, ext) 取得不冲突的目标名：
 *   name.ext → name_02.ext → name_03.ext …（序号补足两位，便于排序）
 * @param {string} dir 根目录
 * @param {string} name 不含扩展名的文件名
 * @param {string} ext 含点的扩展名（如 '.docx'）
 * @param {(full:string)=>boolean} [existsFn] 存在性检查（mask-core 无 fs，未注入视为不存在），测试可注入
 */
export function uniqueTargetName(dir, name, ext, existsFn) {
  // TODO: 原 Node 实现缺省注入 fs.existsSync；mask-core 为纯逻辑包不再内置，未注入时视为「不存在」，
  // 调用方需注入同步存在性检查（测试可直接传 () => false 或名册查找）。
  const exists = existsFn || ((full) => false);
  let full = join(dir, name + ext);
  if (!exists(full)) return name + ext;
  for (let i = 2; i < 1000; i++) {
    const serial = String(i).padStart(2, '0');
    full = join(dir, `${name}_${serial}${ext}`);
    if (!exists(full)) return `${name}_${serial}${ext}`;
  }
  return `${name}_${Date.now()}${ext}`;
}

/* ---------------- 同名冲突策略 ---------------- */

export const CONFLICT_POLICIES = new Set(['keep', 'overwrite']);

/** 非法值回退默认策略（保留两份） */
export function normalizeConflictPolicy(value) {
  return CONFLICT_POLICIES.has(value) ? value : 'keep';
}

/**
 * 按策略决定导入到根目录时使用的文件名
 *  - 无同名文件 → 原名
 *  - 有同名 + overwrite → 原名（由调用方覆盖）
 *  - 有同名 + keep → 自动加序号 _02/_03…
 * @returns {{name:string, action:'new'|'overwrite'|'keep'}}
 */
export function resolveConflictName(dir, name, ext, policy = 'keep', existsFn) {
  // TODO: 原 Node 实现缺省注入 fs.existsSync；mask-core 为纯逻辑包不再内置，未注入时视为「不存在」，
  // 调用方需注入同步存在性检查（测试可直接传 () => false 或名册查找）。
  const exists = existsFn || ((full) => false);
  const plain = name + ext;
  if (!exists(join(dir, plain))) return { name: plain, action: 'new' };
  if (policy === 'overwrite') return { name: plain, action: 'overwrite' };
  return { name: uniqueTargetName(dir, name, ext, exists), action: 'keep' };
}

/* ---------------- 文件类别 ---------------- */

export const CATEGORY_EXTS = {
  doc: ['docx', 'doc', 'pdf', 'pptx', 'ppt', 'odt', 'rtf', 'wps', 'pages'],
  sheet: ['xlsx', 'xls', 'csv', 'tsv', 'ods', 'numbers'],
  image: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'tif', 'tiff', 'ico', 'heic', 'heif', 'avif'],
  text: ['txt', 'md', 'json', 'xml', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'log', 'srt', 'vtt', 'properties'],
};

export const CATEGORY_LABEL = { all: '全部', doc: '文档', sheet: '表格', image: '图片', text: '文本', other: '其他' };

/** 扩展名 → 类别（doc/sheet/image/text/other；代码等未列类型归入 other） */
export function categoryOf(ext) {
  const e = String(ext || '').replace(/^\./, '').toLowerCase();
  for (const [cat, list] of Object.entries(CATEGORY_EXTS)) {
    if (list.includes(e)) return cat;
  }
  return 'other';
}

/** 时间 → 分组名（今天/昨天/本周/更早） */
export function timeGroupOf(ts) {
  if (!ts) return '更早';
  const d = new Date(ts);
  const now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((day(now) - day(d)) / 86400000);
  if (diffDays <= 0) return '今天';
  if (diffDays === 1) return '昨天';
  if (diffDays < 7) return '本周';
  return '更早';
}
