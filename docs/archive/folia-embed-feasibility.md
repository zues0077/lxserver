> 📦 历史归档：本文来自已删除的 `explore/immersive-visual-modes` 分支，是实施前的探讨稿；所述方案部分已落地、部分已被现实取代，仅供追溯，不代表当前状态。

# 直接用 Folia 嵌入 lxserver · 可行性方案

> 分支：`explore/immersive-visual-modes`　日期：2026-12-05　性质：可行性调研，**未改任何运行代码、未碰生产**
>
> 用户诉求：不自己用 canvas 2D 重做，而是"直接把 Folia 套进 lxserver"。本文回答能不能、怎么套、代价与红线。

## 〇、一句话结论（大白话）

**技术上能套，但有一个必须先拍板的红线：Folia 是 AGPL-3.0 协议**，嵌进对外提供网页服务的 lxserver，可能要求你把"改过的 Folia 甚至整个 lxserver"的源码公开。这不是技术问题，是要你自己权衡的法律问题。技术路径上，唯一现实的形态是 **iframe 独立受控站点**（Folia 独立打包、lxserver 用 iframe 嵌进去推数据），不是"把 Folia 代码塞进 lxserver 页面"。而且——**手机端会因为拿不到真实频谱，有一批模式退化**，这跟套不套 Folia 无关，是 lxserver 保后台播放的固有约束。

## 一、三条技术路线对比（先给全景）

| 路线 | 可行性 | 改动量 | 结论 |
|---|---|---|---|
| **A. iframe 独立受控站** | 高 | 中 | ✅ 唯一推荐。Folia 已自带 OBS 浏览器源这个"受控模式"样板，改造成 postMessage 驱动即可，不用碰 18 个模式 |
| B. 同页 Web Component / UMD 挂 window | 中低 | 高 | ❌ 不推荐。隔离是噩梦：WebGL 上下文、全局 CSS/Tailwind、多个 canvas、React 19 版本冲突 |
| C. 只把视觉层抽成包 | 低 | 极高 | ❌ 等于复刻半个 Folia 前端（zustand/i18n/shader/资源池全要重建），且跟不上上游升级 |

**A 路线核心思路**：Folia 独立 build 成一个静态站点，放进 lxserver 详情页的 iframe；lxserver 用 `postMessage` 把播放时钟、歌词、封面、频谱推给它；Folia 侧新增一个 `?embed=1` 的接收面（复用现成的 `ObsWebSourceApp.tsx`），只画 visualizer、不接音源。**两边进程、构建、数据全分离**——这也正好让 AGPL 的"整体作品"风险尽量降低（见第五节）。

## 二、关键发现：Folia 已经有"受控模式"，不用从零造

这是让 A 路线成立的最大利好：

- `src/components/obs/ObsBrowserSourceApp.tsx`：注释明确"只读 OBS 浏览器源，由外部时钟驱动"，它**不建 AudioContext**，用 `EventSource` 收 `config/clock/audio` 事件，写进本地 MotionValue，再传给 `VisualizerRenderer`（`:42-57,117-152,200-220`）。
- `src/components/obs/ObsWebSourceApp.tsx`：更接近我们要的形态——直接用 `VisualizerRenderer`，外部传歌词/时间/封面，频谱全 0（`:20-25,40-68`）。
- 入口分支已存在：`src/bootstrap.tsx:61,84-94` 按 URL 挂载不同 App。

所以 Folia 侧要做的不是"重写视觉层"，而是**加一个 embed 入口 + 把消息通道从 EventSource 换成 postMessage**。这一步是现成样板改改。

## 三、数据桥接：lxserver 能给什么、缺什么

**好消息：核心数据 lxserver 都有**（逐项核对过源码）：

