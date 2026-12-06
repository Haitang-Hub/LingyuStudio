<script setup lang="ts">
import './panel.css'
</script>

<template>
<div class="panel" data-ui>
    <!-- 自定义背景层（islandbg:// 协议；无背景时不显示） -->
    <div class="panel-bg" id="panelBg" aria-hidden="true"></div>
    <div class="panel-glow" aria-hidden="true"></div>
    <header class="titlebar">
      <span class="mark" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22">
          <rect x="2" y="8" width="20" height="8" rx="4" fill="var(--accent)" opacity="0.9"/>
          <circle cx="7.5" cy="12" r="1.8" fill="#fff"/>
          <rect x="11" y="10.6" width="6" height="2.8" rx="1.4" fill="#fff" opacity="0.75"/>
        </svg>
      </span>
      <h1>灵屿岛</h1>
      <span class="vault-chip" id="vaultChip" aria-label="屏蔽映射库状态">—</span>
      <span class="spacer"></span>
      <button class="icon-btn" id="closeBtn" aria-label="收起面板（Esc）">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
        </svg>
      </button>
    </header>

    <nav class="tabs" role="tablist" aria-label="功能导航">
      <button class="tab is-active" data-tab="home" role="tab" aria-selected="true">概览</button>
      <button class="tab" data-tab="search" role="tab" aria-selected="false">快速查找</button>
      <button class="tab" data-tab="restore" role="tab" aria-selected="false">文本恢复</button>
      <button class="tab" data-tab="appearance" role="tab" aria-selected="false">外观</button>
      <button class="tab" data-tab="settings" role="tab" aria-selected="false">设置</button>
    </nav>

    <!-- 概览 -->
    <section class="view is-active" id="view-home">
      <div class="dropzone" id="dropzone" tabindex="0" aria-label="点击选择文件 自动屏蔽或还原">
        <svg viewBox="0 0 40 40" width="34" height="34" aria-hidden="true">
          <path d="M5 13a2 2 0 0 1 2-2h8l2.5 3H33a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V13z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
          <path d="M20 17v8m0 0l-3-3m3 3l3-3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
        <p class="dz-title">选择文件 自动屏蔽或还原</p>
        <p class="dz-sub">屏蔽后统一生成「文件名_屏蔽」副本，还原后生成「文件名_还原」副本；PDF / 图片为不可逆遮盖（涂黑且不支持还原，图片用 OCR 识别文字）。根目录只保留结果，原位置的文件不会被改动。</p>
        <button class="btn btn-ghost" id="pickBtn">选择文件…</button>
      </div>

      <div class="root-row" id="rootRow">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" class="root-ico">
          <path d="M1.5 4a1.5 1.5 0 0 1 1.5-1.5h3l1.5 2h6A1.5 1.5 0 0 1 15 6v6a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 2 12V4z" fill="none" stroke="currentColor" stroke-width="1.4"/>
        </svg>
        <span class="root-label">根目录</span>
        <span class="root-path" id="rootPath">未配置</span>
        <span class="root-count" id="rootCount"></span>
        <button class="btn btn-mini" id="rootBtn">更改</button>
      </div>

      <div class="list-head">
        <h2>最近屏蔽</h2>
        <span class="list-total" id="histTotal"></span>
        <span class="spacer"></span>
        <button class="btn-mini ghost-btn" id="histClearBtn" hidden>清空</button>
      </div>
      <ul class="hist-list" id="histList"></ul>
      <div class="empty" id="histEmpty" hidden>
        <p>还没有屏蔽记录</p>
        <p class="empty-sub">把文件拖到屏幕顶部的灵动岛胶囊上，或拖到这里</p>
      </div>
    </section>

    <!-- 快速查找 -->
    <section class="view" id="view-search">
      <div class="search-row">
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" class="search-ico">
          <circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" stroke-width="1.5"/>
          <path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
        </svg>
        <input id="searchInput" type="text" placeholder="查找根目录下的文件…" aria-label="查找文件" />
        <button class="btn btn-mini" id="rescanBtn">重建索引</button>
      </div>
      <div class="chips" id="catChips" role="tablist" aria-label="文件类别筛选"></div>
      <p class="search-meta" id="searchMeta">输入文件名即可快速定位</p>
      <ul class="search-list" id="searchList"></ul>
      <div class="empty" id="searchEmpty" hidden>
        <p>没有匹配的文件</p>
        <p class="empty-sub">试试更短的关键词，或在设置中检查根目录</p>
      </div>
      <footer class="hint" id="searchHint">回车打开 · Shift+回车 定位 · ↑↓ 选择 · 类别栏 ←→ 切换</footer>
    </section>

    <!-- 文本恢复 -->
    <section class="view" id="view-restore">
      <p class="restore-note">粘贴带〔编码〕的文本，实时还原真实内容。编码未改动即可还原——从文件里复制出来的也一样。</p>
      <div class="restore-field">
        <div class="field-label">粘贴的原文</div>
        <textarea id="restoreInput" rows="5" placeholder="例如：138****5678〔手机号·a3f2b1〕" aria-label="粘贴屏蔽文本"></textarea>
      </div>
      <div class="restore-field" id="restoreResultField" hidden>
        <div class="field-label">还原结果</div>
        <div class="restore-out" id="restoreOut"></div>
        <p class="restore-warn" id="restoreWarn" hidden></p>
      </div>
      <p class="restore-empty" id="restoreEmpty" hidden>未检测到〔编码〕——这段文字没有可还原的内容，上方原文即实际内容。</p>
      <div class="restore-actions">
        <button class="btn btn-primary" id="copyRestoreBtn" disabled>复制还原结果</button>
        <button class="btn btn-ghost" id="clearRestoreBtn">清空</button>
      </div>
    </section>

    <!-- 外观 -->
    <section class="view" id="view-appearance">
      <div class="appear-note">
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path d="M8 1.7c2.6 3 4.2 5.2 4.2 7.1A4.2 4.2 0 0 1 8 13a4.2 4.2 0 0 1-4.2-4.2c0-1.9 1.6-4.1 4.2-7.1z"
                fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/>
          <path d="M6.3 8.8c.2 1.1 1 1.7 2 1.8" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>
        </svg>
        <p><b>文字始终清晰。</b>内容落在半透明衬底上，背景先进过模糊再透出，怎么调都只改变观感，不影响识别与阅读。</p>
      </div>

      <div class="sec">
        <div class="sec-head">
          <h2>主题</h2>
          <span class="sec-hint">深色 4 · 浅色 4</span>
        </div>
        <div class="theme-grid" id="themeGrid" role="radiogroup" aria-label="界面主题"></div>
      </div>

      <div class="sec">
        <div class="sec-head">
          <h2>强调色</h2>
          <span class="sec-hint">按钮 · 高亮 · 状态点</span>
        </div>
        <div class="accent-row" id="accentRow" role="radiogroup" aria-label="强调色"></div>
        <p class="setting-desc">「跟随主题」由当前主题决定；手动选择后，按钮上的文字会自动取黑或白，任何颜色都保持清晰。</p>
      </div>

      <div class="sec">
        <div class="sec-head">
          <h2>面板</h2>
          <span class="sec-hint">不透明度 · 圆角 · 字体 · 磨砂</span>
        </div>
        <div class="ctl-row">
          <label class="ctl-label" for="alphaSlider">不透明度</label>
          <input type="range" id="alphaSlider" min="55" max="100" step="1" value="97" aria-label="背景、面板、按钮与灵动岛的不透明度" />
          <span class="ctl-val" id="alphaVal">97%</span>
        </div>
        <div class="ctl-row">
          <label class="ctl-label" for="radiusSlider">面板圆角</label>
          <input type="range" id="radiusSlider" min="10" max="25" step="1" value="18" aria-label="面板圆角" />
          <span class="ctl-val" id="radiusVal">18px</span>
        </div>
        <div class="ctl-row">
          <span class="ctl-label" id="fontLabel">字体大小</span>
          <div class="seg-group appearance-seg" id="fontSeg" role="radiogroup" aria-label="面板内文字的缩放比例">
            <button class="seg" data-v="0.9" role="radio" aria-checked="false">小</button>
            <button class="seg is-active" data-v="1" role="radio" aria-checked="true">标准</button>
            <button class="seg" data-v="1.15" role="radio" aria-checked="false">大</button>
            <button class="seg" data-v="1.3" role="radio" aria-checked="false">特大</button>
          </div>
        </div>
        <div class="seg-group appearance-seg" id="glassSeg" role="radiogroup" aria-label="磨砂质感">
          <button class="seg is-active" data-v="off" role="radio" aria-checked="true">实色</button>
          <button class="seg" data-v="auto" role="radio" aria-checked="false">轻磨砂</button>
          <button class="seg" data-v="on" role="radio" aria-checked="false">强磨砂</button>
        </div>
        <p class="setting-desc" id="glassDesc">磨砂让外框与背景更通透；内容片另有衬底，文字不会跟着变淡。</p>
      </div>

      <div class="sec">
        <div class="sec-head">
          <h2>背景</h2>
          <span class="sec-hint">图片或视频</span>
        </div>
        <div class="seg-group appearance-seg" id="bgSeg" role="radiogroup" aria-label="背景类型">
          <button class="seg is-active" data-v="none" role="radio" aria-checked="true">无</button>
          <button class="seg" data-v="image" role="radio" aria-checked="false">图片</button>
          <button class="seg" data-v="video" role="radio" aria-checked="false">视频</button>
        </div>
        <div class="bg-actions">
          <span class="bg-thumb" id="bgThumb" hidden aria-hidden="true"></span>
          <button class="btn btn-mini" id="bgPickBtn" disabled>选择文件…</button>
          <button class="btn btn-mini" id="bgClearBtn" disabled>清除背景</button>
          <span class="bg-file-note" id="bgFileNote"></span>
        </div>
        <p class="setting-desc" id="bgDesc">图片 ≤10MB，视频 ≤20MB（mp4/webm，静音循环播放）。背景文件仅存本机，面板隐藏时视频自动暂停。</p>
      </div>

      <div class="sec">
        <div class="sec-head">
          <h2>窗口尺寸</h2>
          <span class="sec-hint">宽高独立</span>
        </div>
        <div class="ctl-row">
          <label class="ctl-label" for="panelWSlider">面板宽度</label>
          <input type="range" id="panelWSlider" min="360" max="1040" step="10" value="560" />
          <span class="ctl-val" id="panelWVal">560 px</span>
        </div>
        <div class="ctl-row">
          <label class="ctl-label" for="panelHSlider">面板高度</label>
          <input type="range" id="panelHSlider" min="360" max="1000" step="10" value="700" />
          <span class="ctl-val" id="panelHVal">700 px</span>
        </div>
        <div class="preset-row" id="panelPresets">
          <button class="preset" data-w="470" data-h="820">细长 470×820</button>
          <button class="preset" data-w="560" data-h="700">标准 560×700</button>
          <button class="preset" data-w="820" data-h="620">宽扁 820×620</button>
        </div>
        <p class="setting-desc">拉窄拉高是「细长」（长列表更省地方），拉宽压低是「宽扁」（表格与并排文本更好读）。实际尺寸始终钳制在屏幕可见范围内。</p>
      </div>

      <div class="sec">
        <div class="sec-head">
          <h2>动效</h2>
          <span class="sec-hint">水滴 · 回弹 · 光晕</span>
        </div>
        <div class="switch-row">
          <div>
            <div class="sw-label">界面动效</div>
            <div class="sw-desc">开启：按钮水滴、按下回弹、光标光晕。关闭：无动画。</div>
          </div>
          <div class="switch" id="motionSwitch" role="switch" aria-checked="true" tabindex="0" aria-label="界面动效"></div>
        </div>
      </div>
    </section>

    <!-- 设置 -->
    <section class="view" id="view-settings">
      <div class="sec">
        <h2>文件根目录</h2>
        <div class="setting-row">
          <span class="setting-path" id="settingRoot">未配置</span>
          <button class="btn btn-mini" id="settingRootBtn">选择文件夹</button>
        </div>
        <p class="setting-desc" id="indexDesc">配置后可在「快速查找」中秒搜根目录下的所有文件。</p>
      </div>

      <div class="sec">
        <h2>导入方式</h2>
        <div class="seg-group" id="importSeg" role="radiogroup" aria-label="导入方式">
          <button class="seg is-active" data-v="keep" role="radio" aria-checked="true">保留原文件</button>
          <button class="seg" data-v="discard" role="radio" aria-checked="false">移入回收站</button>
        </div>
        <p class="setting-desc">直接读取拖入或选择的文件，只在根目录生成「_屏蔽」或「_还原」结果，不会复制原文件；原位置的文件不会被改动。PDF 与图片虽同样生成「_屏蔽」产物，但为不可逆遮盖，不支持还原。选择「移入回收站」时，处理完成后会把根目录外的原位置文件移入系统回收站，可随时找回。</p>
      </div>

      <div class="sec">
        <h2>同名文件</h2>
        <div class="seg-group" id="conflictSeg" role="radiogroup" aria-label="同名文件处理方式">
          <button class="seg is-active" data-v="keep" role="radio" aria-checked="true">保留两份</button>
          <button class="seg" data-v="overwrite" role="radio" aria-checked="false">覆盖同名</button>
        </div>
        <p class="setting-desc">结果文件与根目录中已有结果<b>同名</b>时：「保留两份」会自动加序号（如「_屏蔽_02」），旧结果不动；「覆盖同名」会直接更新那份结果文件。还原产物再次屏蔽会归回原名（「A_还原」→「A_屏蔽」），不会堆成「A_还原_屏蔽」。原位置的文件不受影响。</p>
      </div>

      <div class="sec">
        <h2>屏蔽方式</h2>
        <div class="seg-group" id="maskStyleSeg" role="radiogroup" aria-label="屏蔽方式">
          <button class="seg is-active" data-v="labeled" role="radio" aria-checked="true">类型编码</button>
          <button class="seg" data-v="generic" role="radio" aria-checked="false">通用编码</button>
          <button class="seg" data-v="plain" role="radio" aria-checked="false">仅已屏蔽</button>
        </div>
        <p class="setting-desc" id="maskStyleDesc"></p>
      </div>

      <div class="sec" id="detectSec">
        <div class="detect-head" id="detectHead" role="button" tabindex="0" aria-expanded="false">
          <h2>检测项</h2>
          <span class="detect-summary" id="detectSummary"></span>
          <span class="spacer"></span>
          <button class="btn btn-mini" id="detectToggleBtn" tabindex="-1">展开</button>
        </div>
        <div id="detectBody" hidden>
          <div id="toggleList" class="detect-grid"></div>
          <p class="policy-note">性别、年龄、出生日期等依法用于判断的信息不作为敏感信息，不会屏蔽。机构名称仅屏蔽带行政区划地名的（如 ××县人民检察院、××市××公司），不含地名的不屏蔽。</p>
        </div>
      </div>

      <div class="sec">
        <h2>行为</h2>
        <div id="behaviorList"></div>
        <div class="collapse-delay" id="collapseDelayRow">
          <label class="delay-label" for="collapseDelayInput">自动收起时间</label>
          <div class="delay-control">
            <input id="collapseDelayInput" type="number" min="5" max="3600" step="1" value="20"
                   inputmode="numeric" aria-label="自动收起时间（秒）" />
            <span class="delay-unit">秒</span>
            <span class="spacer"></span>
            <span class="delay-hint" id="collapseDelayHint">修改后立即生效</span>
          </div>
          <div class="delay-presets" id="collapseDelayPresets" aria-label="快捷时长">
            <button type="button" data-sec="20">20 秒</button>
            <button type="button" data-sec="30">30 秒</button>
            <button type="button" data-sec="60">1 分钟</button>
            <button type="button" data-sec="300">5 分钟</button>
            <button type="button" data-sec="600">10 分钟</button>
          </div>
        </div>
        <div class="ctl-row">
          <span class="ctl-label" id="pillPosLabel">灵动岛位置</span>
          <button type="button" class="btn" id="pillResetBtn">恢复默认位置</button>
        </div>
        <p class="setting-desc">按住灵动岛可左右拖动换位，始终吸附在屏幕顶部；恢复后回到顶部居中。</p>
      </div>

      <div class="sec">
        <h2>数据与还原</h2>
        <p class="setting-desc" id="vaultDesc">映射库仅存本机，已通过系统加密保护。</p>
        <div class="folder-row">
          <button class="btn btn-ghost" id="vaultFolderBtn">打开映射库文件夹</button>
          <span class="folder-note" id="vaultFolderPath"></span>
        </div>
        <div class="warning-note">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M8 1.5L15 13.5H1L8 1.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/>
            <path d="M8 6v3.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            <circle cx="8" cy="11.4" r="0.9" fill="currentColor"/>
          </svg>
          <p>映射库（vault 文件）保存着〔编码〕↔ 原文的对应关系，是还原屏蔽文件的<b>唯一钥匙</b>。修改、删除或损坏此文件夹中的文件后，已生成的屏蔽文件将<b>永远无法还原</b>。请勿手动编辑、移动或重命名其中任何文件。</p>
        </div>
      </div>

    </section>
  </div>

  <div class="toasts" id="toasts" aria-live="polite"></div>
  <div class="modal-mask" id="confirmMask" hidden>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="confirmTitle">
      <p class="modal-title" id="confirmTitle">确认操作</p>
      <p class="modal-text" id="confirmText"></p>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="confirmCancel">取消</button>
        <button class="btn btn-danger" id="confirmOk">确定</button>
      </div>
    </div>
  </div>
</template>

<style>
/* Vue 挂载宿主：让 #app 在布局中“消失”，使 .panel 仍像原 panel.html 一样
   直接成为 body 的子元素，保证原有 height:100%、body 留白等规则不变。 */
#app {
  display: contents;
}
</style>
