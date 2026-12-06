/**
 * 设置 / 映射库 / 历史（移植自旧 main/store.js，落盘改走 Tauri 命令）
 * 映射库（编码↔原文）含敏感原文：Rust 侧 DPAPI 加密落盘，运行期驻留内存。
 */
import { Vault, normalizeMaskStyle } from './masker'
import { normalizeConflictPolicy } from './imports'
import { BASE } from './layout'
import {
  normalizeAppearance, ALPHA_DEFAULT, RADIUS_DEFAULT, FONT_SCALE_DEFAULT, PILL_X_DEFAULT,
} from './appearance'
import * as io from './tauri-io'
import { normalizeIslandCopy } from '@lingyu/shared'

/** 面板自动收起时长（秒）的合法范围与默认值 */
export const COLLAPSE_MIN_SEC = 5
export const COLLAPSE_MAX_SEC = 3600
export const DEFAULT_COLLAPSE_SEC = 20

/** 规范化自动收起时长：限定为 5~3600 秒的整数 */
export function normalizeCollapseDelay(value: any, fallback: number = DEFAULT_COLLAPSE_SEC): number {
  const n = Number(value)
  if (!Number.isFinite(n)) return normalizeFallback(fallback)
  return Math.min(COLLAPSE_MAX_SEC, Math.max(COLLAPSE_MIN_SEC, Math.round(n)))
}

function normalizeFallback(fallback: number): number {
  const n = Number(fallback)
  return Number.isFinite(n)
    ? Math.min(COLLAPSE_MAX_SEC, Math.max(COLLAPSE_MIN_SEC, Math.round(n)))
    : DEFAULT_COLLAPSE_SEC
}

export const DEFAULT_SETTINGS: any = {
  rootDir: '',                    // 用户配置的文件根目录（工作区：导入副本与屏蔽产物都在这里）
  importBehavior: 'keep',         // 导入方式：keep=保留原位置文件 | discard=处理后移入系统回收站
  conflictPolicy: 'keep',         // 根目录同名文件：keep=加序号保留两份 | overwrite=覆盖同名文件
  // 屏蔽方式：labeled=李*〔姓名·编码〕（默认，可还原，保留残片）
  //           generic=〔姓名·编码〕（可还原，不保留残片、版式影响小）
  //           plain=〔已屏蔽〕（不保留残片、产物不含编码、无法自动还原）
  maskStyle: 'labeled',
  toggles: {
    phone: true, idCard: true, bank: true, email: true,
    name: true, address: true, passport: true, plate: true,
    caseNo: true, license: true, org: true,
    // 固定电话、统一社会信用代码、籍贯默认开启；社交账号仍默认关闭
    landline: true, im: false, native: true, uscc: true,
  },
  // PDF 不可逆遮盖：dpi 控制清晰度/体积；blockColor 黑/白块；showLabel 是否在块上叠加类型（黑块白字/白块黑字）
  pdfRedact: { dpi: 200, ocrEngineDir: '', blockColor: 'black', showLabel: false, strict: false },
  // 交付前复核闸口：开启后产物复检仍有敏感信息就删除产物并阻断交付
  strictResidual: false,
  clipboardWatch: true,           // 剪贴板自动识别可恢复内容
  islandEnabled: true,            // 灵屿岛总开关：关闭后胶囊收起为顶边线段
  autoCollapse: true,             // 灵动岛无操作自动收起为顶部线段（Rust 看门狗悬停唤回）
  autoCollapseDelay: DEFAULT_COLLAPSE_SEC,
  fullscreenAutoHide: true,       // 其他应用全屏/截图时自动隐藏灵动岛（二期）
  launchOnBoot: false,            // 开机自启（二期）
  appearance: {
    theme: 'midnight',
    accent: '',
    alpha: ALPHA_DEFAULT,
    radius: RADIUS_DEFAULT,
    fontScale: FONT_SCALE_DEFAULT,
    pillX: PILL_X_DEFAULT,
    glass: 'off',
    panel: { w: BASE.panelW, h: BASE.panelH },
    motion: true,
    bg: { type: 'none', file: '', name: '' },
  },
  // 灵屿岛说明页与胶囊的可编辑文案：未编辑过留空，界面与胶囊回退到内置默认
  islandCopy: undefined,
}

export interface HistoryItem {
  id: string
  ts: number
  [k: string]: any
}

export class Store {
  settings: any = {
    ...DEFAULT_SETTINGS,
    toggles: { ...DEFAULT_SETTINGS.toggles },
    islandCopy: undefined,
  }
  vault = new Vault()
  history: HistoryItem[] = []
  vaultEncrypted = true

