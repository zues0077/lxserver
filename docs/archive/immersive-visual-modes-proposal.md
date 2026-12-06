> 📦 历史归档：本文来自已删除的 `explore/immersive-visual-modes` 分支，是实施前的探讨稿；所述方案部分已落地、部分已被现实取代，仅供追溯，不代表当前状态。

# 沉浸歌词 · 未实现可视化模式可行方案

> 分支：`explore/immersive-visual-modes`　日期：2026-12-04　性质：探讨文档，**未改任何运行代码、未碰生产**
>
> 背景：生产已上线 5 种沉浸模式（流光/云阶/倾诉/浮名/静止，hash `3c94010`）。本文回答剩下 13 种 Folia 模式"能不能做、怎么做、值不值得做"。

## 〇、一句话结论

13 种里**没有一种值得照搬原版**（全是 Pixi/WebGL/shader + 整首分镜编译，单种 15+ 人天）。但用 canvas 2D / CSS 做"神似简化版"的话：
- **推荐下一批做 4 种**：时计、商籁、心象、回环（还原度高、成本低、手机友好）；
- **可选 2 种**：绘光（性能最省的花火替代）、花火（视觉冲击最强）、莫奈（用现成封面出海报）；
- **明确不做 6 种**：町景、雾笺、隐喻（简化后失去灵魂）、群唱（投入产出比最低）、凝彩/镜台（形似但贵，定位尴尬）。

全程遵守一条硬约束：**手机上不碰 Web Audio（保原生后台播放），用现有伪律动 `getBands()` 驱动**；不引入 three.js/Pixi 大库。

---

## 一、技术底座与硬约束（必须先读）

1. **部署源以 `E:\AI\lx-music\repo` 为准**。Dockerfile `COPY . .` + `mv public -t build-output`（`Dockerfile:5,17`），生产容器已核实含 `immersive_modes.js`。本地 `E:\AI\lx-music\lxserver` 是无沉浸代码的旧副本，**不是部署源**，不要据它判断功能缺失。
2. **无构建步骤，纯静态脚本**。前端靠 `index.html:6840-6883` 顺序加载 `<script>`；Tailwind 也是本地 JS。新库只能本地 UMD + `<script>` + 加入 `sw.js` precache，但现有需求 2D+CSS 已够，**不建议引 three.js/Pixi**（体积 10-30 倍、阻塞首屏、手机流量/GPU 争抢）。
3. **手机拿不到真实频谱**：`visualizer.js:54-60`、`sound-effects.js:79-85` 主动跳过 Web Audio（保后台播放与音调）。服务端也无频谱接口（只有歌词 `/api/music/lyric`）。**伪律动 `getBands()`（`immersive_modes.js:44-65`，6 路 sin + 120BPM 包络）是当前唯一现实的音频驱动**，文案要叫"氛围律动"，不能宣称"音游级同步"。
4. **性能红线**：单 rAF（现 `lyricLoop`+`geoLoop` 两条，新增特效应合并）、逻辑/绘制 30fps、DPR≤2（`immersive_lyric.js:277`）、canvas 图元 ≤40-60、`document.hidden`/详情页隐藏/`mode.bg===false` 时停绘、`prefers-reduced-motion` 或低端自动降级到 `still`、与 `DynamicBackground` 粒子背景互斥（避免两张全屏 canvas 叠加）。
5. **复用现成内核**：DOM 槽位 + 逐字三态（`immersive_lyric.js:164-224`）、canvas 几何背景及其 resize/DPR/主题色监听（`:252-342,417-431`）、伪律动 CSS 变量 `--im-bass/mid/vocal/beat`（`:236-245`）、模式注册表 `MODES`（`immersive_modes.js:16-22`）、设置项 `immersiveVisual`（照 `playerBackground` 走 settings 同步）。

---

## 二、逐个模式评估（13 种）

### A. 推荐做（还原度高 / 成本低 / 手机友好）

#### 1. 时计 pendolo —— 还原度最高（7-8 成），风险最低
- **视觉灵魂**：左侧精密齿轮机芯 + 右侧歌词，齿轮/摆轮随音乐摆动。
- **关键发现**：Folia **自带只读 Canvas2D 实现** `pendolo/pendoloClockworkDraw2d.ts:8-9,172-176`（齿轮梯形齿、辐条轮、游丝、宝石轴承均有现成 2D 画法）。这是 9 个 WebGL 模式里唯一有官方 2D 路径的。
- **简化做法**：把 `drawGearTeeth/drawSpokedWheel/drawHairspring/drawJewel`（`:11-170`）用原生 canvas 2D 重写；播放时间驱动擒纵角，`--im-bass` 驱动摆轮；右侧歌词复用 DOM 槽位。
- **成本**：200-300 行，风险低。

