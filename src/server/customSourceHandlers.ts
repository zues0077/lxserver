import * as fs from 'fs'
import * as path from 'path'
import { extractMetadata, loadUserApi, getApiStatus, getSourceContract, reloadSingleSource, unloadSource, applyOrderToLoadedApis } from './userApi'
import { probeNewSource, clearProbeRemoval, removeProbeStatus, getProbeStatusForOwner } from './sourceProbe'
import type { IncomingMessage, ServerResponse } from 'http'
import needle from 'needle'
import { getProxyAgent } from '../modules/utils/proxy.js'
import { encodeRequestUrl } from '../utils/urlEncode'
import { verifyUser } from './userAuth'
import { getFlagFor, getIsolationFor, describeIsolationReason, describeGuardReasons, ISOLATION_AUTO_RELEASE_MS } from './sourceGuard'
import { getThrottle } from './sourceGovernor'
import { moveScriptToTrash, listTrash, takeFromTrash, purgeTrash, removeTrashCopies } from './sourceTrash'
import type { DisableReason } from './sourceDisabledProbe'
import { prioritizeContractIssues, summarizeContractByCode } from './sourceContract'

// 读取请求体
async function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: any[] = []
        req.on('data', chunk => { chunks.push(chunk) })
        req.on('end', () => {
            const buffer = Buffer.concat(chunks)
            resolve(buffer.toString('utf-8'))
        })
        req.on('error', reject)
    })
}

// 验证脚本
export async function handleValidate(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { script, username, allowUnsafeVM } = JSON.parse(body)

        // 鉴权逻辑：只有已登录用户（非 default）可以免密码验证
        const targetOwner = (username && username !== 'default') ? username : 'open'
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '权限不足：管理自定义源需要先验证管理员身份。' }))
                return
            }
        }

        if (!script || typeof script !== 'string') {
            throw new Error('Invalid script content')
        }

        const metadata = extractMetadata(script)

        // 尝试加载验证
        const result = await loadUserApi({
            id: 'temp_validation',
            script,
            enabled: false,
            allowUnsafeVM: !!allowUnsafeVM,
            ...metadata,
            owner: 'temp' // 临时验证 owner
        } as any)

        if (result.success) {
            // 检查是否注册了任何源
            const api = result.apiInstance
            const sources = api?.info?.sources || {}
            const sourcesCount = Object.keys(sources).length

            if (sourcesCount === 0) {
                throw new Error('脚本没有注册任何音源。请确保脚本正确调用了 lx.send("inited", { sources: {...} })')
            }

            // 上传阶段就把「声明违规」告诉用户，而不是等他点歌失败再回头查。
            // 刻意不把 valid 置 false：多声明动作的源往往仍能取链（返回对象还能解包降级），
            // 这里只做提示，阻断权留给取链结果。
            const contract = api?.info?.contract
            // 先按严重程度排序再截断：否则同一平台的多条 warn 会把 error 挤出提示
            const contractIssues = contract
                ? prioritizeContractIssues(contract.issues, 10)
                : []
            // 提示语用 detail（人话）而不是 code：`wy.unsupported_actions` 只有看代码的人懂，
            // 上传音源的是普通用户，他需要知道「哪个平台、声明错在哪」。
            const contractHint = contract && !contract.compliant
                ? `脚本声明不符合宿主协议：${contractIssues
                    .filter((i: any) => i.severity === 'error')
                    .slice(0, 2)
                    .map((i: any) => `${i.platform}：${String(i.detail || i.code).slice(0, 40)}`)
                    .join('；')}`
                    + `（仍可加载，但部分平台可能取链失败）`
                : ''

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
                valid: true,
                metadata,
                sources: Object.keys(sources),
                sourcesCount,
                contract: contract
                    ? { compliant: contract.compliant, counts: contract.counts, issues: contractIssues.slice(0, 10) }
                    : undefined,
                contractHint: contractHint || undefined,
            }))
        } else {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({
                valid: false,
                error: result.error,
                requireUnsafe: result.requireUnsafe,
                disabledVM: result.requireUnsafe && !global.lx.config['system.allowUnsafeVM'],
                metadata // 即使验证失败也返回元数据，方便前端展示
            }))
        }
    } catch (err: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ valid: false, error: err.message }))
    }
}

// 辅助函数：获取脚本信息（元数据和支持的源）
async function getScriptInfo(scriptContent: string, allowUnsafeVM: boolean = false) {
    const metadata = extractMetadata(scriptContent)

    // 试运行脚本以获取支持的源
    let supportedSources: string[] = []
    let requireUnsafe = false
    try {
        const result = await loadUserApi({
            id: 'temp_analysis_' + Date.now(),
            script: scriptContent,
            enabled: false,
            allowUnsafeVM,
            ...metadata,
            owner: 'temp'
        } as any)

        if (result.success && result.apiInstance?.info?.sources) {
            supportedSources = Object.keys(result.apiInstance.info.sources)
        } else {
            requireUnsafe = !!result.requireUnsafe
        }
    } catch (e: any) {
        console.warn('[自定义源] 分析脚本支持源失败:', e.message)
    }

    return { metadata, supportedSources, requireUnsafe }
}

// 辅助函数：获取源存储目录
function getSourceDir(username?: string) {
    const dataPath = process.env.DATA_PATH || path.join(process.cwd(), 'data')
    const root = path.join(dataPath, 'users', 'source')
    // 如果 username 是 'open' 或 'default' 或空，则映射到 '_open'
    const targetDirName = (username && username !== 'default' && username !== 'open') ? username : '_open'
    return path.join(root, targetDirName)
}

