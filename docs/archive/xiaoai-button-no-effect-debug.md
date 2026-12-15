> 📦 归档（2026-12-15）：过程性排查/提交备忘文档，非产品功能文档。功能已上线，记录留档备查。

# 17957 播放器「小爱」投送按钮点了没效果 — 日志排查记录

- 日期：2026-12-14
- 容器：lxserver-audiobook-test（9971b6986d21），端口 17957
- 用户现象：点播放器里的「小爱」投送按钮，好像没效果

## 结论
不是功能坏了，是这台测试容器小爱从未配置：未登录小米账号、无设备。前端在投送前就短路了，没有请求到达服务端，所以日志里没有任何 xiaoai 记录。

## 证据
1. 日志过滤（last 2000 行）：`grep -iE "[xiaoai]|小爱|投送|推送"` 命中数为 0；唯一相关行是评论服务「音源 tingreader 不支持评论」，与投送无关。
2. `GET /api/music/xiaoai/config` 返回：
   - configured=false、loginState="none"、loginMethod=""
   - devices=[]、selectedDeviceIds=[]、lastSyncAt=null
3. `GET /api/music/xiaoai/status` 返回：`{"success":false,"message":"没有可查询的设备"}`。

## 代码依据
- public/music/js/xiaoai.js:279 `shouldRoute()`：target=xiaoai 且 selectedDeviceIds 非空才路由；否则回落本机。
- xiaoai.js:289-301 `loadConfig()`：目标为 xiaoai 但 shouldRoute() 为假时，自动把 target 改回 local。
- xiaoai.js:1811-1812 `toggleTarget()`：`!configured` → `setMessage('请先登录小米账号', true)`；`!selectedDevices().length` → `setMessage('请至少选择一台小爱设备', true)`；均不发 /play 请求。
- setMessage 的消息元素在设置面板内（xiaoai-login-message, :272），不在播放器投送按钮旁 → 用户点播放器按钮时看不到该提示，表现为「没效果」。

## 让投送生效的前置条件
1. 在「设置 → 小爱音箱」登录小米账号（扫码/账号密码/Cookie 三选一）。
2. 拉取设备列表，勾选至少一台小爱音箱。
3. 回到播放器点「小爱」按钮 → 会真实下发 /api/music/xiaoai/play，音箱出声。

## 可选改进（待用户确认是否做）
在播放器小爱按钮点击处，未配置/无设备时用 toast 在按钮附近明确提示，而不是只把文案写进设置面板。