#### 2. 商籁 sonnet —— 成本最低（~100-180 行，多为 CSS）
- **视觉灵魂**：海报式排版（hero 大字 + 主/副/虚词角色，`sonnetTypographyRoles.ts:4-21`）+ 非对称画框角标（`sonnetFrameOverlay.ts:4-59`）+ 镜头缓推。
- **简化做法**：几乎纯 CSS。当前行按词切分给首词/长词加 `hero` 类（`font-size:1.8em;font-weight:900`）；行容器 `transform:scale/translate` 缓推；画框用 4 个绝对定位 div/伪元素画角标、十字、✦。无需 canvas。
- **还原度**：6-7 成（丢掉 MG 线稿、故障滤镜）。手机非常适合，开销极低。

#### 3. 心象 cadenza —— 性价比最高（~100-160 行，零频谱依赖）
- **视觉灵魂**：字符散落成云 + 焦点字被光圈套住（`cadenzaEnvelopes.ts:35-291`、`cadenzaPlacements.ts:53-360`）。
- **关键发现**：绘制循环**完全不用 audioBands**（仅 `:68,:514` 透传），唯一音频用法 `:295` `energy=audioPower/255` 做轻微漂移——设固定 0.5 都几乎看不出。
- **简化做法**：现有 `seeded()` 错落内核直接用；当前行取中部最长词加 `.im-hero` 放大 1.3-1.46 倍；`--im-vocal/--im-beat` 做轻微 scale/blur 脉冲。
- **还原度**：接近原版观感骨架，手机友好。

#### 4. 回环 claddagh —— 视觉签名强（~150-220 行）
- **视觉灵魂**：倾斜椭圆轨道上环绕歌词，随音频呼吸（8 成来自椭圆环排布 `claddaghLayout.ts:8-89` + `CladdaghRingLine.tsx:330-429`，与音频无关）。
- **关键发现**：audioBands 只取 bass/vocal 各过 useSpring（`:68-75`），做"随低频呼吸/变亮"——`getBands().bass/255` 完全够用。
- **简化做法**：MODES 加 `claddagh`；`fillSlot` 按字素索引算椭圆角度写 `--wx/--wy/--wr`；CSS `.im-mode-claddagh` 做椭圆容器 + 行 180° 翻转过渡；`--im-bass` 微调环半径/光晕。
- **还原度**：7-8 成。

### B. 可选（有取舍）

#### 5. 绘光 lumiere —— 性能最省的"炫"（~150-250 行）
- **视觉灵魂**：体积光束（丁达尔）+ 烟雾，字按光束明暗点亮（`lumiere/light/lightFieldShader.ts`）。
- **简化做法**：全屏 canvas 画 3-6 束梯形渐变光（`createLinearGradient` + `globalCompositeOperation='lighter'`），低分辨率离屏 canvas 画烟雾团平移；字高亮复用 `--im-*`。渐变可缓存，每帧只平移/调透明度。
- **还原度**：5-6 成；手机性能友好。**若只加一种"炫"特效，选它最稳。**

#### 6. 花火 hanabi —— 视觉冲击最强（~250-400 行）
- **视觉灵魂**：色块字 + "一发升空尾迹、顶上开花"的日式 PV 排版（`hanabi/catalog.ts:36-47`）。烟花是精灵池 + 闭式解（`mg/fireworks.ts:6-10,86-114`），好移植。
- **简化做法**：一张全屏 canvas 只画烟花（粒子按 `角度+初速×t、重力×t²` 闭式求位、`lighter` 叠辉光、`lineTo`+衰减画尾迹），`getBands().beat` 触发额外小烟花；歌词仍用 DOM 槽位 + 当前行色块背景。
- **还原度**：6-7 成；手机可跑但需粒子上限（≤150、DPR≤2）。

#### 7. 莫奈 monet —— 用现成封面出海报（~200-300 行）
- **视觉灵魂**：斜体作者名 + 竖线 + 双行大标题 + 歌词轨 + 右侧圆角封面 + 底部胶囊描述（`VisualizerMonet.tsx:217-388`）。
- **关键发现**：不需要上传链路——用 `window.currentPlayingSong` 的封面 URL 当肖像（`immersive_lyric.js:158-161` 已在用），`cover_color.js` 取主题色；音条用 5 段 bands 插值 fallback（`AudioOverlay.tsx:235-251`），raw spectrum 非必需。
- **还原度**：海报感神似；上传/IDB 可完全不做（要做的话 +80-120 行）。

### C. 明确不做（或降级到极简）

