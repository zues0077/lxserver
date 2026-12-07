> 📦 开发文档：面向维护者，说明「如何新增一个沉浸歌词模式」。本文描述当前 main 沉浸线的运行机制，不含历史方案；历史探讨见同目录的 `immersive-all-13-modes-plan.md` / `immersive-visual-modes-proposal.md`。

# 沉浸歌词 · 新增模式开发指南

新增一个沉浸模式**只需改 3 个运行文件 + 可选 1 个脚本**，不碰渲染内核、不碰 app.js 的常规列表：

| # | 文件 | 改什么 |
|---|------|--------|
| 1 | `public/music/js/immersive_modes.js` | 在 `MODES` 里注册一条元数据 |
| 2 | `public/music/css/app.css` | 加一段 `.im-mode-<id>` 样式（排版/光效） |
| 3 | `public/music/index.html` | 设置下拉 `setting-immersive-visual` 加一个 `<option>` |
| 4（可选，仅 canvas 特效模式） | `public/music/js/immersive_fx_<id>.js` + `index.html` 的 `<script>` 顺序 | 纯 CSS 模式不需要 |

> 模式选择存 `window.settings.immersiveVisual`（随账号设置持久化/多端同步），localStorage key `lx_immersive_lyric` 只存开关，不存具体模式——**不要改这两个 key**。

---

## 1. 注册模式（immersive_modes.js）

`MODES` 每条字段（源码 `immersive_modes.js:16` 附近也有同样注释）：

```js
minimal: {
  id: 'minimal',                             // 唯一键 = CSS 类 .im-mode-minimal = option value
  label: '极简',                              // 中文名，简短
  rows: { desktop: 7, mobile: 5 },           // 舞台同时可见行数，跨手机/桌面断点会重建槽位
  bg: false,                                 // 是否显示几何漂浮背景 canvas；纯排版设 false 省电
  beat: false,                               // 是否驱动频段律动；静止类设 false
  desc: '对齐 lx-music 官方播放详情歌词',       // 设置说明
},
```

- `getMode()` / `rows(isNarrow)` 由注册表统一提供，渲染层只读它们，新增模式自动生效。
- `bg` 只控制背景 canvas 显隐；`beat=false` 时频段 CSS 变量停在默认值，最省。

## 2. 写样式（app.css）

在 `app.css` 的沉浸模式段（`.im-mode-still` 之后、移动端微调之前）加 CSS。可直接复用的现成变量：

| 变量 | 来源 | 含义 / 范围 |
|------|------|-------------|
| `--im-bass / --im-lowmid / --im-mid / --im-vocal / --im-treble / --im-power` | 批次1·真频谱/伪律动 | 0~1 的频段能量，约 30fps 写入 |
| `--im-beat` | 批次1 | 0~1 节拍脉冲 |
| `--im-chorus` | 批次2 | 当前行是否副歌：`1` / `0` |
| `--word-progress` | 批次1 | 每个字的扫光进度 `0%~100%` |
| `--im-accent` | 主题取色 | 强调色（默认 `#fbbf24`） |
| `--im-level` | 渲染层 | 当前行距中心的层级 0~4 |

现成行/词状态类：`.im-line.is-current / .is-near / .is-far / .is-chorus`；`.im-word[data-state="waiting|active|passed"]`；词级 `.im-char`（中文逐字）。

样板（纯 CSS 模式，只动颜色/发光/缩放/透明度）：

```css
.im-mode-<id> { justify-content: center; }
.im-mode-<id> .im-line.is-current {
    scale: calc(1 + var(--im-bass, 0) * 0.02 + var(--im-chorus, 0) * 0.03);
    text-shadow: 0 0 30px color-mix(in srgb, var(--im-accent, #fbbf24) 45%, transparent);
}
.im-mode-<id> .im-line:not(.is-current) { opacity: 0.32; }
```

## 3. 加下拉选项（index.html）

`index.html` 的 `setting-immersive-visual`（约 `:3129`）加：

```html
<option value="<id>">中文名 · 一句话说明（意象简化版）</option>
```

`value` 必须与 MODES 的 `id` 完全一致，否则选不中。

## 4. 必守铁律（违反会破坏已有能力）

1. **逐字零位移**：中文逐字（`.im-char`）只能改发光/颜色/透明度/scale，**绝不能进 `translate` / `rotate` / `transform` 的位移**，否则字会乱位。词组散点/旋转只准作用于非逐字歌词。
2. **`prefers-reduced-motion` 压制**：新模式加的动画/辉光/呼吸，必须在 `app.css` 的 `@media (prefers-reduced-motion: reduce)` 段（约 `:1716`）里取消——参照现有 `.im-mode-minimal` 的压制写法。
3. **不新增 Web Audio**：绝不为视觉效果调 `createMediaElementSource` / `createAnalyser` / `connect()` 或改 analyser 参数（P-1471 无声红线）。频段数据只读复用现有 `__immersiveSpectrum`。
4. **手机降级**：手机无真频谱时 `__immersiveSpectrum.sample()` 返回 `null`，自动回退伪律动 `getBands()`——新模式不要假设一定有真频谱。
5. **短歌词安全**：歌词行数少于 `rows` 时槽位为空，CSS 要能容忍空行，不报错。
6. **意象简化版诚实标注**：形似不像的模式在 `desc` 和下拉文案里写明"意象简化版"，不承诺与原版一致。

## 5. 验证清单

- `node --check` 改动的 JS；`app.js` 若有改动须保持 LF（Python `open(...,'w')` 会写成 CRLF，须 `newline=''`）。
- 浏览器逐个模式验：渲染正确、`.im-mode-<id>` class 切换、逐字零位移、reduced-motion 压制、手机 UA 降级、无 console 报错。
- 回归：批次1 频谱/扫光、批次2 副歌标记、批次4 解析修复、批次5 hidden 停绘都不受影响。

---

> 当前已注册 6 种模式：`flow` 流光 / `cloud` 云阶 / `tilt` 倾诉 / `fume` 浮名 / `still` 静止 / `minimal` 极简（对齐 lx-music-desktop 官方播放详情歌词）。归档里"明确不做"的 6 种（町景/雾笺/隐喻/群唱/凝彩/镜台）不要复活；曾经的商籁/绘光/心象三模式因改为官方极简风后彼此几乎无差异，已合并为 `minimal`。