// 辅助函数：生成可读且唯一的 ID/文件名
function generateId(name?: string, fallbackFilename?: string): string {
    let input = name || fallbackFilename || 'source'

    // 尝试解码，防止输入已经是 URL 编码的状态
    try {
        input = decodeURIComponent(input)
    } catch (e) {
        // 忽略解码错误（例如包含不合法的 % 字符）
    }

    // 如果是路径，只取最后一部分
    let base = path.basename(input)

    // 统一移除 .js 后缀，后面再补上，确保一致性
    if (base.toLowerCase().endsWith('.js')) {
        base = base.slice(0, -3)
    }

    // 过滤掉文件系统非法字符，保持中文等字符可读
    const clean = base.replace(/[\\/:*?"<>|]/g, '_').trim()

    return `${clean || 'source'}.js`
}

/**
 * 同名冲突：用 409 + code:"NAME_EXISTS" 表达「业务冲突」，与「服务器内部错误（500）」区分开。
 *
 * 背景（2026-11-16 联动测试）：upload / import 两条路径此前都用 `throw new Error(...)`，
 * 被外层 catch 统一兜成 500 —— 客户端（如 lx-hunter）只能靠中文文案 `/已存在/` 判断，
 * 文案一改保护就失效，可能反复重试上传。
 *
 * message 文案保持原样不变（外壳仍含「已存在」），确保既有客户端逻辑不受影响，
 * 只增加 `code` 字段并把状态码改成 409。
 */
function nameExistsError(message: string): Error {
    const err: any = new Error(message)
    err.code = 'NAME_EXISTS'
    return err
}

// 上传脚本
export async function handleUpload(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { filename, content, username, allowUnsafeVM } = JSON.parse(body)

        // 确定 owner 用于后续标识
        const targetOwner = (username && username !== 'default') ? username : 'open'

        // 检查权限限制 (针对公开源)
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '公共源管理已受限，仅管理员可操作。' }))
                return
            }
        }

        const sourcesDir = getSourceDir(username)
        const metaPath = path.join(sourcesDir, 'sources.json')

        // 创建目录
        if (!fs.existsSync(sourcesDir)) {
            fs.mkdirSync(sourcesDir, { recursive: true })
        }

        // 预检窄门禁（在 getScriptInfo 试运行沙箱之前拦截，避免脏名脚本先跑一遍沙箱）
        const preMeta = extractMetadata(content)
        const preName = String(preMeta.name || '').trim()
        if (preName === 'undefined' || preName.startsWith('undefined（') || preName.startsWith('undefined(')) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, code: 'INVALID_SOURCE_NAME', error: '脚本 @name 不合法（undefined），请先修正脚本名称再上传' }))
            return
        }

        // 获取脚本信息
        const { metadata, supportedSources, requireUnsafe } = await getScriptInfo(content, allowUnsafeVM)

        // 核心安全校验：若脚本需要或者指定了 unsafe VM 模式，则必须验证管理员身份
        if (requireUnsafe || allowUnsafeVM) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '允许以 VM 模式运行脚本需要验证管理员身份。' }))
                return
            }
        }

        // 窄门禁：只拦脏名「undefined / undefined（副本N）」，不拦无 @name 的正常脚本（后者走 filename 兜底）
        const rawMetaName = String(metadata.name || '').trim()
        if (rawMetaName === 'undefined' || rawMetaName.startsWith('undefined（') || rawMetaName.startsWith('undefined(')) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, code: 'INVALID_SOURCE_NAME', error: '脚本 @name 不合法（undefined），请先修正脚本名称再上传' }))
            return
        }

        // 生成唯一ID（可读的文件名）
        const id = generateId(metadata.name, filename)
        const scriptPath = path.join(sourcesDir, id)

        // 读取现有列表
        let sources: any[] = []
        if (fs.existsSync(metaPath)) {
            sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        }

        // 检查是否已存在
        const existing = sources.find(s => s.id === id)
        if (existing) {
            throw nameExistsError(`源 "${metadata.name || filename}" 已存在于 [${targetOwner}]`)
        }

        // 保存脚本文件
        fs.writeFileSync(scriptPath, content, 'utf-8')

        // 更新元数据
        sources.push({
            id,
            name: metadata.name || filename,
            version: metadata.version || '1.0.0',
            author: metadata.author || '未知',
            description: metadata.description || '',
            homepage: metadata.homepage || '',
            size: Buffer.byteLength(content, 'utf-8'),
            supportedSources, // 保存支持的源
            enabled: false, // 默认禁用
            // 灌入后停用标签：等「验证后启用」（停用源复检任务）或 hunter 首次启用；
            // hunter 侧 serverVeto 看到该标签不打标冷冻。手动启用/停用会改写/清除它。
            disableReason: 'after-import',
            uploadTime: new Date().toISOString(),
            allowUnsafeVM: !!allowUnsafeVM,
            requireUnsafe: !!requireUnsafe
        })

        fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))

        // 重新加载该用户的API
        await reloadSingleSource(targetOwner, id)

        // [音源巡检] 新上传的音源：立即逐个平台探测可用性（异步，不阻塞响应）
        probeNewSource(targetOwner, id)
        // 同名重传会撞上旧账本里残留的「已移除」标记（removedAt），不清理的话面板不显示这个源
        try { clearProbeRemoval(targetOwner, id) } catch { /* 清理失败不影响上传本身 */ }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, id, metadata, supportedSources, owner: targetOwner, allowUnsafeVM: !!allowUnsafeVM }))
    } catch (err: any) {
        const isNameExists = !!(err && err.code === 'NAME_EXISTS')
        console.error('[自定义源] 上传失败:', err)
        res.writeHead(isNameExists ? 409 : 500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err.message, ...(isNameExists ? { code: 'NAME_EXISTS' } : {}) }))
    }
}