| 模式 | 不做的理由 |
|---|---|
| 町景 machi | 3D 微缩街景的空间感是灵魂，2D 立面做不到神似（2-3 成），做了像"带雨的歌词卡" |
| 雾笺 nebbia | 真笔顺逐笔write是灵魂，缺笔顺数据会变成"雾上划线"（3-4 成），且逐帧擦除 canvas 手机成本高 |
| 隐喻 metaphor | 融球流场+半调显影的质感丢尽，2D 实现（`ctx.filter='blur'`）仍贵且不像（3-4 成） |
| 群唱 cappella | 消息编排+气泡+头像 230-340 行，观感收益最低；若要做只做"两方对话+emoji"极简版（~150 行） |
| 凝彩 tempera | 网点+反色可做（`mix-blend-mode:difference`）但丢 121 种构图，定位"形似近似款"尴尬 |
| 镜台 diorama | 2D 伪透视可做"歌词隧道"（3-4 成），但三维走廊/点云编队/运镜全丢 |

---

## 三、推荐分期计划

### 第二批（推荐，4 种，约 5-8 人天）
| 顺序 | 模式 | 成本 | 理由 |
|---|---|---|---|
| 1 | 心象 cadenza | ~100-160 行 | 零频谱依赖、现有内核几乎直接可用，最快见效 |
| 2 | 商籁 sonnet | ~100-180 行 | 纯 CSS、成本最低，排版+画框辨识度高 |
| 3 | 时计 pendolo | ~200-300 行 | 有官方 2D 画法可照搬，还原度最高 |
| 4 | 回环 claddagh | ~150-220 行 | 椭圆环视觉签名强，伪律动够用 |

四种都只改 `immersive_modes.js`（注册）、`immersive_lyric.js`（布局规则）、`app.css`（`.im-mode-*`）、`index.html`（下拉选项）+ `app.js`（无需改，settings 通用）。**共用内核、不动服务端、手机全部可用。**

### 第三批（可选，看第二批反馈，约 6-10 人天）
绘光 lumiere（性能最省的炫）→ 花火 hanabi（视觉冲击）→ 莫奈 monet（海报）。每种都是canvas 2D 新绘制路径，建议单独提交、单独验证性能后再上下一种。

### 不做清单（除非用户明确要求，且接受"形似不像"）
町景、雾笺、隐喻、群唱、凝彩、镜台——理由见第二节 C。

---

## 四、每种模式的落地模板（以第二批为例）

所有新模式遵循同一套落点，改动高度可复制：

1. **`immersive_modes.js`**：`MODES` 加一条 `id: { label, rows:{desktop,mobile}, bg, beat, desc }`。
2. **`immersive_lyric.js`**：
   - 需要特殊逐字布局的（回环/心象），在 `fillSlot`（`:95-156`）按模式写 `--wx/--wy/--wr`；
   - 需要 canvas 绘制的（时计），在 `geoLoop`（`:323-341`）按 `mode.id` 加一个 draw 分支，复用 `resizeGeo()`/`stop()`；
   - 主题色/伪律动继续用 `--im-accent`/`--im-bass` 等变量。
3. **`app.css`**：加 `.im-mode-<id>` 布局/动画类（放在 `:1559` 模式区），遵循 `will-change` 节制、`prefers-reduced-motion` 降级。
4. **`index.html`**：设置下拉（`:3116` 附近）加一个 `<option value="<id>">`。
5. **验证**：JS 语法 → tsc → 全量单测 → **浏览器预览页逐个模式截图**（桌面 + 手机视口）→ 重算 buildHash → 提交 push → 发测试镜像 → 测试容器验收 → 用户确认后才切生产。

---

## 五、风险与对策

| 风险 | 对策 |
|---|---|
| 手机掉帧（DOM 逐字 + canvas + 伪律动叠加） | 单 rAF + 30fps、DPR≤2、图元≤60、`still` 自动降级、与 DynamicBackground 互斥 |
| 伪律动"假同步"观感受限 | 文案统一叫"氛围律动"；固定 120BPM 可选按歌曲元数据改进；不承诺踩拍 |
| 逐字歌词被词级错落弄乱（已修复） | 保持 `im-char` 机制（逐字不歪），新模式若要做词组错落需先判断 `perChar` |
| 模式名/文案与 Folia 版权 | 用中文模式名（心象/商籁/时计/回环等），不照搬 Folia 的图标/字体资源 |
| 部署不同步 | 以 repo 为唯一源（Dockerfile 证实），忽略 `E:\AI\lx-music\lxserver` 旧副本 |

---

## 六、结论

- **能做的**：第二批 4 种（心象/商籁/时计/回环）用 canvas 2D + CSS 即可神似，手机全可用，共用现有内核，约 5-8 人天。
- **可考虑的**：第三批 3 种（绘光/花火/莫奈），视觉更炫但成本/perf 更高，逐个验证后再上。
- **不建议的**：6 种 WebGL 大模式，简化后要么不像、要么不便宜，投入产出比低。
- **铁律不变**：手机不碰 Web Audio、不引大库、单 rAF 30fps、低端降级 `still`；任何改动先发测试版，切生产/合 main/发正式版单独等用户点头。

> 本文为探讨产物，不含任何运行代码改动。若用户批准第二批，另开实施分支按第四节模板落地。