  async init(): Promise<void> {
    await this._loadSettings()
    await this._loadVault()
    await this._loadHistory()
  }

  /* ---------------- 设置 ---------------- */

  async _loadSettings(): Promise<void> {
    const raw = (await io.settingsLoad()) as any
    if (raw) {
      this.settings = {
        ...DEFAULT_SETTINGS, ...raw,
        // 港澳台证件检测项已改为籍贯（native）；旧配置的 hkmt 键丢弃
        toggles: { ...DEFAULT_SETTINGS.toggles, ...(raw.toggles || {}), hkmt: undefined },
        pdfRedact: { ...DEFAULT_SETTINGS.pdfRedact, ...(raw.pdfRedact || {}) },
        appearance: normalizeAppearance(raw.appearance, null),
        islandCopy: raw.islandCopy ? normalizeIslandCopy(raw.islandCopy) : undefined,
      }
    }
    // 缺字段或被外部改写的非法值统一规范化
    if (typeof this.settings.islandEnabled !== 'boolean') this.settings.islandEnabled = true
    this.settings.autoCollapseDelay = normalizeCollapseDelay(this.settings.autoCollapseDelay)
    this.settings.conflictPolicy = normalizeConflictPolicy(this.settings.conflictPolicy)
    this.settings.maskStyle = normalizeMaskStyle(this.settings.maskStyle)
    this.settings.appearance = normalizeAppearance(this.settings.appearance, null)
    // 剪贴板监听开关同步到 Rust 轮询线程
    await io.clipboardWatchSet(!!this.settings.clipboardWatch)
  }

  async saveSettings(patch: any = {}): Promise<any> {
    const next: any = {
      ...this.settings, ...patch,
      toggles: { ...this.settings.toggles, ...(patch.toggles || {}) },
    }
    // 以本层为权威：传入值统一在这里裁剪，返回值即为界面应显示的值
    if ('autoCollapseDelay' in patch) {
      next.autoCollapseDelay = normalizeCollapseDelay(patch.autoCollapseDelay, this.settings.autoCollapseDelay)
    }
    if ('conflictPolicy' in patch) {
      next.conflictPolicy = normalizeConflictPolicy(patch.conflictPolicy)
    }
    if ('maskStyle' in patch) {
      next.maskStyle = normalizeMaskStyle(patch.maskStyle)
    }
    if ('appearance' in patch) {
      next.appearance = normalizeAppearance(patch.appearance, this.settings.appearance)
    }
    if ('islandCopy' in patch) {
      next.islandCopy = normalizeIslandCopy(patch.islandCopy)
    }
    this.settings = next
    await io.settingsSave(this.settings)
    if ('clipboardWatch' in patch) await io.clipboardWatchSet(!!next.clipboardWatch)
    return this.settings
  }

  /* ---------------- 映射库（Rust DPAPI 加密落盘） ---------------- */

  async _loadVault(): Promise<void> {
    const json = await io.vaultLoad()
    if (json) {
      try {
        this.vault = Vault.fromJSON(JSON.parse(json))
        this.vaultEncrypted = true
        return
      } catch {
        // 解出的 JSON 结构损坏：按空库重建（vault.bin 已在 Rust 侧备份为 .corrupt）
      }
    }
    this.vault = new Vault()
    this.vaultEncrypted = true
  }

  /** 脏标记：没有新增映射时跳过全量序列化+加密写盘（每批处理完和退出都会调用） */
  async persistVault(): Promise<void> {
    if (!this.vault) return
    if (!this.vault._dirty && this.vaultEncrypted) return
    await io.vaultSave(JSON.stringify(this.vault.toJSON()))
    this.vaultEncrypted = true
    this.vault._dirty = false
  }

  /* ---------------- 历史 ---------------- */

  async _loadHistory(): Promise<void> {
    const raw = (await io.historyLoad()) as any
    this.history = Array.isArray(raw) ? raw : []
  }

  async addHistory(item: any): Promise<void> {
    this.history.unshift({
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 8),
      ts: Date.now(),
      ...item,
    })
    if (this.history.length > 200) this.history.length = 200
    await io.historySave(this.history)
  }

  async removeHistory(id: string): Promise<void> {
    this.history = this.history.filter((h) => h.id !== id)
    await io.historySave(this.history)
  }

  async clearHistory(): Promise<void> {
    this.history = []
    await io.historySave(this.history)
  }
}