// 从远程URL导入脚本
export async function handleImport(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { url, filename, username, allowUnsafeVM } = JSON.parse(body)

        if (!url) {
            throw new Error('Missing URL')
        }

        // 辅助函数：支持重定向的下载
        const download = async (targetUrl: string, depth = 0): Promise<string> => {
            if (depth > 5) throw new Error('Too many redirects')

            // 远程导入音源脚本属于应用类出站请求：开启 app 代理时走 needle
            // （原生 https.get 无法直接使用 tunnel agent）
            const agent = await getProxyAgent(targetUrl, 'app')
            if (agent) {
                const resp: any = await needle('get', encodeRequestUrl(targetUrl), null, {
                    agent,
                    follow_max: 5,
                    response_timeout: 30000,
                })
                if (resp.statusCode !== 200) throw new Error(`Failed to download: status code ${resp.statusCode}`)
                return Buffer.isBuffer(resp.body) ? resp.body.toString('utf-8') : String(resp.body || '')
            }

            const protocol = targetUrl.startsWith('https') ? require('https') : require('http')

            return new Promise((resolve, reject) => {
                // [PATCH-Q3] 保留请求句柄，用于限制慢下载
                const req = protocol.get(targetUrl, (response: any) => {
                    const { statusCode } = response

                    // 处理重定向
                    if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
                        req.destroy()
                        let redirectUrl = response.headers.location
                        if (!redirectUrl.startsWith('http')) {
                            const parsedUrl = new URL(targetUrl)
                            redirectUrl = `${parsedUrl.protocol}//${parsedUrl.host}${redirectUrl}`
                        }
                        return resolve(download(redirectUrl, depth + 1))
                    }

                    if (statusCode !== 200) {
                        req.destroy()
                        return reject(new Error(`Failed to download: status code ${statusCode}`))
                    }

                    const chunks: any[] = []
                    let totalBytes = 0
                    const maxBytes = 5 * 1024 * 1024
                    response.on('data', (chunk: any) => {
                        totalBytes += chunk.length
                        if (totalBytes > maxBytes) {
                            // [PATCH-Q3] 限制响应体大小，以 DOWNLOAD_TOO_LARGE 抛出
                            req.destroy(new Error('DOWNLOAD_TOO_LARGE'))
                            return
                        }
                        chunks.push(chunk)
                    })
                    response.on('end', () => {
                        const buffer = Buffer.concat(chunks)
                        resolve(buffer.toString('utf-8'))
                    })
                    response.on('error', reject)
                })
                // [PATCH-Q3] 15s 无活动超时，以 DOWNLOAD_TIMEOUT 抛出
                req.setTimeout(15000, () => req.destroy(new Error('DOWNLOAD_TIMEOUT')))
                req.on('error', reject)
            })
        }

        const content = await download(url)

        // 预检窄门禁（在 getScriptInfo 试运行沙箱之前拦截）
        const preImportMeta = extractMetadata(content)
        const preImportName = String(preImportMeta.name || '').trim()
        if (preImportName === 'undefined' || preImportName.startsWith('undefined（') || preImportName.startsWith('undefined(')) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, code: 'INVALID_SOURCE_NAME', error: '脚本 @name 不合法（undefined），请先修正脚本名称再导入' }))
            return
        }

        // 获取脚本信息
        const { metadata, supportedSources, requireUnsafe } = await getScriptInfo(content, allowUnsafeVM)

        // 核心安全校验：若脚本需要或者指定了 unsafe VM 模式，则必须验证管理员身份
        if (requireUnsafe || allowUnsafeVM) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '允许以 VM 模式运行脚本需要验证管理员身份。' }))
                return
            }
        }

        const targetOwner = (username && username !== 'default') ? username : 'open'

        // 检查权限限制
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '公共源导入已受限，仅管理员可操作。' }))
                return
            }
        }

        const sourcesDir = getSourceDir(username)
        const metaPath = path.join(sourcesDir, 'sources.json')

        // 窄门禁：与 handleUpload 同口径，只拦脏名 undefined，不误伤无 @name 的正常脚本
        const rawImportMetaName = String(metadata.name || '').trim()
        if (rawImportMetaName === 'undefined' || rawImportMetaName.startsWith('undefined（') || rawImportMetaName.startsWith('undefined(')) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, code: 'INVALID_SOURCE_NAME', error: '脚本 @name 不合法（undefined），请先修正脚本名称再导入' }))
            return
        }

        // 创建目录
        if (!fs.existsSync(sourcesDir)) {
            fs.mkdirSync(sourcesDir, { recursive: true })
        }

        // 生成唯一ID（可读的文件名）
        const displayName = metadata.name || filename || 'unknown_source'
        const id = generateId(metadata.name, filename || 'unknown_source')
        const scriptPath = path.join(sourcesDir, id)

        // 读取现有列表
        let sources: any[] = []
        if (fs.existsSync(metaPath)) {
            sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
        }

        // 检查是否已存在
        const existing = sources.find(s => s.id === id)
        if (existing) {
            throw nameExistsError(`源 "${displayName}" 已存在于 [${targetOwner}]`)
        }

        // 保存脚本文件
        fs.writeFileSync(scriptPath, content, 'utf-8')

        // 更新元数据
        sources.push({
            id,
            name: metadata.name || filename,
            version: metadata.version || '1.0.0',
            author: metadata.author || '未知',
            description: metadata.description || '',
            homepage: metadata.homepage || '',
            size: Buffer.byteLength(content, 'utf-8'),
            supportedSources, // 保存支持的源
            enabled: false,
            // 灌入后停用标签（同 upload，见该处注释）
            disableReason: 'after-import',
            uploadTime: new Date().toISOString(),
            sourceUrl: url,
            allowUnsafeVM: !!allowUnsafeVM,
            requireUnsafe: !!requireUnsafe
        })

        fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))

        // 仅增量加载新导入的源，避免重解析该用户空间中的全部音源
        await reloadSingleSource(targetOwner, id)

        // [音源巡检] 新导入的音源：立即逐个平台探测可用性（异步，不阻塞响应）
        probeNewSource(targetOwner, id)
        // 同名重导会撞上旧账本里残留的「已移除」标记（removedAt），不清理的话面板不显示这个源
        try { clearProbeRemoval(targetOwner, id) } catch { /* 清理失败不影响导入本身 */ }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, filename: displayName, id, metadata, supportedSources, owner: targetOwner, allowUnsafeVM: !!allowUnsafeVM }))
    } catch (err: any) {
        const isNameExists = !!(err && err.code === 'NAME_EXISTS')
        console.error('[自定义源] 导入失败:', err)
        res.writeHead(isNameExists ? 409 : 500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err.message, ...(isNameExists ? { code: 'NAME_EXISTS' } : {}) }))
    }
}