| Folia 需要 | lxserver 现状 | 判定 |
|---|---|---|
| 播放进度 | `<audio>.currentTime`，已有 rAF 每帧读（`immersive_lyric.js:174-176`） | ✅ 直接有 |
| 歌词行索引 | `window.currentLyricIndex`（`app.js:11765`） | ✅ 直接有 |
| 逐字歌词 | `currentRawKlrc`（klyric/lxlyric，真逐字 `<ms,ms>`） | ✅ 有，且 **Folia 的 `parseAwlrc` 吃的正是同格式**，几乎直接喂 |
| 歌名/歌手/封面 | `window.currentPlayingSong` + `getImgUrl()` | ✅ 有（封面 URL 要拼绝对地址 + 处理鉴权参数） |
| 翻译/罗马音 | `currentRawTlrc/Rlrc` | ⚠️ 传原文让 Folia 自己配对 |

**三个真缺口**：

1. **完整 Theme 对象**：lxserver 只有 CSS 变量 + 封面主色；Folia 要结构化 Theme（6 个颜色 + 字体 + 字重 + 动画强度）。→ 用 `buildVisualizerTheme` 从封面主色生成一个即可，非阻塞。
2. **audioBands 频谱**：桌面可复用 `visualizer.js` 已有的 analyser（暴露频段数值即可）；**手机端 lxserver 明确不建 AudioContext**（`visualizer.js:54-59`，保后台播放），只能喂 0 或伪律动。
3. **isChorus 副歌标记**：lxserver 没有；Folia 有文本重复猜测逻辑，结果不稳定，非阻塞。

**同步做法**：换歌时发一次原文歌词；逐帧只发轻量时钟 `{type:'clock', positionMs, sampledAtMs, paused}`，接收端用 `positionMs + (now - sampledAtMs)` 外推补偿（Folia Stage API 的成熟做法），30Hz + 外推的误差在几十毫秒，逐字点亮可接受。**注意**：lxserver 现在的 `timeupdate` 只有 4Hz，不够，必须用现成的 rAF 循环（`immersive_lyric.js:227-249`）。

## 四、手机端会退化（必须讲清楚）

这跟套不套 Folia 无关：**Folia 的多数炫酷模式靠真实频谱**，而 lxserver 手机端为了保后台播放坚决不建 AudioContext。套进来后：

- **会退化成"做动作但不跟音乐"**：云阶、浮名、回环、时计、莫奈、雾笺、镜台等依赖 bass/treble/spectrum 的模式；
- **基本不受影响**（纯播放时间驱动）：隐喻、花火的时间部分、静止、经典逐字发光；
- **智能动感/鼓点分析全部失效**：Folia 的 beat FX 靠 WebGPU 模型（beat_this/htdemucs），Web 版无此运行时；分轨调音台因为要求 `window.electron`，**在任何纯网页环境都不可用**。

对策：手机端在 UI 上做"无频谱模式白名单"，只开放那些不依赖频谱的模式，别让用户以为全都能动。

## 五、红线：AGPL-3.0 许可（必须用户拍板）

**这是本议题唯一真正的否决候选，先讲大白话：**

Folia 是 AGPL-3.0（LICENSE + package.json:12），lxserver 是 Apache-2.0。AGPL 比普通 GPL 多一条"第 13 条"：

> 只要你**改了 Folia 的代码**，并且**有别人通过网络使用你这个改过的版本**（浏览器打开就算，不用下载），你就必须**在界面显眼处提供这个版本的完整源码免费下载**。

对照我们的情况：

- **纯自己一个人用、无他人访问**：基本无义务（第 2 条：不 convey 就自由）。
- **有别人访问（家人/朋友/公网）**：只要改过 Folia（接 lxserver 就算改），就得挂"源码下载"入口；更麻烦的是——如果把 lxserver 和 Folia 认定成"一个整体作品"（第 5 条 c），**整个 lxserver 的改动也可能要按 AGPL 开源**，这和 Apache-2.0 直接冲突。
- 缓解思路：若把 Folia 作为**独立静态目录 + iframe + 数据分离**（A 路线），更接近 AGPL 的"aggregate（集合）"例外（第 5 条），即 Folia 归 Folia、lxserver 归 lxserver，不互相传染。**但这个边界必须你自己判定，必要时咨询法务**——我不给绝对化法律结论。

