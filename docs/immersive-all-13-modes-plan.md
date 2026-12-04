# 沉浸歌词 · 13 种模式全做实施总方案

> 分支：`explore/immersive-visual-modes`　日期：2026-12-05　性质：实施排期方案，**未改任何运行代码、未碰生产**
>
> 用户诉求：剩余 13 种模式全部做；并明确关心桌面/PC 端能否用真实频谱。本文给出三条技术路线的完整落地方案、共用前置改造、分期排期、验收与风险。

## 〇、先说清楚的三句话（大白话）

1. **13 种都能做、手机都能跑**。但只有 5 种能真正做到"接近原版"，另外 8 种因为原版靠 Pixi/WebGL/3D/真笔顺，我们只能用 canvas 2D+CSS 还原一个"意象壳"，**形似不像**——这点先讲明，免得做完落差大。
2. **桌面真频谱能做，而且安全**。不用新建音频链路，只在桌面已有的分析器上"读一眼"，手机自动退回伪律动，不破坏后台播放。约 70-100 行。
3. **要先做两件公共改造**（单 rAF + 行数判断 bug），否则 13 种越往后越容易出问题。

## 一、13 种模式分档与总量

| 档 | 模式 | 还原度 | 说明 |
|---|---|---|---|
| **A 接近原版** | 回环 claddagh、时计 pendolo、花火 hanabi | 中~高 | 上游是 DOM/自带 2D/闭式粒子，可较高还原 |
| **B 意象还原** | 心象 cadenza、绘光 lumiere、莫奈 monet | 低~中 | 抓核心意象，细节简化，观感成立 |
| **C 形似不像** | 商籁 sonnet、凝彩 tempera、群唱 cappella、镜台 diorama、隐喻 metaphor、雾笺 nebbia、町景 machi | 低 | 原版灵魂是分镜/3D/真笔顺/上传资源，2D 只剩外壳 |

**总代码量估算**：纯布局 4 种 ≈ 400-650 行；canvas 特效 7 种 ≈ 1090 行 + 单 rAF 改造；资源编排 2 种极简版 ≈ 530-830 行；桌面频谱 ≈ 70-100 行。**合计约 2000-2700 行，分 5 批落地。**

## 二、公共前置改造（必先做，所有模式受益）

1. **单 rAF 合并**（`immersive_lyric.js`）：把 `lyricLoop`（227-249）的歌词/频段写入并入 `geoLoop`（323-342），统一 30fps（`if(now-last<33){raf;return}`），`stop()` 只 cancel 一条。`document.hidden`+详情页隐藏时只 raf 不绘。这是 7 种 canvas 特效的地基——否则会变成 3 条 rAF 链，手机掉帧。
2. **修行数判断 bug**（`immersive_lyric.js:411`）：写死 `(isNarrow()?5:7)!==WINDOW`，改为 `modes().rows(isNarrow())!==WINDOW`。新模式 rows 多为 1/2/3，不修则跨手机/桌面断点失效。
3. **频谱可选注入**：模式注册表增 `spectrum` 开关；canvas draw 函数统一读 `window.__immersiveSpectrum || getBands()`，两种源归一化到 0-1 的 `{bass,mid,vocal,treble,beat}`。
4. **逐字保护铁律**：`immersive_lyric.js:117-121` 的 `perChar`/`wordScale=perChar?0:1`/`burst=0` 与 CSS `app.css:1522-1526` 的 `.im-char` 零位移，**任何模式不得删除**。除回环（规则椭圆弧、逐字重排也有序）外，其余模式的词级散点/旋转只准作用于词组歌词，中文逐字保持整齐 flex。

## 三、桌面真实频谱注入（专题 B，用户重点关心）

**做法**：在 `visualizer.js` 加一个只读采样器（约 60-90 行）——
- 数据来自它自己已有的 `audioAnalyser`（`fftSize=512`，Wave 不暴露可读 data，所以直接对 analyser 取数，不依赖 Wave）。
- 每 ~40ms 在 `isInitialized && analyser && !audio.paused && !document.hidden` 时 `getByteFrequencyData(buf)`（256 bins），映射：bass=avg(1..5)、lowMid=avg(6..10)、mid=avg(11..40)、vocal=avg(41..85)、treble=avg(86..160)、power=avg(all)；beat 用 bass 上升沿 + 250ms 去抖（比固定 120BPM 准）。
- 暴露 `window.__immersiveAudio = { isLive, getBands }`；`immersive_modes.js:44` 的 `getBands()` 开头加 3 行桥接：真频谱可用则用它，否则走原伪律动。**签名和所有调用点不变**（`immersive_lyric.js:238/334` 不用改）。