// 获取列表
// 如果提供了 username，返回 open + username 的源
// 如果没提供，只返回 open 的源
export async function handleList(req: IncomingMessage, res: ServerResponse, username: string) {
    const openSources: any[] = []
    const userSources: any[] = []

    // 1. 读取 Open 源
    const openSourcesDir = getSourceDir('open') // -> .../_open
    const openMetaPath = path.join(openSourcesDir, 'sources.json')

    if (fs.existsSync(openMetaPath)) {
        try {
            const parsedOpenSources = JSON.parse(fs.readFileSync(openMetaPath, 'utf-8'))
            parsedOpenSources.forEach((s: any) => {
                s.owner = 'open'
                s.isPublic = true
                openSources.push(s)
            })
        } catch (e) { }
    }

    // 2. 读取 User 源 (如果有)
    let userStates: Record<string, any> = {}
    const targetStatesOwner = (username && username !== 'default') ? username : 'open'
    const statesDir = getSourceDir(targetStatesOwner)
    const userStatesPath = path.join(statesDir, 'states.json')
    if (fs.existsSync(userStatesPath)) {
        try {
            userStates = JSON.parse(fs.readFileSync(userStatesPath, 'utf-8'))
        } catch (e) { }
    }

    if (username && username !== 'default') {
        const userSourcesDir = getSourceDir(username)
        const userMetaPath = path.join(userSourcesDir, 'sources.json')

        if (fs.existsSync(userMetaPath)) {
            try {
                const parsedUserSources = JSON.parse(fs.readFileSync(userMetaPath, 'utf-8'))
                parsedUserSources.forEach((s: any) => {
                    s.owner = username
                    s.isPublic = false
                    userSources.push(s)
                })
            } catch (e) { }
        }
    }

    // 合并列表：如果公开源和用户源存在相同ID，则排除公开源
    const allSources: any[] = []
    const userSourceIds = new Set(userSources.map(s => s.id))

    openSources.forEach((s: any) => {
        if (!userSourceIds.has(s.id)) {
            if (userStates[s.id] && typeof userStates[s.id].enabled === 'boolean') {
                s.enabled = userStates[s.id].enabled
            }
            allSources.push(s)
        }
    })

    allSources.push(...userSources)

    // 补充运行时状态及禁用平台配置
    // 按 owner 缓存 probe-status（getProbeStatusForOwner 每次都会同步 readFileSync，避免 122 个源读 122 次盘）
    const probeStatusCache = new Map<string, any>()
    const enrichedSources = allSources.map((source: any) => {
        // 合并运行时状态
        const status = getApiStatus(source.owner, source.id)
        if (status) {
            source.status = status.status
            source.error = status.error
            // vm2 加载失败的只读诊断：让前端把「可加白恢复」和「真坏源」区分开。
            // 与 guard/contract 一样只提示、不处置；无诊断时不写该字段（成功源/无判据源）。
            if (status.vmHint) {
                source.vmHint = status.vmHint
            }
            if (status.updateAlert) {
                source.updateAlert = status.updateAlert
            }
        }

        // 读取对应音源的禁用平台列表
        const stateObj = userStates[source.id] || (userStates[decodeURIComponent(source.id)]) || (userStates[encodeURIComponent(source.id)]) || {}
        source.disabledSources = Array.isArray(stateObj.disabledSources) ? stateObj.disabledSources : []
        // 透出「其中哪些是巡检自动关闭」：供 hunter 区分用户手动关平台与 sourceProbe 自动关平台。
        // 只取当前 disabledSources 与 platforms[p].autoDisabled 的交集（用户手动改回后 states.json 与 probe 标记可能短暂不一致）。
        source.autoDisabledSources = []
        try {
            const psOwner = source.owner || 'open'
            if (!probeStatusCache.has(psOwner)) probeStatusCache.set(psOwner, getProbeStatusForOwner(psOwner))
            const stAll = probeStatusCache.get(psOwner)
            const psOne = stAll && stAll.sources ? stAll.sources[source.id] : null
            if (psOne && psOne.removedAt === undefined && psOne.platforms) {
                source.autoDisabledSources = source.disabledSources.filter((p: any) => {
                    if (!p) return false
                    const key = Object.keys(psOne.platforms).find(k => k.toLowerCase() === String(p).toLowerCase())
                    return !!(key && psOne.platforms[key] && psOne.platforms[key].autoDisabled === true)
                })
            }
        } catch (e) { /* 读探针账本失败时退回空数组，不影响列表 */ }

        // 自检护栏的可疑特征标记：静态扫描只说明「可疑」，不足以据此禁用，
        // 所以这里只把结论交给前端展示，处置权留给用户。
        try {
            const flag = getFlagFor(source.owner, source.id)
            // 顺带把特征码翻成人话：列表角标与弹窗都用它，避免直接显示 infinite_loop 这种码
            if (flag) source.guard = { ...flag, reasonText: describeGuardReasons(flag.reasons) }
        } catch (e) { }

        // 协议契约自检：脚本 inited 时算出来的声明合规性。
        // 与上面的 guard（静态可疑特征）不同，这里判的是「声明能不能被宿主满足」——
        // 典型是多声明了 musicUrl 以外的动作。只提示、不禁用：能不能播由取链决定。
        try {
            const contract = getSourceContract(source.owner, source.id)
            if (contract) {
                source.contract = {
                    compliant: contract.compliant,
                    counts: contract.counts,
                    // 全量按码计数：issues 被截断到 6 条，前端按源聚合时要用这份真值
                    byCode: summarizeContractByCode(contract.issues),
                    // 列表里只给前 6 条，够看清是什么问题；完整报告用 error 日志看。
                    // 排序必须先做：warn 多的源会把 error 挤掉，面板就只剩「可忽略的提示」。
                    issues: prioritizeContractIssues(contract.issues, 6),
                    // 逐平台结论：面板要「把出问题的平台单独标灰」只能看这个。
                    // 之前只回整体 compliant，用户看得到「这个源不合规」却看不到是哪个平台，
                    // 只能翻 issues 文本猜。ok=false 仅为提示，不联动任何停用/删除。
                    platforms: contract.platforms,
                }
            }
        } catch (e) { }

        // 已隔离的音源必须能被看见：它被卸载后状态看起来只是「没生效」，
        // 不显示出来用户既不知道原因，也找不到恢复入口。
        try {
            const isolation = getIsolationFor(source.owner, source.id)
            if (isolation) {
                source.isolated = {
                    reason: isolation.reason,
                    // 人话原因：机器码（cpu_probe:16.7%）直接给用户看等于没说
                    reasonText: describeIsolationReason(isolation.reason),
                    level: isolation.level,
                    at: isolation.at,
                    source: isolation.source,
                    // 运行期判定会在 24h 后自动放行复核，前端据此给出「什么时候会自己好」
                    autoReleaseAt: isolation.source === 'probe'
                        ? new Date((Date.parse(isolation.at) || Date.now()) + ISOLATION_AUTO_RELEASE_MS).toISOString()
                        : null,
                }
            }
        } catch (e) { }

        // 降速运行：慢但仍然可用的源。它不是故障（源照样能取链），所以不能标成「已停用」，
        // 但要让人看得见 —— 否则用户会觉得「为什么这个源突然慢了一拍」。
        try {
            const throttle = getThrottle(source.owner, source.id)
            if (throttle && throttle.until > Date.now()) {
                source.throttled = {
                    worstSyncMs: throttle.worstSyncMs,
                    hits: throttle.hits,
                    at: throttle.lastAt,
                    autoRecoverAt: new Date(throttle.until).toISOString(),
                    reasonText: `脚本同步处理耗时 ${Math.round(throttle.worstSyncMs)}ms，已降速运行`
                        + `（同一时刻只处理一个请求、巡检排到队尾；不影响正常取链，到点自动恢复）`,
                }
            }
        } catch (e) { }

        return source
    })

    // 汽水/B站（2026-11-06 定稿）：不再注入「extra 虚拟条目」到设置列表 —— 它们的
    // 服务端实现转为账号通道角色（extraSources），脚本声明的 qs/bili 平台走脚本自己的
    // 条目展示与平台开关，与五大平台完全同待遇。

    // ===== 自定义合并后的排序逻辑 =====
    let targetOwner = (username && username !== 'default') ? username : 'open'
    let orderPath = path.join(getSourceDir(targetOwner), 'order.json')
    let order: string[] = []

    if (!fs.existsSync(orderPath) && targetOwner !== 'open') {
        // 未保存私有排序则尝试获取公开排序
        orderPath = path.join(getSourceDir('open'), 'order.json')
    }

    if (fs.existsSync(orderPath)) {
        try {
            order = JSON.parse(fs.readFileSync(orderPath, 'utf-8'))
        } catch (e) { }
    }

    if (order.length > 0) {
        const idToIndex = new Map(order.map((id, index) => [id, index]))
        enrichedSources.sort((a, b) => {
            // 永远保持“已启用”在前的分组逻辑
            if (a.enabled !== b.enabled) {
                return a.enabled ? -1 : 1
            }

            // 同组内根据保存的绝对顺序排序
            const indexA = idToIndex.has(a.id) ? idToIndex.get(a.id)! : 999999
            const indexB = idToIndex.has(b.id) ? idToIndex.get(b.id)! : 999999

            if (indexA !== indexB) {
                return indexA - indexB
            }
            return 0
        })
    } else {
        // 默认让启用的在前，禁用的在后
        enrichedSources.sort((a, b) => {
            if (a.enabled !== b.enabled) {
                return a.enabled ? -1 : 1
            }
            return 0
        })
    }

    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(enrichedSources))
}

