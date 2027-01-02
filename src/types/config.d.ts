declare namespace LX {
  type AddMusicLocationType = 'top' | 'bottom'

  interface User {
    /**
     * 用户名
     */
    name: string

    /**
     * 连接密码
     */
    password: string

    /**
     * 最大备份快照数
     */
    maxSnapshotNum?: number

    /**
     * 添加歌曲到我的列表时的方式
     */
    'list.addMusicLocationType'?: AddMusicLocationType

    /**
     * 是否启用此用户自定义歌曲目录
     */
    enableCustomMusicDir?: boolean

    /**
     * 自定义歌曲目录路径
     */
    customMusicDir?: string

    /**
     * 是否允许操作目录歌曲（如添加、修改、删除歌曲或分类）
     */
    allowOperateCustomMusicDir?: boolean

    /**
     * 是否允许写入歌曲文件（如手动关联、批量更新元数据、批量嵌入歌词）
     */
    allowWriteCustomMusicDir?: boolean

    /**
     * 是否启用此用户自动下载歌曲功能（允许该用户将歌单内容自动同步下载至本地数据目录）
     */
    enableAutoDownload?: boolean
  }

  interface UserConfig extends User {
    dataPath: string
  }

  interface Config {
    /**
     * 同步服务名称
     */
    'serverName': string

    /**
     * 是否启用 DEBUG 模式 (开发人员使用)
     */
    'debug.enabled'?: boolean

    /**
     * 是否使用代理转发请求到本服务器
     */
    'proxy.enabled': boolean

    /**
     * 代理转发的请求头 原始IP
     */
    'proxy.header': string

    /**
     * 绑定IP
     */
    bindIP: string

    /**
     * 端口
     */
    port: number

    /**
     * 是否开启用户路径 /<userName>
     */

    /**
     * 是否开启用户路径 /<userName>
     */
    'user.enablePath'?: boolean

    /**
     * 是否开启根路径 /
     */
    'user.enableRoot'?: boolean

    /**
     * 是否启用公开用户权限限制
     */
    'user.enablePublicRestriction'?: boolean

    /**
     * 是否开启非管理员访问本地音乐
     */
    'user.enablePublicNonAdminLocalMusic'?: boolean

    /**
     * 是否开启非管理员浏览器下载
     */
    'user.enablePublicNonAdminBrowserDownload'?: boolean

    /**
     * 是否开启非管理员服务器缓存
     */
    'user.enablePublicNonAdminServerCache'?: boolean

    /**
     * 是否开启公开收藏和歌曲
     */
    'user.enablePublicFavorites'?: boolean

    /**
     * 是否开启非管理员访问公开收藏和歌曲
     */
    'user.enablePublicNonAdminAccess'?: boolean

    /**
     * 是否启用登录用户缓存限制
     */
    'user.enableLoginCacheRestriction'?: boolean
    /**
     * 是否启用缓存空间限制
     */
    'user.enableCacheSizeLimit'?: boolean
    /**
     * 缓存空间限制大小 (MB)
     */
    'user.cacheSizeLimit'?: number
    /**
     * 缓存文件自动保留天数 (0 为永久保留)
     */
    'cache.maxAgeDays'?: number

    /**
     * 公共最大备份快照数
     */
    maxSnapshotNum: number

    /**
     * 公共添加歌曲到我的列表时的方式 top | bottom，参考客户端的设置-列表设置-添加歌曲到我的列表时的方式
     */
    'list.addMusicLocationType': AddMusicLocationType

    /**
     * 同步用户
     */
    users: UserConfig[]

    /**
     * 管理员密码（用于登录管理控制台和在音乐播放器界面登录管理员）
     */
    'admin.password'?: string

    /**
     * 是否启用 WebDAV 同步服务
     */
    'webdav.enable'?: boolean

    /**
     * WebDAV URL
     */
    'webdav.url'?: string

    /**
     * WebDAV 用户名
     */
    'webdav.username'?: string

    /**
     * WebDAV 密码
     */
    'webdav.password'?: string

    /**
     * WebDAV 增量同步远端路径（默认 /lx-sync）
     */
    'webdav.syncPath'?: string

    /**
     * WebDAV 全量备份远端路径（默认 /lx-sync-backups）
     */
    'webdav.backupPath'?: string

    /**
     * 同步间隔(分钟)
     */
    'sync.interval'?: number

    /**
     * 全量备份间隔(小时)，默认 24
     */
    'sync.backupInterval'?: number

    /**
     * 是否排除缓存目录 (data/<user>/cache) 的增量同步与全量备份
     */
    'webdav.excludeCache'?: boolean

    /**
     * 是否排除音乐下载目录 (data/<user>/music) 的增量同步与全量备份
     */
    'webdav.excludeMusic'?: boolean

    /**
     * 是否启用本地配置备份（每日一份 config.js 副本，保留指定天数）
     */
    'configBackup.enable'?: boolean

    /**
     * 本地配置备份保留天数（默认 7）
     */
    'configBackup.retentionDays'?: number

    /**
     * 本地配置备份目录，留空则使用 <data>/backups；相对路径基于 data 目录，绝对路径直接使用
     */
    'configBackup.dir'?: string

    /**
     * 歌单快照额外备份路径（留空则存于用户数据目录 list/snapshot）。
     * 相对路径基于 data 目录，绝对路径直接使用
     */
    'snapshot.backupPath'?: string

    /**
     * Web播放器名称
     */
    'player.name'?: string

    /**
     * 是否开启Web播放器访问密码
     */
    'player.enableAuth'?: boolean

    /**
     * Web播放器访问密码
     */
    'player.password'?: string

    /**
     * 平台账号总开关：开启后取链时会尝试用已配置的平台账号(Cookie)
     */
    'musicAccount.enabled'?: boolean

    /**
     * true=首选自己账号，失败再回落自定义音源；false=自定义音源失败后才尝试账号
     */
    'musicAccount.priority'?: boolean

    /**
     * 单次账号取链超时上限(ms)
     */
    'musicAccount.timeoutMs'?: number

    /**
     * 平台账号使用权限：允许走账号取链的用户名名单（游客固定写作 _open）。
     * 空数组/未配置 = 所有人可用；非空时只有名单内用户能走账号通道，其余回落公开音源。
     */
    'musicAccount.allowedUsers'?: string[]

    /**
     * 平台账号健康巡检的最小间隔（小时，1~168）。
     * 巡检会拿 Cookie 去打各平台「需要登录态」的接口，打太勤容易被风控。
     */
    'musicAccount.checkHours'?: number

    /**
     * 巡检落在每天的几点（0-23）。放在凌晨，避免用户白天边播边扫。
     * 同时满足「到点」与「距上次不少于 checkHours」才会真的跑。
     */
    'musicAccount.checkHour'?: number

    /**
     * 自动巡检开关（默认 true）。
     * 关掉后启动首查与定时巡检都不跑，失效发现只剩「取链失败当场复核」和手动「立即检查」。
     */
    'musicAccount.healthCheckEnabled'?: boolean

    /**
     * 主号失效自动切换：{平台id: true}。默认空 = 全部关闭。
     * 开启后只有确认主号登录态失效、且备号现场校验通过，才会把备号设为主账号。
     */
    'musicAccount.autoSwitch'?: Record<string, boolean>

    /**
     * 酷狗概念版：是否自动领取每日 VIP（看广告/听歌任务）
     */
    'musicAccount.kglite.autoClaim'?: boolean

    /**
     * 酷狗概念版：自动领取每天的起始小时（0-23，按服务器本地时区）
     */
    'musicAccount.kglite.startHour'?: number

    /**
     * 酷狗概念版：每天自动领取跑几轮（每轮都把当日额度领满，所以 1 轮就够；多留几轮只是防容器重启错过那一轮，范围 1~24）
     */
    'musicAccount.kglite.rounds'?: number

    /**
     * 酷狗概念版：多账号之间领 VIP 的错峰间隔（秒）下限。
     * 每两个账号之间在 [下限, 上限] 里随机取一个值，固定间隔会形成等差时间序列，更像脚本。
     */
    'musicAccount.kglite.gapMinSeconds'?: number

    /**
     * 酷狗概念版：多账号之间领 VIP 的错峰间隔（秒）上限
     */
    'musicAccount.kglite.gapMaxSeconds'?: number

    /**
     * 酷狗概念版：剩余 VIP 低于这个小时数才自动补领。
     * 0 = 不限（默认，每轮都补；不再「剩余够多就跳过」）
     */
    'musicAccount.kglite.minRemainHours'?: number

    /**
     * 酷我免费畅听时长：总开关（默认 false）。
     * 开之前请先想清楚「有免费时长就停」这道闸——它会读 info 看账号还有没有时长，
     * 有就什么都不做，没有才领一次（一次 30 分钟，看 lane）。
     */
    'musicAccount.kw.freeMode.enabled'?: boolean

    /**
     * 用哪本账：freemium（30 分钟 × 99 次/天，默认）/ cyp（30 分钟 × 50 次）/ music（30 分钟 × 20 次）。
     * 三本账互不影响，各扣各的 dayRemain；music 是 App 看广告领奖的账，无签写＝跳广告。
     */
    'musicAccount.kw.freeMode.lane'?: 'freemium' | 'cyp' | 'music'

    /**
     * 启用的账本：freemium=会员歌曲（默认开）、cyp=听书体验（App 端时长，对接口取链无增益，默认关）、
     * music=会员歌曲广告账（发放不稳，默认关）。三本账各自独立计次。
     */
    'musicAccount.kw.freeMode.lanes'?: Partial<Record<'freemium' | 'cyp' | 'music', boolean>>

    /**
     * 触发路径：ondemand（默认，取链发现非会员时触发一次）/ schedule（定时垫时长）/ both。
     */
    'musicAccount.kw.freeMode.mode'?: 'ondemand' | 'schedule' | 'both'

    /** 每日领取次数上限（按 lane 分别计）；0 = 不限（默认），手填 N 就到数拒 */
    'musicAccount.kw.freeMode.dailyMax'?: number

    /** 两次领取之间的硬下限（秒），默认 60，只防手滑连点 / 循环 bug */
    'musicAccount.kw.freeMode.minGapSeconds'?: number

    /** 0 = 有免费时长就停（默认）；填 24 则定时路径补到覆盖 24 小时 */
    'musicAccount.kw.freeMode.targetHours'?: number

    /** 定时路径每天几点起跑（0-23） */
    'musicAccount.kw.freeMode.startHour'?: number

    /** 定时起跑随机偏移上限（秒）：实际起跑 = startHour + rand(0..N)，0 = 不偏移 */
    'musicAccount.kw.freeMode.startJitterMaxSeconds'?: number

    /** 每次手动/定时对每本账连续领取的次数（1-20，默认 1） */
    'musicAccount.kw.freeMode.claimsPerRun'?: number
    'musicAccount.kw.freeMode.accountGapMinSeconds'?: number
    'musicAccount.kw.freeMode.accountGapMaxSeconds'?: number
    /** 权限时效闸：剩余免费时长 > 该小时数就跳过（默认 20h，0=仅 60s 最小余量闸） */
    'musicAccount.kw.freeMode.minRemainHours'?: number
    /** 领满模式：启用 lanes 逐账循环领到平台拒绝/dailyMax */
    'musicAccount.kw.freeMode.claimFull'?: boolean

    /** 酷狗标准版签到领 2 小时免费听：总开关（默认 false） */
    'musicAccount.kg.checkIn.enabled'?: boolean
    'musicAccount.kg.checkIn.minRemainHours'?: number
    'musicAccount.kg.checkIn.minGapSeconds'?: number
    'musicAccount.kg.checkIn.startHour'?: number
    'musicAccount.kg.checkIn.startJitterMaxSeconds'?: number
    'musicAccount.kg.checkIn.accountGapMinSeconds'?: number
    'musicAccount.kg.checkIn.accountGapMaxSeconds'?: number

    /** 酷狗标准版免听积分档位领奖（h5_act_claim）：总开关（默认 false，与签到独立） */
    'musicAccount.kg.h5Claim.enabled'?: boolean
    /** 自动路径两次领奖最短间隔（秒） */
    'musicAccount.kg.h5Claim.minGapSeconds'?: number
    /** 单次调用最多连领几档 */
    'musicAccount.kg.h5Claim.maxLevelsPerRun'?: number

    /** 酷狗标准版福利红卡 2238（看视频领 1 天豪华 VIP，纯协议）：总开关（默认 true） */
    'musicAccount.kg.redCard.enabled'?: boolean
    /** 每天起跑小时（0-23，北京时间；错开签到 8:05 / h5Claim 8:00） */
    'musicAccount.kg.redCard.startHour'?: number
    /** 起跑随机偏移上限（秒） */
    'musicAccount.kg.redCard.jitterMaxSeconds'?: number
    /** 多账号随机错峰下限/上限（秒） */
    'musicAccount.kg.redCard.accountGapMinSeconds'?: number
    'musicAccount.kg.redCard.accountGapMaxSeconds'?: number
    /** submit 档位间隔（秒） */
    'musicAccount.kg.redCard.submitIntervalSec'?: number

    /** 咪咕 AI豆自动兑换 1 天天籁体验会员：总开关（默认 false） */
    'musicAccount.mg.aiBean.enabled'?: boolean
    /** 自动兑换阈值（豆数，默认 5） */
    'musicAccount.mg.aiBean.minBeans'?: number
    'musicAccount.mg.aiBean.aheadHours'?: number
    /** 自动路径两次兑换最短间隔（秒） */
    'musicAccount.mg.aiBean.minGapSeconds'?: number
    /** 自动任务每天几点起跑（0-23） */
    'musicAccount.mg.aiBean.startHour'?: number
    /** 多账号随机错峰区间（秒） */
    'musicAccount.mg.aiBean.accountGapMinSeconds'?: number
    'musicAccount.mg.aiBean.accountGapMaxSeconds'?: number
    /** 每天起跑随机偏移上限（秒），默认 1800=0~30min */
    'musicAccount.mg.aiBean.startJitterMaxSeconds'?: number
    /** 默认关：true=忽略会员时效闸每天必兑一次 */
    'musicAccount.mg.aiBean.forceRedeemDaily'?: boolean

    /** 咪咕每日任务可配随机时间窗（北京时间 "HH:MM"；打卡受平台硬窗约束越界钳制） */
    'musicAccount.mg.dailyTask.enabled'?: boolean
    'musicAccount.mg.dailyTask.noonWindowStart'?: string
    'musicAccount.mg.dailyTask.noonWindowEnd'?: string
    'musicAccount.mg.dailyTask.nightWindowStart'?: string
    'musicAccount.mg.dailyTask.nightWindowEnd'?: string
    'musicAccount.mg.dailyTask.freeWindowStart'?: string
    'musicAccount.mg.dailyTask.freeWindowEnd'?: string
    'musicAccount.mg.dailyTask.catchupWindowStart'?: string
    'musicAccount.mg.dailyTask.catchupWindowEnd'?: string

    /** 咪咕每日任务流水线（miguDailyPipeline） */
    'musicAccount.mg.pipe.enabled'?: boolean
    'musicAccount.mg.pipe.nightMainEnabled'?: boolean
    'musicAccount.mg.pipe.nightMainWindowStart'?: string
    'musicAccount.mg.pipe.nightMainWindowEnd'?: string
    'musicAccount.mg.pipe.gfSongEnabled'?: boolean
    'musicAccount.mg.pipe.gfVideoEnabled'?: boolean
    'musicAccount.mg.pipe.gfVideoWindowStart'?: string
    'musicAccount.mg.pipe.gfVideoWindowEnd'?: string
    'musicAccount.mg.pipe.qsqEnabled'?: boolean
    'musicAccount.mg.pipe.commentEnabled'?: boolean
    'musicAccount.mg.pipe.dailyWindowStart'?: string
    'musicAccount.mg.pipe.dailyWindowEnd'?: string
    'musicAccount.mg.pipe.signEnabled'?: boolean
    'musicAccount.mg.pipe.signWindowStart'?: string
    'musicAccount.mg.pipe.signWindowEnd'?: string
    'musicAccount.mg.pipe.morningCatchupEnabled'?: boolean
    'musicAccount.mg.pipe.morningCatchupFallbackTime'?: string
    'musicAccount.mg.pipe.songCatchupEnabled'?: boolean
    'musicAccount.mg.pipe.redeemEnabled'?: boolean
    'musicAccount.mg.pipe.eveningClaimEnabled'?: boolean
    'musicAccount.mg.pipe.eveningClaimWindowStart'?: string
    'musicAccount.mg.pipe.eveningClaimWindowEnd'?: string
    'musicAccount.mg.pipe.qlBase'?: string
    'musicAccount.mg.pipe.qlUsername'?: string
    'musicAccount.mg.pipe.qlPassword'?: string
    'musicAccount.mg.pipe.qlToken'?: string
    'musicAccount.mg.pipe.androidUserMap'?: string

    /** 播放层听歌时长上报（一期 wy）：总开关，默认开 */
    'musicAccount.playbackReport.enabled'?: boolean
    /** 分平台开关：{ wy: true }，一期只开 wy */
    'musicAccount.playbackReport.sources'?: Record<string, boolean>
    /** 至少播满多少秒才上报（前端阈值也读这个值） */
    'musicAccount.playbackReport.minSeconds'?: number
    /** 同账号两次上报最小间隔（秒） */
    'musicAccount.playbackReport.minIntervalSeconds'?: number
    /** 同账号同歌冷却（分钟） */
    'musicAccount.playbackReport.sameSongCooldownMinutes'?: number
    /** 单账号每日上报上限（次） */
    'musicAccount.playbackReport.dailyLimit'?: number

    /**
     * 酷狗概念版：是否开启登录态静默续期。
     * 概念版 App token 约 60 天过期，过期后取链/领取全线失效且只能重新登录。
     * 开启后每账号每 6~8 天随机续一次（见下面两个键），账号之间自动错开。
     */
    'musicAccount.kglite.tokenRefresh'?: boolean

    /** 酷狗概念版：续期间隔下限（天），实际值在 [下限, 上限] 内随机 */
    'musicAccount.kglite.tokenRefreshMinDays'?: number
'musicAccount.tx.keepaliveHours'?: number
'musicAccount.netease.listeningPlayMinSeconds'?: number
'musicAccount.netease.listeningPlayMaxSeconds'?: number

    /** 酷狗概念版：续期间隔上限（天） */
    'musicAccount.kglite.tokenRefreshMaxDays'?: number

    /**
     * 网易云：是否开启每日签到领奖（云贝签到/连签奖励/黑胶乐签/成长值/已完成任务领奖）。
     * 与「启用账号取链」解耦：关掉取链也应照常维护账号权益。
     */
    'musicAccount.netease.benefitsEnabled'?: boolean

    /** 网易云：每日签到领奖的起始小时（0-23，服务器本地时区） */
    'musicAccount.netease.startHour'?: number
    /** 网易云：福利任务起跑随机偏移上限（秒），默认 1200=0~20min */
    'musicAccount.netease.benefitsStartJitterMaxSeconds'?: number

    /** 网易云：多账号之间签到领奖的错峰间隔（秒）下限 */
    'musicAccount.netease.gapMinSeconds'?: number

    /** 网易云：多账号之间签到领奖的错峰间隔（秒）上限 */
    'musicAccount.netease.gapMaxSeconds'?: number

    /** 网易云：听歌得云贝（探索小众歌曲，每日 10 首 × 30 秒），默认开 */
    'musicAccount.netease.yunbeiListenEnabled'?: boolean

    /** 网易云：听歌得云贝每首等待秒数（≥30，默认 31 留余量） */
    'musicAccount.netease.yunbeiListenWaitSeconds'?: number

    /** 网易云：红心 3 首会员单曲（VIP 成长任务日任务，红心后立刻取消），默认开 */
    'musicAccount.netease.vipHeartEnabled'?: boolean

    /** 网易云：是否开启自动听歌刷等级（默认关，有风控风险需显式开启） */
    'musicAccount.netease.listeningEnabled'?: boolean

    /** 网易云：自动听歌的起始小时（0-23，服务器本地时区） */
    'musicAccount.netease.listeningStartHour'?: number
    /** 网易云：自动听歌起跑随机偏移上限（秒），默认 1800=0~30min */
    'musicAccount.netease.listeningStartJitterMaxSeconds'?: number

    /** 网易云：自动听歌每号每天播放首数（1-100） */
    'musicAccount.netease.listeningDailyTarget'?: number

    /** 网易云：每首真实等待秒数（30-600，需与上报 time 一致） */
    'musicAccount.netease.listeningPlaySeconds'?: number

    /** 网易云：自动听歌每首/账号之间的错峰间隔（秒）下限 */
    'musicAccount.netease.listeningGapMinSeconds'?: number

    /** 网易云：自动听歌每首/账号之间的错峰间隔（秒）上限 */
    'musicAccount.netease.listeningGapMaxSeconds'?: number

    /** 网易云：自动听歌的歌单 ID */
    'musicAccount.netease.listeningPlaylistId'?: string

    /** 网易云：自动听歌上报后复查等待秒数（≥45s，服务端有 18~40s 延迟） */
    'musicAccount.netease.listeningCheckWaitSeconds'?: number

    /** 网易云：按账号 id 的差异化覆盖（听歌/签到单独开关、每天播放首数） */
    'musicAccount.netease.accountOverrides'?: Record<string, {
      listeningEnabled?: boolean
      benefitsEnabled?: boolean
      dailyTarget?: number
    }>

    /**
     * 是否启用自定义歌曲目录
     */
    'user.enableCustomMusicDir'?: boolean

    /**
     * 是否启用针对所有外发请求的代理 (目前主要用于 Music SDK)
     */
    'proxy.all.enabled'?: boolean

    /**
     * 代理地址 (支持 http:// 或 socks5://)
     */
    'proxy.all.address'?: string

    /**
     * 音乐平台(内置音源 SDK)请求是否单独走代理；undefined 表示沿用 proxy.all.*
     */
    'proxy.music.enabled'?: boolean

    /** 音乐平台请求的代理地址 */
    'proxy.music.address'?: string

    /** 自定义音源脚本请求是否单独走代理；undefined 表示沿用 proxy.all.* */
    'proxy.customSource.enabled'?: boolean

    /** 自定义音源脚本请求的代理地址 */
    'proxy.customSource.address'?: string

    /** 应用自身功能(封面代理/识别/远程导入等)请求是否单独走代理；undefined 表示沿用 proxy.all.* */
    'proxy.app.enabled'?: boolean

    /** 应用自身功能请求的代理地址 */
    'proxy.app.address'?: string

    /**
     * 是否禁用数据收集
     */
    disableTelemetry?: boolean

    /**
     * 后台管理界面访问路径，默认为 /admin
     */
    'admin.path'?: string

    /**
     * Web播放器访问路径，默认为空字符串（表示根路径 /）
     */
    'player.path'?: string

    /**
     * 是否启用 Subsonic 协议支持 (默认 true)
     */
    'subsonic.enable'?: boolean

    /**
     * Subsonic 访问路径 (默认 /rest)
     */
    'subsonic.path'?: string

    /**
     * Subsonic 独立监听端口 (默认 0)
     * 0 = 不启用独立端口, Subsonic 仍走主端口的 subsonic.path;
     * >0 = 单独监听该端口, 仅暴露 Subsonic API 且只允许通过 Subsonic 鉴权(verifyAuth)的用户访问。
     */
    'subsonic.port'?: number

    /**
     * 是否开启 Subsonic 调试日志模式 (默认 false)
     */
    'subsonic.enableDebug'?: boolean

    /**
     * 是否启用 Subsonic 在线全网搜索
     */
    'subsonic.onlineSearch'?: boolean

    /**
     * Subsonic 在线搜索模式 (fallback | merge | local_only)
     */
    'subsonic.onlineSearchMode'?: 'fallback' | 'merge' | 'local_only'

    /**
     * 是否在 Subsonic 中公开在线排行榜(只读虚拟播放列表) (默认 false)
     */
    'subsonic.publicLeaderboards'?: boolean

    /**
     * Subsonic 在线排行榜音源平台 (tx | wy | kg | kw | mg，默认 tx)
     */
    'subsonic.leaderboardSource'?: string

    /** Subsonic 共享歌单内容模式 (leaderboard | playlist | both，默认 leaderboard) */
    'subsonic.sharedListMode'?: string

    /** Subsonic 共享歌单排序 (hot | new，默认 hot) */
    'subsonic.sharedListSort'?: string

    /**
     * Subsonic 评分联动 dislike 的阈值 (默认 1)
     * 评分 rating 满足 0 < rating <= dislikeRating 时视为「不喜欢」，写回 lx-music 原生 dislike 规则。
     * 设为 0 可关闭整条联动（评分仅作评分，不影响 dislike）。
     */
    'subsonic.dislikeRating'?: number

    /**
     * 解耦开关(正向): 评星 -> 不喜欢 是否自动联动 (默认 false)
     * true 时, Subsonic 客户端打低星(0 < rating <= dislikeRating)会写回 lx-music 原生 dislike 规则;
     * false 时, 评星仅记录到该用户 ratings 映射, 不触碰 dislike 规则, 与「不喜欢」解耦。
     */
    'subsonic.linkRatingToDislike'?: boolean

    /**
     * 解耦开关(反向): 不喜欢 -> 评星 是否自动联动 (默认 false)
     * true 时, 网页端 / Subsonic 给某歌点「不喜欢」会回写该用户 subsonic-meta.json 的 ratings 映射(低星),
     * 使 Subsonic 客户端能看到这颗星; false 时, 「不喜欢」仅写入原生 dislike 规则, 不回写评星, 与评星解耦。
     */
    'subsonic.linkDislikeToRating'?: boolean

    /**
     * Subsonic 列表中是否隐藏 dislike 命中的歌曲 (默认 true)
     * 开启后，命中不喜欢规则的歌曲会直接从专辑/歌单/搜索等列表中剔除；
     * 关闭则保留，仅以评分形式体现（不做剔除）。
     */
    'subsonic.hideDisliked'?: boolean

    /**
     * dislike 是否跨平台同名命中 (默认 false)
     * 各平台歌手 / 专辑 ID 互不相通且无映射表，
     * 开启后同名不同歌手、同名不同专辑会被一并屏蔽（有误伤风险）。
     */
    'subsonic.dislikeCrossSource'?: boolean

    /**
     * 推荐类接口是否排除 dislike 命中的歌曲 (默认 true)
     * 与 hideDisliked 相互独立：
     * - hideDisliked=false 时歌曲仍在歌单/搜索里可见
     * - dislikeNoRecommend=true 时它不会出现在每日推荐 / 随机 / 相似歌曲中
     */
    'subsonic.dislikeNoRecommend'?: boolean

    /**
     * 多歌手匹配模式（合唱歌曲与专辑维度共用）(默认 any)
     * - any     任一位歌手命中即屏蔽（合辑友好）
     * - all     所有歌手都命中才屏蔽（最保守，不牵连合作者）
     * - primary 只看第一位歌手（主唱）
     */
    'subsonic.dislikeDuetMode'?: 'any' | 'all' | 'primary'

    /**
     * dislike 歌名是否做「去版本后缀」归一化 (默认 true)
     * 开启后「晴天 (Live)」「晴天 - Remix」也能命中「晴天」规则，提升召回。
     * 代价：极少数两首不同的歌只差后缀时会被视为同名。
     */
    'subsonic.dislikeNormalizeName'?: boolean

    /**
     * dislike 歌曲 / 专辑级别是否都要求歌手同时匹配 (默认 true)
     * 开启后，只记歌名、没记歌手的规则不会单独命中，
     * 避免不同歌手的同名歌曲 / 同名专辑被一起屏蔽。
     */
    'subsonic.dislikeRequireSinger'?: boolean

    /**
     * Subsonic 推荐池容量 (默认 100)
     * 专辑列表可翻页数 ≈ 该容量 / 客户端请求的 size。
     */
    'subsonic.recommendPoolSize'?: number

    /**
     * Subsonic 在线搜索默认平台 (如 wy,tx,kw,kg,mg)
     */
    'subsonic.onlineSearchSources'?: string

    /**
     * Subsonic 歌词是否包含翻译 (默认 true)
     */
    'subsonic.lyricTranslation'?: boolean

    /**
     * 是否在 Subsonic 播放音乐时触发服务器缓存保存 (默认 false)
     * 开启后,每次通过 Subsonic 协议播放的曲目会在后台落盘到该用户的缓存目录,
     * 已缓存的曲目会被 downloadAndCache 自动跳过,不会重复下载。
     */
    'subsonic.cacheOnPlay'?: boolean

    /**
     * 是否在 Subsonic 播放音乐时优先使用本地缓存/下载文件直接流式传输 (默认 true)
     * 开启后,若服务器该用户目录下已存在此歌曲的缓存或下载文件,直接传输本地流,避免向源站请求在线直链
     */
    'subsonic.playCacheFirst'?: boolean

    /**
     * 是否启用任意音质兜底 (默认 true)。开启后, 精确音质探测未命中时, 命中任意音质的本地缓存/下载文件也会直接回传,
     * 使下载的高音质缓存(如 flac)可被低码率播放复用; 关闭则仅精确音质命中才回传本地缓存
     */
    'subsonic.playCacheAnyQuality'?: boolean

    /**
     * Subsonic 服务端转码总开关 (默认 false)。开启后,当音源无客户端请求音质(及更低音质)时,
     * 服务端拉取最高可用音质并经 ffmpeg 降码率后流式发给客户端,节省客户端流量(需服务端安装 ffmpeg)。
     */
    'subsonic.transcode.enabled'?: boolean

    /**
     * 仅当音源缺失对应低音质时才转码 (默认 true)。关闭则退回 302 直链原行为,永不转码。
     */
    'subsonic.transcode.onQualityMiss'?: boolean

    /**
     * 转码目标容器格式 (默认 'mp3'),可选 mp3 | opus | aac。
     */
    'subsonic.transcode.format'?: string

    /**
     * 转码并发上限 (默认 2),防止多客户端同时转码压垮服务器 CPU。
     */
    'subsonic.transcode.maxConcurrent'?: number

    /**
     * Subsonic 音质优选总开关 (默认 true)。关闭后 stream 仅做单次解析、不做优先级选择。
     */
    'subsonic.quality.enabled'?: boolean

    /**
     * 音质优先级(从高到低, 逗号分隔), 默认 'flac,320k,128k'。按此顺序主动优选可用音质。
     */
    'subsonic.quality.priority'?: string

    /**
     * 逐源音质优先级覆盖, 如 'subsonic.quality.sources.kw.priority': ['flac','320k']。存在时优先于全局 priority。
     */
    'subsonic.quality.sources'?: Record<string, string[]>

    /**
     * 客户端 maxBitrate 上界模式: 'hard' 只选 ≤ 上限的最高优先级音质; 'soft' 上限内都取不到时再突破上限选更高优先级。
     */
    'subsonic.quality.clientCapMode'?: 'hard' | 'soft'

    /**
     * 跨平台优选顺序(逗号分隔), 默认 'kw,tx,wy,mg,kg'。客户端所选源始终优先, 其余按此顺序优选。
     */
    'subsonic.source.priority'?: string

    /**
     * 是否允许跨平台优选 (默认 true)。关闭则只在客户端所选源内做音质优选。
     */
    'subsonic.source.crossPlatform'?: boolean

    /**
     * 同源是否切换其它自定义源脚本 (默认 true)。callUserApiGetMusicUrl 内部已循环同平台候选脚本。
     */
    'subsonic.source.autoSwitchCustom'?: boolean

    /**
     * 歌手信息源优先级
     */
    'singer.sourcePriority': Array<'tx' | 'wy'>
    /**
     * 歌手歌曲最大抓取页数
     */
    'artist.maxFetchPages'?: number
    /**
     * 缓存命名规则
     */
    'cache.namingPattern'?: string
    /**
     * 缓存存储位置
     */
    serverCacheLocation?: string
    /**
     * 是否允许运行 VM 模式自定义源脚本
     */
    'system.allowUnsafeVM'?: boolean

    // ===================== 自定义源「平台可用性巡检」 =====================
    /**
     * 巡检总开关 (默认 true)。关闭后不再定时探测音源平台可用性。
     */
    'customSource.probe.enabled'?: boolean
    /**
     * 巡检间隔(分钟, 默认 180)。定时对「剩余可用平台」重新探测。
     */
    'customSource.probe.intervalMinutes'?: number
    /**
     * 连续失败多少次才判定某平台不可用 (默认 2),避免网络抖动误伤。
     */
    'customSource.probe.failThreshold'?: number
    /**
     * 连续失败几次后进入「降权观察」(默认 1)：只把该平台排到换源队尾，不关平台。
     * 填 0 关闭降权档（退化为「失败到阈值直接关」）。
     */
    'customSource.probe.demoteThreshold'?: number
    /**
     * 全平台失效持续多少天后移除整个音源 (默认 3)。0 = 判定当轮即移除。
     * 单个平台失效只关那个平台，不会移除音源。
     */
    'customSource.probe.allDownDays'?: number
    /**
     * 单个平台单次探测超时(毫秒, 默认 15000)。
     */
    'customSource.probe.timeoutMs'?: number
    /**
     * 探测并发数 (默认 2),防止同时解析把 CPU/网络打满。
     */
    'customSource.probe.concurrency'?: number
    /**
     * 是否对音源返回的播放链接做可达性校验 (默认 true)。
     * 开启更准(能识别返回了失效链接的平台),但每平台多一次网络请求。
     */
    'customSource.probe.verifyLink'?: boolean
    /**
     * 平台不可用时是否自动关闭该平台的解析 (默认 true)。写入 states.json 的 disabledSources。
     */
    'customSource.probe.autoDisablePlatform'?: boolean
    /**
     * 某音源全部平台都不可用时,是否自动移除该音源 (默认 true)。
     */
    'customSource.probe.autoRemoveSource'?: boolean
    /**
     * 自动移除音源的方式 (默认 'trash')。'trash' 移入同目录 .trash/ 便于恢复,'delete' 直接删除。
     */
    'customSource.probe.removeMode'?: 'trash' | 'delete'
    /**
     * 回收站保留天数 (默认 30;0 = 永不自动清理)。到期条目会被彻底删除,不可恢复。
     */
    'customSource.trash.retentionDays'?: number
    /**
     * 新添加(上传/导入)的音源是否立即巡检一次 (默认 true)。
     */
    'customSource.probe.probeOnNewSource'?: boolean
    /**
     * 已关闭平台「快速复检」的间隔(分钟,默认 30;0 = 关闭)。
     *
     * 全量巡检默认 180/360 分钟一轮,而被自动关闭的平台只有全量轮才会被重新探测 ——
     * 一次误判或平台临时故障,用户最坏要等一个周期才能用回该源。复检只探已关闭平台、
     * 每平台 1 首,成功即恢复,失败只记证据不定罪。默认 720 分钟(12 小时), 设 0 关闭。
     */
    'customSource.probe.restoreIntervalMinutes'?: number
    /** 每轮复检最多探测多少个「源 × 平台」(默认 16),多的按关闭时间轮转 */
    'customSource.probe.restoreBatch'?: number
    /**
     * 同一平台两次探测之间的最小间隔(毫秒,默认 250;0 = 不节流)。
     * 用于摊平「同一平台瞬时收到多个并发探测」的形态,降低被平台判为异常流量的风险。
     */
    'customSource.probe.throttleMs'?: number
    /**
     * 单轮巡检的总时长预算(毫秒,默认 8 分钟)。超预算不再领新任务,
     * 剩余任务按「上次探测时间最久优先」留到下一轮,不会饿死。
     */
    'customSource.probe.maxDurationMs'?: number
    /**
     * 各平台探测用测试曲目覆盖,如 { wy: { songmid: '1903149553', name: '无名的人', singer: '毛不易' } }。
     * 未配置的平台会优先使用用户缓存中实际播放过的同平台歌曲,再退化为内置搜索。
     *
     * kg 建议显式配置:它用 32 位文件 hash 当主键,而缓存索引里只有 audio_id、没有 hash,
     * 未配置时只能靠内置搜索现取 hash(多一次搜索,且搜索结果有版权风险)。
     * songmid 与 hash 都填 hash 最稳,两类源脚本(读 songmid / 读 hash)都能用。
     */
    'customSource.probe.testSongs'?: Record<string, {
      songmid: string
      name?: string
      singer?: string
      hash?: string
      albumId?: string
      copyrightId?: string
      strMediaMid?: string
      interval?: string
    }>
    /**
     * 平台侧系统性异常的判定比例 (默认 0.5)。
     *
     * 某平台本轮在 [该比例] 以上的音源上同时失败 (样本数 >= 3) 时,判定为「平台侧异常」,
     * 本轮只记录不自动关闭该平台的解析 —— 这种情况更可能是测试曲目不可播、平台限流等外部原因,
     * 而不是音源本身坏了。调低该值会更保守 (更多平台被暂缓处置), 调高会更激进。
     */
    'customSource.probe.systemicFailureRatio'?: number
    /**
     * 判定「平台侧系统性异常」还要求的成功率上限 (默认 0.05)。
     *
     * 平台失败比例过半时,若仍有音源探测成功 (成功比例高于该值),说明测试曲目可播、平台没整体限流,
     * 此时只赦免「软失败」,命中硬故障特征的音源照常定罪并关闭平台。调高该值会更保守。
     */
    'customSource.probe.suspectMaxOkRatio'?: number
    /**
     * 用户点播放时,单个自定义音源取链的超时上限 (默认 20000ms)。
     *
     * 脚本内部可能串行试十几个后端,不套超时会把整次播放拖到不可用。
     */
    'customSource.callTimeoutMs'?: number
    /**
     * 「慢源降速运行」总开关 (默认 true)。
     *
     * 有些公开音源本身可用, 但脚本里的同步逻辑要跑好几秒(实测「非常刀」5.2s、
     * 「西瓜聚合源」5.6s), 一跑就把主线程事件循环占住。降速运行把它关进单间:
     * 慢源之间互斥、同一源同时只跑一个请求、巡检排到队尾 —— 它仍然能取链,
     * 但不再与其它慢源叠成十几秒的阻塞。关闭后恢复「不论多慢都并发跑」的老行为。
     */
    'customSource.governor.enabled'?: boolean
    /**
     * 单次「脚本同步块」超过多少毫秒算一次慢 (默认 800)。
     *
     * 口径是 handler 同步执行到第一个 await 的耗时, 或响应回调里的脚本处理耗时,
     * 不含网络等待 —— 慢网络不等于重脚本, 用总耗时判定会把正常源误判成慢源。
     */
    'customSource.governor.syncMs'?: number
    /** 窗口内累计几次慢才进入降速运行 (默认 2)。一次偶发不动它。 */
    'customSource.governor.minHits'?: number
    /**
     * 单次同步块就超过该毫秒数(默认 2500)时, 首次即降速, 不等第二次。
     *
     * 依据: 246 实测这类源的单次脚本回调是 5.6s / 6.6s, 而正常源普遍 <100ms。
     * 巡检默认 180 分钟一轮, 一轮只给每个源一次命中, 若只靠「30 分钟内 2 次」
     * 永远攒不够 —— 严重卡顿必须一次就认。
     */
    'customSource.governor.severeSyncMs'?: number
    /** 降速状态有效期(分钟, 默认 30)。到期无新的慢记录自动回到正常, 避免一次偶发永久戴帽子。 */
    'customSource.governor.ttlMinutes'?: number
    /**
     * 是否把「已被降速的慢源」移进独立 worker_threads 执行 (默认 true)。
     *
     * 降速运行只解决多个慢源叠加, 挡不住单个脚本自身的 5~13s 同步块。开启后:
     * 脚本、lx.request 网络请求、响应解析与回调全部留在 worker, 主线程只收最终结果,
     * 因此 vm2 边界的 decontextify 深拷贝不再阻塞主线程 (手册 P-1046)。
     * 只有被 sourceGovernor 判定降速的源会进入, 且进入后常驻直到源卸载;
     * 其余源仍走原来的主线程 vm2 路径。关闭即完全回到旧行为。
     */
    'customSource.governor.worker.enabled'?: boolean
    /**
     * worker 启动或调用失败时是否回退到主线程 vm2 路径 (默认 true)。
     * 连续失败 2 次后该源在本次进程内不再尝试 worker, 保证取链可用性优先。
     */
    'customSource.governor.worker.fallbackToMain'?: boolean
    /**
     * 自定义源出站请求是否拦截内网/保留地址 (默认 true)。
     *
     * 脚本不需要逃出沙箱就能把容器当内网跳板: `lx.request('http://127.0.0.1:9527/health')`
     * 能拿到无需鉴权的内部诊断信息。开启后 127/8、10/8、172.16/12、192.168/16、
     * 169.254/16 与 IPv6 ::1/fc00::/7/fe80::/10 等一律拒绝。
     * 确有音源要访问局域网内的自建服务时再关掉。
     */
    'customSource.blockPrivateNetwork'?: boolean
    /**
     * 取链成功后是否再探一次链接真实可达 (默认 true)。
     *
     * 用于挡掉「URL 格式正常但实际请求是 404」的假成功 —— 假成功会让轮询停在坏源上。
     */
    'customSource.verifyPlayable'?: boolean
    /**
     * 取链失败过的音源是否排到队尾 (默认 true)。
     *
     * 只影响尝试顺序: 不写 states.json、不禁用平台、不删音源, 任意一次成功即恢复原位。
     */
    'customSource.playSink.enabled'?: boolean
    /**
     * 是否按「源 × 平台 × 音质档」短路必然失败的档位 (默认 true)。
     *
     * 某源在某一档连续失败且一次未成功, 就在该档跳过一小时 (到期放行一次探路)。
     * 与 playSink 的区别: playSink 只改顺序仍会尝试, 这里按档把必败源排到最后兜底。
     */
    'customSource.qualityLedger.enabled'?: boolean
    /**
     * 按历史成绩(成功率 + 成功耗时 EWMA)给候选源正向排序, 默认开启。
     * 关闭后只按 order.json 的顺序尝试。
     */
    'customSource.playRank.enabled'?: boolean
    /**
     * [B 修正] via:preview 强标记兜底门禁：默认 false（现状不变）。
     */
    'customSource.viaPreviewGuard'?: boolean
    /**
     * 汽水版权曲「允许试听」兜底：完整版（账号/脚本/换源）都拿不到时，
     * 允许投放汽水 30/60s 试听片段而不是报失败。默认 false（保持现行为）。
     */
    'soda.allowPreview'?: boolean
    /**
     * 试听片段独立缓存（preview/<user>/）的保留时长（小时，默认 168=7 天）。
     * 与整曲缓存 TTL 完全独立；查找顺序固定「整曲缓存→完整链路→试听缓存→实时试听」。
     */
    'soda.previewTtlHours'?: number
    /**
     * 本地音乐批量指纹识别的并发线程数 (1~4, 默认 2)。
     *
     * 每首都要跑 fpcalc + AcoustID 网络查询, 并发过高会触发上游限流。
     */
    'localMusicIdentifyThreads'?: number
    /** 统一告警推送总开关（默认 true） */
    'notify.enabled'?: boolean
    /** pushplus token（面板保存，脚本上报走服务端发送，不落脚本侧） */
    'notify.pushplus.token'?: string
    /** 推送类目白名单（逗号分隔存储为 string[]） */
    'notify.categories'?: string[]
  }
}