**必须遵守的风险约束**（来自混元记忆 P-1471 教训）：
- 判 DSP 图是否存在用 `soundEffects.hasGraph()`，**绝不能用 `getAnalyser()` 判空**——后者会在图未建成时返回共享 context，导致 `createMediaElementSource` 已执行但接不上 destination → 无声。
- **绝不为频谱新建 Web Audio / 调 `createMediaElementSource`**。只读现有 analyser；手机端 `visualizer.js:49-60` 跳过建图的路径保持不变。
- 用户关了可视化 → 无 analyser → 自动伪律动（在设置 tooltip `index.html:3125` 说明"手机/未开可视化为模拟律动，桌面开可视化后为真实频谱"）。
- 收益最大：流光/云阶/浮名（现有 beat 模式）、莫奈/群唱（新）、时计；静止与纯排版（商籁）无感，不为其建分析器。

## 四、三条路线逐模式落地要点

### 路线一：纯布局/DOM（4 种）—— 改 `immersive_modes.js` 注册 + `immersive_lyric.js:fillSlot` + `app.css:.im-mode-*` + `index.html` 下拉
- **回环 claddagh**（★优先，~125-200 行）：本模式对逐字开放坐标（`wordScale=1`），按字 index 算**均匀椭圆弧** `theta=(i/n)*2π`、深度 D、切线角 clamp ±38°，只在 fillSlot 算一次静态坐标、绝不逐帧重写；三态点亮沿用 CSS。上游 `CladdaghRingLine.tsx:319-344` 同构。还原度中，逐字有序不挤团。
- **凝彩 tempera**（~90-150 行）：词级 scale（hero 1.45/其余 0.8）+ 行级 drift/rotation，`mix-blend-mode:difference` 近似反色。beat=false 手机最省。形似不像。
- **心象 cadenza**（~95-160 行）：仅词组歌词做极坐标螺旋散点 + 选 hero 词放大 1.46；中文逐字退化整齐行。形似不像。
- **商籁 sonnet**（最后做，~90-145 行）：rows=1，选一个 hero 字放大 3-4× + 主题色发光。上游是 Pixi 分镜，只剩海报大字壳，**建议先确认用户接受落差**。

### 路线二：canvas 2D 特效（7 种）—— 各写 `immersive_fx_<id>.js` 导出 `draw(ctx,t,bands,size)` 纯函数，挂进单 geoLoop
| 模式 | 核心做法 | 还原度 | 代码量 | 手机风险 |
|---|---|---|---|---|
| 时计 pendolo ★ | 直接搬上游 `pendoloClockworkDraw2d.ts:12-170` 的齿轮/游丝/宝石画法 + `motion.ts` 状态机 | 高 | ~220 行 | 中（subtle 档） |
| 花火 hanabi | 闭式解粒子 + `lighter` 辉光 + 尾迹，粒子≤54，beat 触发 | 中 | ~250 行 | 中（≤55 图元/帧） |
| 绘光 lumiere | 1-3 条 `createLinearGradient` 光柱 + 少量光尘，暗场 CSS | 低 | ~120 行 | 低 |
| 镜台 diorama | canvas 折线 + CSS `scaleY(-1)` 镜像层，不承诺还原 | 低 | ~80 行+CSS | 低 |
| 隐喻 metaphor | 复用 `metaphorFigures.ts` 的线稿形状数据，2D 画轨道/费曼图，随时间浮现 | 低 | ~180 行 | 中（≤40 图元） |
| 雾笺 nebbia | 2-3 层大半径径向渐变雾 + 光斑漂移，不承诺真笔顺 | 低 | ~110 行 | 低 |
| 町景 machi | 静态霓虹剪影 `rect`/`fillRect` ≤30 图元，beat 微闪 | 极低 | ~130 行 | 低 |

### 路线三：资源编排（2 种）—— 先极简版（零 IDB/零上传），上传版共用一次 `idb_store.js` 透出
- **莫奈 monet**（极简 ~230-370 行）：新 `immersive_modes_monet.js`，用 `window.currentPlayingSong` 封面 URL 当肖像（复用 `songKey()`，`immersive_lyric.js:158-161`），`cover_color.js` 取主题色；右侧肖像卡 + 浮动装饰 + 底部胶囊。手机桌面一致。
- **群唱 cappella**（极简 ~300-460 行）：新 `immersive_modes_cappella.js`，内置 emoji（Unicode）+ 纯色/封面首字头像，气泡左右交替按行序 + seed（`songKey()`），`getBands().beat` 控制冒出节奏。
- **上传版（可选）**：`idb_store.js:69-89` 追加 `window.AssetStore={get:idbGet,set:idbSet,remove:idbDelete}`（**Blob 可直接结构化克隆存储，无需升版本/迁移**），再各加 assets 模块 + 设置面板文件输入（照 `index.html:5008` / `app.js:15324-15419`）。monet +80-120 行、cappella +120-180 行。

