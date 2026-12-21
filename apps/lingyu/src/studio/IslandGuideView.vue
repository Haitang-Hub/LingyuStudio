<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { Sparkles, Save, RotateCcw, Info } from 'lucide-vue-next'
import { DEFAULT_ISLAND_COPY, normalizeIslandCopy } from '@lingyu/shared'
import { ensureStore, maskStore, saveMaskSettings } from './mask-actions'

const MAX_LINES = 60
const MAX_CHARS = 16

const enabled = ref(true)
const lines = ref<string[]>([])
const draftLines = ref<string[]>([])
const savingEnabled = ref(false)
const savingLines = ref(false)
const status = ref('')

onMounted(async () => {
  await ensureStore()
  enabled.value = maskStore.settings.islandEnabled !== false
  const copy = normalizeIslandCopy(maskStore.settings.islandCopy)
  lines.value = [...copy.pillIdleLines]
  draftLines.value = [...lines.value]
})

/** 单个文本域：一行一条，输入时即时裁剪到 16 字 / 60 条 */
const draftText = computed<string>({
  get: () => draftLines.value.join('\n'),
  set: (value: string) => {
    draftLines.value = value
      .split(/\r?\n/)
      .slice(0, MAX_LINES)
      .map((line) => line.slice(0, MAX_CHARS))
  },
})

const dirty = computed(() => JSON.stringify(draftLines.value) !== JSON.stringify(lines.value))
const longest = computed(() => draftLines.value.reduce((max, line) => Math.max(max, line.length), 0))
/** 提示行始终显示当前状态，避免无提示时留一行空白，也避免切换时布局跳动 */
const statusText = computed(() => status.value || (enabled.value
  ? '已显示灵屿岛'
  : '已隐藏灵屿岛，工作室仍可正常使用'))

/** 开关：写入共享设置并广播完整配置，胶囊窗口会隐藏 / 显示自身 */
async function toggleEnabled(): Promise<void> {
  if (savingEnabled.value) return
  const next = !enabled.value
  savingEnabled.value = true
  status.value = ''
  try {
    await saveMaskSettings({ islandEnabled: next })
    enabled.value = next
    status.value = next ? '已显示灵屿岛' : '已隐藏灵屿岛，工作室仍可正常使用'
  } catch (error) {
    status.value = `切换失败：${error instanceof Error ? error.message : String(error)}`
  } finally {
    savingEnabled.value = false
  }
}

async function saveLines(): Promise<void> {
  if (savingLines.value || !dirty.value) return
  savingLines.value = true
  status.value = ''
  try {
    const current = normalizeIslandCopy(maskStore.settings.islandCopy)
    const cleaned = draftLines.value.map((line) => line.trim()).filter(Boolean)
    const normalized = normalizeIslandCopy({ ...current, pillIdleLines: cleaned })
    await saveMaskSettings({ islandCopy: normalized })
    lines.value = [...normalized.pillIdleLines]
    draftLines.value = [...lines.value]
    status.value = cleaned.length ? '空闲文案已保存' : '文案为空，已恢复默认文案'
  } catch (error) {
    status.value = `保存失败：${error instanceof Error ? error.message : String(error)}`
  } finally {
    savingLines.value = false
  }
}

async function restoreDefault(): Promise<void> {
  if (savingLines.value) return
  savingLines.value = true
  status.value = ''
  try {
    const defaults = normalizeIslandCopy(DEFAULT_ISLAND_COPY)
    await saveMaskSettings({ islandCopy: defaults })
    lines.value = [...defaults.pillIdleLines]
    draftLines.value = [...lines.value]
    status.value = '已恢复默认文案'
  } catch (error) {
    status.value = `恢复失败：${error instanceof Error ? error.message : String(error)}`
  } finally {
    savingLines.value = false
  }
}
</script>