// 启用/禁用
// 启用/禁用
export async function handleToggle(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const payload = JSON.parse(body)
        const { id, sourceId, enabled, username, allowUnsafeVM, reason } = payload
        const targetId = id || sourceId

        // 逐源 VM 白名单（方案甲）：用「键是否存在」而不是值来区分三种调用
        //   1. 普通启停：带 enabled、不带 allowUnsafeVM —— 保持原有启停语义
        //   2. 仅设置白名单：带 allowUnsafeVM(true/false)、不带 enabled —— 不翻转启停
        //   3. 旧调用：两者都带（例如 REQUIRE_UNSAFE_VM 确认后重试）—— 按原逻辑处理
        // 旧前端启停曾固定带 allowUnsafeVM:false；若按值判断，每次点启用/停用
        // 都会把已经加白的源悄悄移出白名单（旧注释担心的正是这个覆盖问题）。
        const hasEnabled = Object.prototype.hasOwnProperty.call(payload, 'enabled')
        const hasAllowUnsafeVM = Object.prototype.hasOwnProperty.call(payload, 'allowUnsafeVM')
        const vmOnly = hasAllowUnsafeVM && !hasEnabled

        let targetOwner = (username && username !== 'default') ? username : 'open'

        // 检查权限限制
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '公共源状态切换已受限，仅管理员可操作。' }))
                return
            }
        } else if (rejectCrossUserWrite(req, res, targetOwner)) {
            return
        }

        let sourcesDir = getSourceDir(targetOwner)
        let metaPath = path.join(sourcesDir, 'sources.json')

        let target: any = null
        let sources: any[] = []
        let isPublicSourceToggle = false

        if (!fs.existsSync(sourcesDir)) {
            fs.mkdirSync(sourcesDir, { recursive: true })
        }

        if (fs.existsSync(metaPath)) {
            sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
            target = sources.find((s: any) => s.id === targetId)
        }

        if (!target && targetOwner !== 'open') {
            // 尝试看看是否是普通用户在切换公共源
            const openSourcesDir = getSourceDir('open')
            const openMetaPath = path.join(openSourcesDir, 'sources.json')
            if (fs.existsSync(openMetaPath)) {
                const openSources = JSON.parse(fs.readFileSync(openMetaPath, 'utf-8'))
                const openTarget = openSources.find((s: any) => s.id === targetId)
                if (openTarget) {
                    target = openTarget
                    isPublicSourceToggle = true
                }
            }
        }

        if (!target) {
            const msg = targetId ? '源不存在（可能已被删除或属于其他用户）' : '缺少源 ID（id 或 sourceId）'
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, enabled: false, error: msg, message: msg }))
            return
        }

        // 核心安全逻辑：
        // 1. 如果正在执行的是公共源个人状态切换 (isPublicSourceToggle === true)
        //    则只需在 server.ts 层面保证用户已登录即可，不需要额外的管理员密码。
        // 2. 如果正在修改的是全局公共源 (targetOwner === 'open')
        //    则必须校验管理员密码。
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '权限不足：管理全局公开自定义源需要验证管理员身份。' }))
                return
            }
        }

        if (isPublicSourceToggle) {
            // 普通用户独立记录公开源的开启/关闭状态，不修改公开源属性
            const userStatesPath = path.join(sourcesDir, 'states.json')
            let states: any = {}
            if (fs.existsSync(userStatesPath)) {
                try { states = JSON.parse(fs.readFileSync(userStatesPath, 'utf-8')) } catch (e) { }
            }
            if (!states[targetId]) states[targetId] = {}
            states[targetId].enabled = enabled !== undefined ? enabled : !(states[targetId].enabled ?? target.enabled)
            fs.writeFileSync(userStatesPath, JSON.stringify(states, null, 2))

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: true, enabled: states[targetId].enabled }))
            return
        }

        const oldEnabled = target.enabled
        const oldAllowUnsafeVM = !!target.allowUnsafeVM
        // 回滚要把停用原因标签一起复原，否则启用失败回滚后标签被永久擦除：
        // hunter 侧 after-import 豁免失效会把它误判成「用户主动停用」并冻结 24h，
        // lxserver 自己的停用源复检也会把它归一成 manual 而永不重探。
        const oldDisableReason: DisableReason | undefined = target.disableReason

        // 已被护栏隔离的源不会被加载：这里若把 enabled 写成 true，接口照样回 success，
        // 前端还会弹「已启用」，但取链时仍被 shouldSkipSource 拦下 —— 典型的假成功。
        // 启用时先查隔离记录，命中就明确拒绝，把用户引到「解除隔离」面板（前端按 isolated 处理）。
        if (enabled === true) {
            const isolation = getIsolationFor(targetOwner, targetId)
                || getIsolationFor(target.owner || 'open', targetId)
            if (isolation) {
                const reasonText = describeIsolationReason(isolation.reason)
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({
                    success: false,
                    isolated: true,
                    reason: isolation.reason,
                    reasonText,
                    message: `该音源正被自检护栏隔离（${reasonText}），需先解除隔离才能启用。`,
                }))
                return
            }
        }

        // 核心安全校验：涉及 VM 白名单（开启、关闭、或当前已在白名单内）都要管理员密码。
        // 关闭时 target.allowUnsafeVM 仍为 true，因此同样落在这里；白名单是降隔离路径，
        // 收紧与放开都不允许匿名操作。
        if (target.allowUnsafeVM || allowUnsafeVM === true || (hasAllowUnsafeVM && allowUnsafeVM === false)) {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '开启/运行 VM 模式脚本需要验证管理员身份。' }))
                return
            }
        }

        // 逐源白名单可开可关：显式传 false 也写回（方案甲）。
        // 只认「键存在」，没传就完全不碰，避免普通启停把白名单误清掉。
        if (hasAllowUnsafeVM) target.allowUnsafeVM = allowUnsafeVM === true

        // 仅设置白名单时不翻转 enabled；普通启停沿用原语义。
        if (hasEnabled) {
            target.enabled = enabled
        } else if (!vmOnly) {
            target.enabled = !target.enabled
        }

        // 停用原因标签（v1.5.55 停用源复检机制）：
        // 停用时写标签——调用方显式声明的 after-import 才采纳，其余一律 manual（最安全缺省）；
        // 启用时清标签（无论之前是谁停的）。hunter 的 serverVeto 只对
        // manual/probe-dead/无标签的停用源打标，after-import 源可以放心重灌。
        // 「仅设置白名单」没有改启用状态，不能顺手重写 disableReason，
        // 否则 hunter 灌入后标了 after-import 的停用源会被误改成 manual。
        if (!vmOnly) {
            if (target.enabled) {
                delete target.disableReason
            } else {
                target.disableReason = reason === 'after-import' ? 'after-import' : 'manual'
            }
        }

        fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))

        // 仅重新解析被切换的音源，其他音源实例、定时器和请求均保持不变
        try {
            const reloadRes: any = await reloadSingleSource(targetOwner, targetId)

            // 如果是尝试启用，检查启用后的实时状态（仅切白名单不算启用，跳过）
            if (target.enabled && !vmOnly) {
                const status = getApiStatus(targetOwner, targetId)
                const isRequireUnsafe = !allowUnsafeVM && !oldAllowUnsafeVM && !!(status && status.status === 'failed' && status.error && (
                    status.error === 'REQUIRE_UNSAFE_VM' ||
                    status.error.includes('初始化超时') ||
                    status.error.includes('timeout')
                ))
                if (isRequireUnsafe) {
                    console.warn(`[自定义源] 开启目标 ${targetId} 时触发超时或依赖 REQUIRE_UNSAFE_VM，已回滚...`)
                    // 回滚状态：loadOneSourceInner 对 enabled=false 的源直接跳过并卸载，落盘 false 后 reload 即完成卸载与清状态
                    target.enabled = false
                    target.allowUnsafeVM = oldAllowUnsafeVM
                    target.disableReason = (oldEnabled === false && oldDisableReason !== undefined) ? oldDisableReason : 'load-failed'
                    fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))
                    await reloadSingleSource(targetOwner, targetId)

                    // 如果系统已禁用 VM 模式，直接提示已禁用
                    if (!global.lx.config['system.allowUnsafeVM']) {
                        res.writeHead(200, { 'Content-Type': 'application/json' })
                        res.end(JSON.stringify({ success: false, disabledVM: true, error: 'VM_DISABLED', message: '已禁用VM。该脚本需要原生 VM 模式运行，但服务器后台已禁用 VM 模式。' }))
                        return
                    }

                    res.writeHead(200, { 'Content-Type': 'application/json' })
                    res.end(JSON.stringify({ success: false, requireUnsafe: true, message: '该脚本需要原生 VM 模式运行，可能存在安全风险，是否继续？' }))
                    return
                }

                // 通用失败回滚：reloadSingleSource 内部 catch 只把 apiStatus 置 failed（不抛异常、甚至回 success:true），
                // 若不查 status.status !== 'success'，CONTRACT_ERROR 等加载失败源会落盘 enabled:true 假启用。
                if ((reloadRes && reloadRes.success === false) || !status || status.status !== 'success') {
                    const errMsg = (status && status.error) || (reloadRes && reloadRes.error) || '脚本加载失败'
                    console.warn(`[自定义源] 开启目标 ${targetId} 加载失败（${errMsg}），已回滚为停用...`)
                    target.enabled = false
                    target.allowUnsafeVM = oldAllowUnsafeVM
                    target.disableReason = (oldEnabled === false && oldDisableReason !== undefined) ? oldDisableReason : 'load-failed'
                    fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))
                    await reloadSingleSource(targetOwner, targetId)
                    res.writeHead(200, { 'Content-Type': 'application/json' })
                    res.end(JSON.stringify({ success: false, enabled: false, error: errMsg, message: '启用失败（已回滚）：' + errMsg }))
                    return
                }
            }

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify(vmOnly
                ? {
                    success: true,
                    enabled: target.enabled,
                    allowUnsafeVM: !!target.allowUnsafeVM,
                    // 逐源白名单必须叠加全局总闸才生效，回给前端用于提示「加了也没用」
                    vmGloballyEnabled: !!global.lx.config['system.allowUnsafeVM'],
                }
                : { success: true, enabled: target.enabled }))
        } catch (e: any) {
            // 增量加载失败会记录 status，并通过状态检测与回滚逻辑处理
            const isRequireUnsafe = !vmOnly && !allowUnsafeVM && !oldAllowUnsafeVM && !!(e && e.message && (
                e.message === 'REQUIRE_UNSAFE_VM' ||
                e.message.includes('初始化超时') ||
                e.message.includes('timeout')
            ))
            // 走到这里说明 reloadSingleSource 抛了异常：上面第 824 行已经落过盘
            // （enabled 已改、启用时 disableReason 已被 delete），这里若不恢复，落库状态就停在
            // 「enabled=true 但标签没了」的半成品上 —— 标签擦除的第二条路径。
            // 保守口径与主回滚一致：原本有标签复原原标签；原本无标签且这次是在启用才落
            // load-failed（停用路径原本就无标签，不能凭空造一个 load-failed）。
            // 注意：必须在改 target.enabled 之前先记下「这次操作想把它改成什么」，
            // 否则恢复后 target.enabled 已回到旧值，判断会错位。
            // 只恢复状态，不改异常语义：仍然 throw e，交给外层 500 分支把错误回给前端。
            const turningOn = !vmOnly && target.enabled === true
            target.enabled = turningOn ? false : oldEnabled
            target.allowUnsafeVM = oldAllowUnsafeVM
            if (turningOn) {
                target.disableReason = (oldEnabled === false && oldDisableReason !== undefined) ? oldDisableReason : 'load-failed'
            } else if (oldDisableReason !== undefined) {
                target.disableReason = oldDisableReason
            } else {
                // 操作前本就没有标签（例如原本启用、这次是想停用）：完整复原 = 连停用时写下的
                // manual 一起去掉，否则回滚后凭空多出一个 manual，与操作前状态不符。
                delete target.disableReason
            }
            try {
                fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))
            } catch (writeErr: any) {
                console.error('[自定义源] 回滚落盘失败:', writeErr && writeErr.message ? writeErr.message : writeErr)
            }
            if (isRequireUnsafe) {
                res.writeHead(200, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, requireUnsafe: true, message: '该脚本需要原生 VM 模式运行，可能存在安全风险，是否继续？' }))
                return
            }
            throw e
        }
    } catch (err: any) {
        console.warn('[自定义源] 状态切换异常:', err?.message || err)
        const msg = err?.message || String(err)
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, enabled: false, error: msg, message: '操作失败：' + msg }))
    }
}