## 五、分期排期（5 批，每批独立验证 + 发测试版，用户确认后才切生产）

| 批次 | 内容 | 前置 | 代码量 | 性能预算 | 验收重点 |
|---|---|---|---|---|---|
| **P0 前置** | 单 rAF 合并 + 修行数 bug + 频谱注入接口 | — | ~100 行 | 回归现有 5 模式不掉帧 | 5 模式行为不变、单 rAF、真频谱开关生效 |
| **P1 A档** | 桌面真频谱 + 回环 + 时计 | P0 | ~300-400 行 | ≤60 图元/帧 | 桌面律动跟音乐、回环逐字不挤、时计齿轮随拍 |
| **P2 B档** | 花火 + 绘光 + 心象 | P1 | ~500 行 | ≤55 图元/帧 | 花火不遮字、心象不挤团、手机帧率 |
| **P3 资源** | 莫奈极简 + 群唱极简 | P1 | ~530-830 行 | 纯 DOM 零脚本开销 | 换封面主题色跟随、切歌不重复读图 |
| **P4 C档** | 凝彩 + 商籁 + 镜台 + 隐喻 + 雾笺 + 町景 | P2 | ~630 行 | ≤40 图元/帧、≤3 渐变 | 意象可辨、字清晰、降级 still 正常 |
| **P5 可选** | 莫奈/群唱上传版 | P3 | +200-300 行 | IDB Blob 存储 | 上传/清除/换图、objectURL 释放 |

**每批统一流程**：JS 语法 → tsc → 全量单测 → 浏览器预览（桌面 + 手机视口逐个截图）→ 重算 buildHash → 提交 → 发测试镜像 → 测试容器验收 → **用户点头才切生产/合 main/发正式版**。

## 六、验收标准（合格线）

1. **逐字不挤团**：所有模式中文逐字保持整齐（回环例外但必须规则弧线），这是硬回归项。
2. **性能**：手机视口 30fps 稳定；`prefers-reduced-motion` 或低端自动降级 still；`document.hidden`/详情页隐藏停绘；与 DynamicBackground 粒子互斥。
3. **频谱**：桌面开可视化后律动跟音乐、关掉/手机自动伪律动、无声/暂停不误触；**原生播放全程不受影响**（最关键，P-1471 无声 bug 不得复现）。
4. **还原度诚实标注**：C 档 6 种在设置描述里写明"意象简化版"，不承诺与原版一致。
5. **公共回归**：现有 5 模式行为、设置持久化、多端同步全部不变。

## 七、风险清单与对策

| 风险 | 对策 |
|---|---|
| 桌面频谱接入破坏原生播放（无声） | 只读现有 analyser，用 `hasGraph()` 判据，绝不新建 Web Audio / `createMediaElementSource`；手机路径不变 |
| 逐字乱/挤团 | 逐字保护铁律（第二节 4），除回环外禁止词级散点作用于中文逐字 |
| 手机掉帧（7 种 canvas + DOM） | 单 rAF 30fps、图元上限、DPR≤2、渐变≤3、still 降级、粒子互斥、分批验证 |
| C 档落差大 | 提前告知用户"形似不像"，设置描述标注简化版，商籁先确认再投入 |
| 行数判断 bug（`:411`） | P0 先修为 `modes().rows(isNarrow())` |
| 资源上传版复杂度 | 先极简版；上传版共用 AssetStore 3 行透出，Blob 直存无迁移 |
| 部署不同步 | 以 repo 为唯一源（Dockerfile 证实），忽略 `E:\AI\lx-music\lxserver` 旧副本 |

## 八、需要用户拍板的决策点

1. **C 档 6 种是否仍要做**？它们只能"形似不像"（商籁只剩大字、町景只剩剪影、雾笺只剩雾感）。若接受，按 P4 全做；若不接受，可砍掉或只留兜底版。
2. **上传版（P5）要不要**？极简版用封面/内置 emoji 已能看；上传版能自定义肖像/头像，但多 ~200-300 行 + 设置面板。
3. **桌面真频谱是否要求"关了可视化也能用"**？当前设计是"开了任一可视化才有真频谱"，因为不这样就得劫持音频输出（P-1471 无声风险）。若坚持，需要单独的谨慎方案。

## 九、结论

13 种全做技术上可行，按 P0→P5 六批推进，合计约 2000-2700 行。其中真正"接近原版"的是回环/时计/花火 3 种；其余以意象还原或形似壳为主。桌面真频谱约 70-100 行即可安全接入，手机全程伪律动、原生播放零影响。**任何改动先发测试版，切生产/合 main/发正式版单独等用户点头。**

> 本文为实施排期方案，不含任何运行代码改动。生产 17950 当前是 5 模式版（hash `3c94010`，healthy），可直接测试。
