> 📦 归档（2026-12-15）：过程性排查/提交备忘文档，非产品功能文档。功能已上线，记录留档备查。

# 有声书封面不显示 — 原因排查与修复记录

- 日期：2026-12-14
- 容器：17957，编译产物补丁

## 现象
部分书封面空白 or 标题文字溢出占位（如吉尔伽美什那本）；部分显示耳机占位图（男频/女频有声书）。

## 根因（核实过）
1. **Ting Reader 书封面**：`/api/books` 返回的 `cover_url` 是第三方图床外链（xmcdn/qtfm/lrts/豆瓣），很多带 `#referer=` 防盗链参数。原 adapter 直接把外链塞给浏览器 `<img>`，被防盗链拦截 → 加载失败 → bookCard 的 onerror 只是 `display:none`，留下空白块。
2. Ting Reader 自带 `/api/proxy/cover?path=<原url>&token=<JWT>` 能服务端代取、绕开防盗链（实测 qtfm 那张 200 / 479KB）。
3. 封面代理从**服务器**去连 NAS：7916 那台的内网地址曾被编辑测试清空只剩公网，经公网域名让 Ting Reader 下载第三方图会超时（15s → 404）。补回内网地址 `http://192.168.1.246:7916`（服务器与 NAS 同机）后 0.6s 成功。

## 修复
- adapter 新增 `fetchCover()`：内网优先、公网回退，用 NAS 凭证调 Ting Reader `/api/proxy/cover`，返回图片 buffer。
- server.ts 新增公开路由 `GET /api/music/audiobook/tingreader/cover?nasId=&path=`：只允许 http(s) 原图地址、限定已配置 NAS、Cache-Control 1 天。
- adapter `searchBooks` 和 `detailTing` 的封面字段改为指向上述代理路由（不再直传外链）。
- 前端 bookCard 封面 onerror 改为显示耳机占位图（不再留空白）。

## 验证
- 搜索结果 20 本有封面的书，cover 全部是代理 URL。
- 代理路由实测：防盗链 qtfm 封面 200 / image/jpeg / 479710 bytes / 0.6s。
- 前端兜底占位已生效。

## 统一默认封面（2026-12-14 追加）
- 全量扫描两台 NAS：7916 有 3 本封面代理失败（400），Wting 有 96 本失败（400/octet-stream）——Ting Reader 服务端也取不到原图，代理救不了。
- 前端加 `DEFAULT_COVER`（内嵌 SVG data URI：绿色渐变+耳机+“有声书”字），bookCard 和详情封面统一兜底：
  - 封面为空 → 用默认封面；
  - 图片加载失败（onerror，含代理返回 400）→ 切默认封面（只切一次防死循环）。
- 网络有声书（酷我/网易/B站）同样策略：正常封面照常显示，仅缺失/失效时用默认封面（用户 2026-12-14 拍板，非强制全覆盖）。
- 验证：线上 JS 含 DEFAULT_COVER/onCoverError/svg data uri/统一 img 兜底；SVG 结构完整。

## 备注
- 音频仍为纯直连（用户明确要求不中转），本次只中转封面小图，不违反该约束。
- 保留 7916 那台的内网地址（服务器可达），别再清空，否则封面代理会走公网超时。