// 拖拽排序，更新 sources.json 中源的顺序
export async function handleReorder(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { username, sourceIds } = JSON.parse(body)

        if (!Array.isArray(sourceIds)) {
            throw new Error('sourceIds must be an array')
        }

        let targetOwner = (username && username !== 'default') ? username : 'open'

        // 检查权限限制 (公开源排序)
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '公共源排序已受限，仅管理员可操作。' }))
                return
            }
        } else if (rejectCrossUserWrite(req, res, targetOwner)) {
            return
        }

        let sourcesDir = getSourceDir(targetOwner)
        let metaPath = path.join(sourcesDir, 'sources.json')
        let orderPath = path.join(sourcesDir, 'order.json')

        if (!fs.existsSync(sourcesDir)) {
            fs.mkdirSync(sourcesDir, { recursive: true })
        }

        // 保存混合列表的绝对顺序到 order.json（用于 handleList 展示排序）
        fs.writeFileSync(orderPath, JSON.stringify(sourceIds, null, 2))

        // 同时尝试重排各自存在的 sources.json；用户无私有清单时同步更新公开清单

        if (fs.existsSync(metaPath)) {
            const sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
            const currentSourcesMap = new Map(sources.map((s: any) => [s.id, s]))
            const newSources: any[] = []

            for (const id of sourceIds) {
                if (currentSourcesMap.has(id)) {
                    newSources.push(currentSourcesMap.get(id))
                    currentSourcesMap.delete(id)
                }
            }
            for (const [id, source] of currentSourcesMap) {
                newSources.push(source)
            }
            fs.writeFileSync(metaPath, JSON.stringify(newSources, null, 2))
        } else if (targetOwner !== 'open') {
            // 用户没有私有源时，重排 open 的 sources.json
            const openSourcesDir = getSourceDir('open')
            const openMetaPath = path.join(openSourcesDir, 'sources.json')
            const openOrderPath = path.join(openSourcesDir, 'order.json')
            if (fs.existsSync(openMetaPath)) {
                const sources = JSON.parse(fs.readFileSync(openMetaPath, 'utf-8'))
                const currentSourcesMap = new Map(sources.map((s: any) => [s.id, s]))
                const newSources: any[] = []

                for (const id of sourceIds) {
                    if (currentSourcesMap.has(id)) {
                        newSources.push(currentSourcesMap.get(id))
                        currentSourcesMap.delete(id)
                    }
                }
                for (const [id, source] of currentSourcesMap) {
                    newSources.push(source)
                }
                fs.writeFileSync(openMetaPath, JSON.stringify(newSources, null, 2))
                // 同时把 order.json 写入 open 目录，供 loadSourcesFromDir 下次启动时按序加载
                fs.writeFileSync(openOrderPath, JSON.stringify(sourceIds, null, 2))
            }
        }

        // 排序只改变查找优先级：更新 Map 顺序即可，无需重新解析脚本
        applyOrderToLoadedApis(sourceIds)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true }))
    } catch (err: any) {
        console.error('[自定义源] 排序保存异常:', err)
        res.writeHead(500)
        res.end(err.message)
    }
}

