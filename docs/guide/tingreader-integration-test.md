# Ting Reader 接入 lxserver 有声书 — 测试容器验证记录

- 日期：2026-12-14
- 测试容器：`lxserver-audiobook-test`（ID 9971b6986d21），宿主端口 17957 → 容器 9527
- 镜像：`ghcr.io/zues0077/lxserver:test-audiobook-v3-20261214`（既有测试镜像，未新构建、未拉镜像）
- 代码来源：容器跑的是编译产物 `/server/server/server/server.js` + `/server/public/*`；补丁直接改产物（非改 src 就重编），改后 `docker restart`。
- 生产容器 17950 全程未动。

## 验证用 NAS（写入测试容器数据）
- 名称 7916tingreader，内网 `http://192.168.1.246:7916`，公网 `https://treader.fnosliu.de5.net:52141`
- 管理员后台接口添加，落盘 `data/tingreader-nas.json`，密码为 AES-256-GCM 密文（`iv:tag:ciphertext`），与平台账号共用 `data/.music-account-key`。

## 逐项结果（全部通过）
| # | 验证项 | 结果 |
|---|---|---|
| 1 | `GET /audiobook/sources` | 返回 `[kw,bili,wy,tingreader]` |
| 2 | NAS 路由鉴权 | 无头 401；管理员头 200 |
| 3 | 添加 NAS + 加密落盘 | 成功，返回脱敏视图；文件内密码为密文；`music-accounts.json` 未创建 |
| 4 | 连通测试 | 内网地址登录成功，识别 Ting Reader v2.0.8 |
| 5 | 搜索本地书库 | `source=tingreader&name=小说` 返回 8 本，字段归一化正确，id 带 nasId 前缀 |
| 6 | 详情+章节 | 19 集，title/duration/songInfo 正确，内网来源 baseUrl=内网 |
| 7 | 取链 | 返回 `http://192.168.1.246:7916/api/stream/{id}?token=JWT`，纯直连无中转 |
| 8 | 音频直连 | HEAD 200、`audio/mp4`、3MB、`Accept-Ranges: bytes` |
| 9 | 内外网切换（详情） | 内网 IP→内网地址；`XFF:8.8.8.8`→公网地址 |
| 10 | 内外网切换（取链） | 内网→7916；`XFF:8.8.8.8`→52141，均带 token |
| 11 | 推荐 | `source=tingreader` 返回 13 本；`source=all` groups 含四键 |
| 12 | 回归 kw 搜索 | 20 本，正常 |
| 13 | 前端页面 | music/index.html 含 ab-nas-select 与 tingreader option |
| 14 | 未污染音乐平台 | `/api/music/accounts` 8 个平台账号，无 tingreader |

## 验证中发现并修复的问题
- **取链 SSRF / 凭证泄露隐患**：初版取链分支信任客户端传入的 `_tingBaseUrl`，公开取链接口 `/api/music/url` 可让服务器拿 NAS 凭证登录任意地址。已改为服务端按 `nasId` + 当前请求 IP 用 `resolveNasBaseUrl` 现算 baseUrl，不信任客户端地址；顺带让内外网切换在取链时实时生效。已重新编译+重打补丁+复验（第 10 项）。
- 搜索结果 `chaptersCount` 均为 0：Ting Reader `/api/books` 不返回章节数字段，仅影响书籍卡片角标"X集"显示，不影响播放。第一版不做 N+1 补数。

## 补丁备份（容器内，容器未删即可回退）
`/root/ting-patch-backup-20261214/` 下有改动前全部 7 个被替换文件的备份。
