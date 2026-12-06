# Audius（au）音源平台

lxserver 的第 9 个内置音源平台，平台 id 为 `au`，定位与 B站（bili）同级：**匿名可用的公开音乐平台**。

## 它是什么

Audius 是国外的去中心化音乐平台，曲库偏欧美独立 / 电子音乐。本平台直接调用 Audius 公开 REST API（`https://api.audius.co/v1`），匿名带 `app_name=LxSource` 即可，不需要账号、不需要 API key。

实现位置：`src/server/extraSources/audius.ts`，通过 `extraSources/index.ts` 注册进统一分派层。

## 能力边界（重要）

| 能力 | 支持 | 说明 |
| --- | --- | --- |
| 曲目搜索 | ✅ | `/v1/tracks/search` |
| 取播放链接 | ✅ | `/v1/tracks/{id}` 校验 `is_streamable`，`/stream` 链跟随 302 到 CDN |
| 封面 | ✅ | artwork 480x480 / 150x150 / 1000x1000 |
| 歌手搜索 / 详情 / 热门歌曲 | ✅ | `/v1/users/search`、`/v1/users/{id}`、`/v1/users/{id}/tracks` |
| 歌词 | ❌ | Audius 无歌词接口，优雅降级（与 B站部分场景一致） |
| 专辑维度 | ❌ | Audius 无独立专辑实体 |
| 歌单 / 排行榜 | ❌ | 第一版未接入 |
| 登录态能力（收藏 / 关注 / 上传 / 个人歌单） | ❌ | 按公开 API 方案，不接账号 |

曲库特性：中文歌能搜到，但多为翻唱 / remix / DJ 版，正版原唱覆盖有限；主打欧美独立音乐。

## 与 doujs 脚本、Audius 账号的关系（三者独立）

- **doujs 脚本**：第三方 LX 音源脚本，其中有一个 au provider 只包含取链、没有搜索。它挂了不影响本平台——内置 au 是 lxserver 自己直连 Audius API，不经过任何脚本。
- **Audius 账号**：只用于收藏 / 关注 / 上传等社交创作功能。对"听歌"没有增益，公开 API 就是官方正常的收听途径。账号仅作备用，本实现不读取它。
- **内置 au 平台**：本功能。不依赖前两者。

## 验证

- 单测（纯函数、不触网）：`npm run test:unit -- test/au.test.ts test/aggregateEightSource.test.ts`
- 连通性实测（2026-12-06）：`api.audius.co` 匿名搜索 200；曲目 `QJpGKw`（YAN MI - HELLO）`is_streamable=true`，`/stream` 跟随 302 得 `206 audio/mpeg`。