// 删除
export async function handleDelete(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { id, sourceId, username, mode, trashedBy } = JSON.parse(body)
        const targetId = id || sourceId

        // 查找逻辑同 Toggle
        let targetOwner = (username && username !== 'default') ? username : 'open'

        // 检查权限限制
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '公共源删除已受限，仅管理员可操作。' }))
                return
            }
        } else if (rejectCrossUserWrite(req, res, targetOwner)) {
            return
        }

        let sourcesDir = getSourceDir(targetOwner)
        let metaPath = path.join(sourcesDir, 'sources.json')

        // 尝试定位源
        let found = false
        let sources = []

        if (fs.existsSync(metaPath)) {
            sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8'))
            if (sources.find((s: any) => s.id === targetId)) {
                found = true
            }
        }

        if (!found && targetOwner !== 'open') {
            const openSourcesDir = getSourceDir('open')
            const openMetaPath = path.join(openSourcesDir, 'sources.json')

            if (fs.existsSync(openMetaPath)) {
                const openSources = JSON.parse(fs.readFileSync(openMetaPath, 'utf-8'))
                if (openSources.find((s: any) => s.id === targetId)) {
                    targetOwner = 'open'
                    sourcesDir = openSourcesDir
                    metaPath = openMetaPath
                    sources = openSources
                    found = true
                }
            }
        }

        if (!found) {
            throw new Error('源不存在')
        }

        // 核心安全逻辑：删除全局公开源必须校验管理员权限
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '权限不足：删除全局公共源需要验证管理员身份。' }))
                return
            }
        }

        const scriptPath = path.join(sourcesDir, targetId)
        const removedEntry = sources.find((s: any) => s.id === targetId)
        sources = sources.filter((s: any) => s.id !== targetId)

        // 删除默认移入回收站（误删可恢复）；用户明确选「直接删除」时才真删。
        // 之前一律 unlink，点错一次就得重新上传 + 重新配平台。
        if (mode === 'purge') {
            if (fs.existsSync(scriptPath)) fs.unlinkSync(scriptPath)
            // 回收站里如果还留着同名旧备份，一并清掉，避免用户以为「我删过了它怎么还在」
            removeTrashCopies(targetOwner, targetId)
        } else if (fs.existsSync(scriptPath)) {
            moveScriptToTrash(targetOwner, targetId, {
                by: 'manual',
                entry: removedEntry,
                reason: trashedBy === 'replace' ? '同名替换删除（新版覆盖）' : '用户手动删除',
            })
        }

        fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))

        // 重新初始化
        unloadSource(targetOwner, targetId)

        // 巡检账本同步剪除：不删的话 /health 快照会一直挂着这个源的幽灵行
        // （2026-11-06 实测 gdstudio 删回回收站后 details 仍报 5 行，且永不自愈）
        try {
            removeProbeStatus(targetOwner, targetId, mode === 'purge'
                ? '删除接口删除（永久删除）'
                : '删除接口删除（进回收站）')
        } catch { /* 清理失败不影响删除本身 */ }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true }))
    } catch (err: any) {
        console.error('[自定义源] 删除异常:', err)
        res.writeHead(500)
        res.end(err.message)
    }
}

/** 已注册用户名（与 sourceProbe 的 registeredUsers 同源） */
const registeredUsers = (): string[] => {
    const users = (global.lx && global.lx.config && global.lx.config.users) || []
    return users.map((u: any) => u && u.name).filter((n: any): n is string => !!n)
}

/**
 * 改一个音源的 disabledSources 需要落盘到哪些空间。
 *
 * 列表接口只按「请求者自己的空间」读 states.json，所以公开源只写 _open 的话，
 * 管理员登录状态下反而看不到自己的改动 —— 这正是「平台开关对公开源不生效」的
 * 另一半原因。这里与巡检（sourceProbe.stateSpacesFor）保持一致：
 * 公开源覆盖「公开空间 + 每个已注册用户空间」。
 */
const stateSpacesFor = (owner: string): string[] =>
    owner === 'open' ? ['open', ...registeredUsers()] : [owner]

/** 越权防护：已认证用户只允许改动自己名下的空间（管理员密码可豁免） */
const rejectCrossUserWrite = (req: IncomingMessage, res: ServerResponse, targetOwner: string): boolean => {
    if (targetOwner === 'open') return false
    const me = verifyUser(req)
    // 未认证请求不做收紧：由各 handler 的 open 分支与公开访问限制把关，
    // 避免在开放部署下把原本可用的场景一刀切掉
    if (!me) return false
    if (me === targetOwner) return false
    if (req.headers['x-frontend-auth'] === global.lx.config['admin.password']) return false
    res.writeHead(403, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: false, error: `权限不足：不允许修改用户 ${targetOwner} 的自定义源。` }))
    return true
}

