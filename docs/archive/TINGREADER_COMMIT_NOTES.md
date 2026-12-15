> 📦 归档（2026-12-15）：过程性排查/提交备忘文档，非产品功能文档。功能已上线，记录留档备查。

# Ting Reader 接入 — 变更清单（供有 git 环境提交用）

## 本次新增文件
- src/server/tingreaderAccounts.ts        # 管理员级多 NAS 加密存储 + JWT 缓存 + 内外网地址解析
- src/server/audiobook/tingreader.ts       # Ting Reader HTTP adapter（登录/搜索/章节/封面/音频直连）
- docs/guide/tingreader-integration-test.md  # 测试容器验证记录（证据）

## 本次修改文件
- src/server/audiobook/index.ts            # 类型/白名单/switch/推荐加 tingreader
- src/server/server.ts                     # NAS 管理路由、search/detail/recommend 透传 nasId、/music/url 直连分支（服务端按请求 IP 解析 baseUrl）、tingreader 允许空关键词拉全库
- public/music/index.html                  # 来源下拉加 tingreader option + NAS 下拉
- public/music/js/audiobook_manager.js     # NAS 列表/切换、请求带 nasId、Ting Reader 全库浏览+分页、点单集=整本入列表从该集连播
- public/music/js/audiobook_player.js      # 选集还原 source/nasId
- public/index.html                        # 后台 Ting Reader NAS 管理卡片（+取消编辑按钮）
- public/app.js                            # 后台 NAS 列表/新增/编辑回填/保存/删除/测试方法
- docs/guide/backup-migration.md           # 数据目录补 tingreader-nas.json 与 .music-account-key

## 提交建议（在装有 git 的工作树执行）
git add src/server/tingreaderAccounts.ts src/server/audiobook/tingreader.ts \
  src/server/audiobook/index.ts src/server/server.ts \
  public/music/index.html public/music/js/audiobook_manager.js public/music/js/audiobook_player.js \
  public/index.html public/app.js docs/guide/backup-migration.md \
  docs/guide/tingreader-integration-test.md
git commit -m "feat: 接入 Ting Reader 作为有声书来源（多NAS/加密账号/内外网直连/断点续播）"

## 发版铁律
本改动仅在测试容器 17957 验证通过，未发正式版、未动生产 17950。
升版本号 / 打 tag / 切生产须用户单独拍板。

## 本机环境备注
提交执行受阻：当前环境未找到可用 git.exe，改动目录也无 .git 工作树（repo-au-rebase / repo-research 均为导出副本）。
需在具备 git 的机器/工作树执行上述命令，或提供 git 可执行文件路径后重试。