**另外两条非技术的注意点**：
- Folia README:245 写了"仅供个人学习、技术交流与非营利测试，请勿商业盈利"——AGPL 本身允许商用，但这句附加声明和商用场景有张力，自己评估。
- 音乐/歌词/封面的版权是另一层独立风险，与 AGPL 无关。

**如果只是自己用 / 局域网小范围折腾**：AGPL 这条基本不咬人，A 路线可以放心做实验。

## 六、环境与部署（都有解，不是死路）

- **Node 版本冲突**：Folia 要 Node≥24 + Vite 8 + React 19 全套装；lxserver 是 alpine + Node 20 + tsc。**不能复用 lxserver 构建链**。→ 构建期用 Node 24 单独 build 出 `dist/`，运行期 lxserver 只当静态文件 serve（它本来就有 `serveStatic`），Node 版本互不干扰。
- **体积**：Folia 的 `dist` 源码树里没有（没装 node_modules、没 build），无法实测；按依赖（three 单独分包 + ~1600 图标 chunk + PWA）推断是**数十 MB 级**，未实测。建议独立静态目录/CDN，别塞进 lxserver 现有 index.html 路由。
- **子路径坑**：Folia 官方部署文档明说"不支持挂在 `/folia/` 子路径"（`deploy/docker/README.md:163`）。iframe 方案要么独立域名/子域，要么自己改 Vite `base` 并全面验证——这是未验证路径。
- **WebGL2 底座**：Folia 的 Pixi 8 要求 WebGL2，现代浏览器普遍支持，对不支持的设备给降级提示。HTTPS 安全上下文要注意。

## 七、实施路线（如果拍板要做）

**前置决策**：用户确认 AGPL 可接受（自用/小范围通常没问题；对外服务要权衡开源义务）。

**分阶段**：
1. **P0 验证**：Node 24 环境独立 build Folia 出 `dist`，确认体积、能否静态 serve、OBS Web 源页面能否独立跑起来。
2. **P1 最小桥接**：Folia 加 `?embed=1` 入口（复用 `ObsWebSourceApp`），改 postMessage；lxserver 加 `folia-bridge.js` 推时钟/歌词/封面；详情页放 iframe + 开关。先只跑通 1-2 个模式（如 classic 逐字 + 云阶）。
3. **P2 频谱**：桌面暴露 analyser 频段 → postMessage 推给 Folia；验证依赖频谱的模式在桌面跟音乐动。
4. **P3 手机白名单 + 打磨**：手机限制模式集合、处理封面鉴权、主题色映射、加载体积优化。

**验收**：逐字点亮与音频对齐（几十毫秒内）、切歌/换行/seek/暂停正确、桌面频谱跟音乐、手机不破坏后台播放、iframe 报错不拖垮 lxserver 主页面。

## 八、结论与建议

- **能套，形态唯一**：iframe 独立受控站（复用 Folia 的 OBS Web 源样板），不是同页塞代码。
- **先拍板 AGPL**：自用/小范围基本无碍；对外服务要想清楚源码公开义务，或咨询法务。
- **手机体验打折是注定的**（无真实频谱），要先接受这一点。
- **对比自研路线**：我们之前评估的"canvas 2D 自研 13 种"约 2000-2700 行、手机全可用、无许可风险、观感形似；这套"真 Folia"观感一模一样、但体积数十 MB、手机退化、有 AGPL 红线、要维护一套独立的 Folia build。**两条路线取舍明显：要极致原版观感且不介意许可/体积 → 走 Folia；要轻量、手机友好、无法律风险 → 走自研。**

> 本文为可行性调研，未改任何运行代码、未碰生产。生产 17950 当前仍是 5 模式自研版（hash `3c94010`，healthy）。