<template>
  <div class="island-page">
    <div class="island-inner">
      <header class="island-bar">
        <div class="island-title">
          <span class="island-icon"><Sparkles :size="18" :stroke-width="1.9" /></span>
          <h1>灵屿岛</h1>
          <span class="island-state" :class="{ off: !enabled }">{{ enabled ? '已开启' : '已关闭' }}</span>
        </div>
        <div class="island-switch-wrap">
          <span>启用灵屿岛</span>
          <button
            class="island-switch"
            :class="{ on: enabled }"
            type="button"
            role="switch"
            :aria-checked="enabled"
            :disabled="savingEnabled"
            @click="toggleEnabled"
          ><span class="island-knob"></span></button>
        </div>
      </header>

      <p class="island-status" role="status">{{ statusText }}</p>

      <section class="island-card">
        <div class="card-head">
          <h2>空闲文案</h2>
          <div class="card-tools">
            <span class="counter">{{ draftLines.length }}/{{ MAX_LINES }} 条 · 最长 {{ longest }}/{{ MAX_CHARS }} 字</span>
            <button class="island-btn" :disabled="savingLines" @click="restoreDefault">
              <RotateCcw :size="13" /> 恢复默认
            </button>
            <button class="island-btn primary" :disabled="!dirty || savingLines" @click="saveLines">
              <Save :size="13" /> {{ savingLines ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
        <textarea
          v-model="draftText"
          class="idle-textarea"
          spellcheck="false"
          :placeholder="`一行一条，每行最多 ${MAX_CHARS} 字，最多 ${MAX_LINES} 条`"
        ></textarea>
      </section>

      <section class="island-card">
        <div class="card-head">
          <h2><Info :size="15" /> 灵屿岛使用说明</h2>
        </div>
        <div class="guide-grid">
          <div class="guide-item">
            <b>拖入文件</b>
            <p>把文件或文件夹拖到胶囊上，自动检测并屏蔽敏感信息。产物写入设置的文件根目录，原文件不会被改动。</p>
          </div>
          <div class="guide-item">
            <b>展开面板</b>
            <p>左键点击胶囊打开面板，可查看记录、快速查找、文本恢复、调整外观与设置。按住胶囊可沿屏幕顶部拖动换位。</p>
          </div>
          <div class="guide-item">
            <b>胶囊操作</b>
            <p>右键胶囊收起为顶边线段，鼠标悬停线段可唤回；开启自动收起后，无操作超时也会收起。拖动可改变顶部位置。</p>
          </div>
          <div class="guide-item">
            <b>剪贴板还原</b>
            <p>复制含「〔类型·编码〕」的文本，胶囊会提示可还原；点击还原结果写回剪贴板。编码被改动后无法还原。</p>
          </div>
          <div class="guide-item">
            <b>面板页签</b>
            <p>概览导入文件与查看记录，快速查找按文件名定位，文本恢复粘贴编码还原，外观切换主题与尺寸，设置管理检测项与策略。</p>
          </div>
          <div class="guide-item">
            <b>屏蔽与还原</b>
            <p>文本默认保留残片并写入编码，可凭映射库还原；通用编码与 plain 产物不含编码。PDF / 图片经 OCR 涂黑后不可逆。</p>
          </div>
          <div class="guide-item">
            <b>检测范围</b>
            <p>手机号、身份证号、银行卡号、邮箱、姓名、地址等 15 类信息可单独开关；社交账号默认关闭。性别、年龄、生日、民族依法不屏蔽。</p>
          </div>
          <div class="guide-item">
            <b>安全边界</b>
            <p>解析、判定、映射与遮盖均在本机完成；映射库由 Windows DPAPI 加密。单文件 ≥20MB 或单批 ≥200 个受支持文件会跳过，系统锁文件不处理。</p>
          </div>
          <div class="guide-item">
            <b>多窗口同步</b>
            <p>胶囊、面板与工作室共用同一份设置、检测规则和映射库。任一处调整屏蔽方式或检测项，其他窗口立即同步。</p>
          </div>
          <div class="guide-item">
            <b>托盘联动</b>
            <p>托盘可显示/隐藏工作室、启用灵屿岛、显隐胶囊、位置复位、快速查找、开机自启与退出；左键点击托盘图标直接打开工作室。</p>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.island-page {
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  padding: 24px 28px 48px;
  background: var(--bg);
}
.island-inner { max-width: 1160px; margin: 0 auto; }

.island-bar {
  display: flex; align-items: center; justify-content: space-between;
  padding: 16px 20px; border: 1px solid var(--border); border-radius: 12px;
  background: linear-gradient(120deg, #fff, #f4f9fc);
}
.island-title { display: flex; align-items: center; gap: 10px; }
.island-icon {
  width: 32px; height: 32px; border-radius: 9px; display: grid; place-items: center;
  background: var(--accent); color: #fff;
}
.island-title h1 { margin: 0; font-size: 16px; font-weight: 600; }
.island-state {
  padding: 3px 9px; border-radius: 10px; font-size: 11px;
  color: #237a50; background: #eaf6ef;
}
.island-state.off { color: #8a6d1f; background: #fbf4e2; }
.island-switch-wrap { display: flex; align-items: center; gap: 10px; font-size: 12px; color: #536174; }
.island-switch {
  width: 38px; height: 21px; padding: 2px; border: none; border-radius: 11px;
  background: #c7d0dc; transition: background .16s;
}
.island-switch.on { background: var(--accent); }
.island-knob {
  display: block; width: 17px; height: 17px; border-radius: 50%;
  background: #fff; box-shadow: 0 1px 3px rgba(15, 23, 42, .22);
  transition: transform .16s;
}
.island-switch.on .island-knob { transform: translateX(17px); }
/* 始终显示当前状态：既没有空白行，也不会因提示出现/消失推动下方卡片 */
.island-status {
  margin: 12px 0 0; padding: 8px 12px; border-radius: 7px;
  background: #eaf6ef; color: #237a50; font-size: 12px;
  box-sizing: border-box; min-height: 33px; line-height: 17px;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}

.island-card {
  margin-top: 14px; padding: 16px 18px;
  border: 1px solid var(--border); border-radius: 11px; background: #fff;
}
.card-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.card-head h2 { margin: 0; font-size: 14px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px; }
.card-tools { display: flex; align-items: center; gap: 8px; }
.counter { margin-right: 4px; color: var(--muted); font-size: 11px; }
.island-btn {
  display: inline-flex; align-items: center; gap: 5px; white-space: nowrap;
  padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px;
  background: #fff; color: #475569; font-size: 11px;
}
.island-btn:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.island-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.island-btn.primary:hover:not(:disabled) { background: #2c5f82; color: #fff; }

.guide-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 22px; }
.guide-item b { display: block; margin-bottom: 4px; font-size: 12px; color: #334155; }
.guide-item p { margin: 0; font-size: 12px; line-height: 1.65; color: #64748b; }

.idle-textarea {
  width: 100%; min-height: 260px; resize: vertical;
  padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px;
  font: inherit; font-size: 12px; line-height: 1.9; color: #334155; background: #fafcfe;
}
.idle-textarea:focus { outline: none; border-color: var(--accent); background: #fff; }
</style>