const writeDisabledSources = (spaces: string[], targetId: string, disabled: string[]): string => {
    let matchedKey = targetId
    for (const space of spaces) {
        const dir = getSourceDir(space)
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
        const statesPath = path.join(dir, 'states.json')
        let states: Record<string, any> = {}
        if (fs.existsSync(statesPath)) {
            try { states = JSON.parse(fs.readFileSync(statesPath, 'utf-8')) } catch (e) { }
        }

        // 兼容原名、解码后或编码后的 key
        let key = targetId
        if (!states[key]) {
            try {
                const decoded = decodeURIComponent(targetId)
                if (states[decoded]) key = decoded
            } catch (e) { }
        }
        if (!states[key]) {
            try {
                const encoded = encodeURIComponent(targetId)
                if (states[encoded]) key = encoded
            } catch (e) { }
        }
        if (!states[key]) states[key] = {}

        states[key].disabledSources = disabled
        fs.writeFileSync(statesPath, JSON.stringify(states, null, 2), 'utf-8')
        if (space === spaces[0]) matchedKey = key
    }
    return matchedKey
}

// 更新音源的平台配置 (关闭/开启部分平台)
export async function handleUpdatePlatforms(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { id, sourceId, username, disabledSources } = JSON.parse(body)
        const targetId = id || sourceId

        if (!targetId) {
            throw new Error('缺少音源ID')
        }

        let targetOwner = (username && username !== 'default') ? username : 'open'

        // 核心安全逻辑：如果是全局公开源且为 open 模式，需要验证管理员身份
        if (targetOwner === 'open') {
            const auth = req.headers['x-frontend-auth']
            if (auth !== global.lx.config['admin.password']) {
                res.writeHead(403, { 'Content-Type': 'application/json' })
                res.end(JSON.stringify({ success: false, error: '权限不足：修改全局公开源平台配置需要管理员身份。' }))
                return
            }
        } else if (rejectCrossUserWrite(req, res, targetOwner)) {
            return
        }

        const disabled = Array.isArray(disabledSources) ? disabledSources : []
        const matchedKey = writeDisabledSources(stateSpacesFor(targetOwner), targetId, disabled)

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
            success: true,
            id: matchedKey,
            disabledSources: disabled
        }))
    } catch (error: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: error.message }))
    }
}

// ============================ 回收站 ============================
//
// 之前只有「移入」没有「查看」：巡检把源挪进 .trash/ 后用户既看不到、也恢复不了，
// 手动删除更是直接 unlink 永久丢失。这里补齐 list / restore / purge 三个动作。

const resolveOwner = (username?: string | null): string =>
    (username && username !== 'default') ? username : 'open'

/** 回收站统一鉴权：管理员全通；公开空间只给管理员；个人空间必须本人登录 */
const guardTrashAccess = (req: IncomingMessage, res: ServerResponse, owner: string): boolean => {
    if (req.headers['x-frontend-auth'] === global.lx.config['admin.password']) return true
    if (owner === 'open') {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: '权限不足：公开音源的回收站仅管理员可操作。' }))
        return false
    }
    // 不能复用 rejectCrossUserWrite：它在「未认证」时是放行的（那是为了不阻断开放部署的既有场景），
    // 用在回收站上就等于谁都能列出别人删了什么。
    const me = verifyUser(req)
    if (me !== owner) {
        res.writeHead(403, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: '权限不足：请登录后查看自己的回收站。' }))
        return false
    }
    return true
}

export async function handleTrashList(req: IncomingMessage, res: ServerResponse, username?: string) {
    const owner = resolveOwner(username)
    if (!guardTrashAccess(req, res, owner)) return
    const items = listTrash(owner)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ success: true, owner, items }))
}

export async function handleTrashRestore(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { username, file } = JSON.parse(body || '{}')
        const owner = resolveOwner(username)
        if (!guardTrashAccess(req, res, owner)) return

        const got = takeFromTrash(owner, file)
        if ('error' in got) {
            res.writeHead(404, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: got.error }))
            return
        }

        const sourcesDir = getSourceDir(owner)
        if (!fs.existsSync(sourcesDir)) fs.mkdirSync(sourcesDir, { recursive: true })
        const metaPath = path.join(sourcesDir, 'sources.json')
        let sources: any[] = []
        if (fs.existsSync(metaPath)) {
            try { sources = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) } catch { sources = [] }
        }

        // 老回收站文件没有 meta：现场解析脚本头拿名称/作者，支持平台留空（前端显示「未知支持源」）
        const realId = path.basename(got.scriptPath)
        if (sources.some(s => s && s.id === realId)) {
            res.writeHead(409, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ success: false, error: `同名音源 ${realId} 已存在，请先删除现有条目再恢复。` }))
            return
        }

        let entry = got.entry
        if (!entry) {
            let content = ''
            try { content = fs.readFileSync(got.scriptPath, 'utf-8') } catch { }
            const md = extractMetadata(content)
            entry = {
                id: realId,
                name: md.name || realId,
                version: md.version || '1.0.0',
                author: md.author || '未知',
                description: md.description || '',
                homepage: md.homepage || '',
                size: Buffer.byteLength(content, 'utf-8'),
                supportedSources: [],
                enabled: false,
                uploadTime: new Date().toISOString(),
            }
        } else {
            entry = { ...entry, id: realId }
        }
        entry.id = realId

        sources.push(entry)
        fs.writeFileSync(metaPath, JSON.stringify(sources, null, 2))

        try { await reloadSingleSource(owner, realId) } catch (e: any) {
            console.warn(`[回收站] 恢复后重载失败 (${owner}/${realId}): ${e?.message || e}`)
        }
        // 恢复的音源默认关闭：先让用户在列表里确认平台与状态，再手动启用，避免一恢复就参与取链
        probeNewSource(owner, realId)
        // 清掉巡检账本里的「已移除」标记与失效计时：不清理的话面板上看不到这个源、
        // 也永远不会再次参与「全平台失效自动移除」的判定
        try { clearProbeRemoval(owner, realId) } catch { /* 清理失败不影响恢复本身 */ }

        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, id: realId, name: entry.name, enabled: !!entry.enabled }))
    } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err.message }))
    }
}

export async function handleTrashPurge(req: IncomingMessage, res: ServerResponse) {
    try {
        const body = await readBody(req)
        const { username, file, all } = JSON.parse(body || '{}')
        const owner = resolveOwner(username)
        if (!guardTrashAccess(req, res, owner)) return

        // 清空前先算好要删哪些源，成功后把它们的巡检账本条目一并剪除（防幽灵行）
        const items = listTrash(owner)
        const victims = all ? items : items.filter(i => i.file === file)
        const removed = purgeTrash(owner, all ? undefined : file)
        for (const v of victims) {
            try { removeProbeStatus(owner, v.id, '回收站清空') } catch { /* 清理失败不影响清空本身 */ }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: true, removed }))
    } catch (err: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ success: false, error: err.message }))
    }
}
