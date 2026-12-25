/**
 * 有声书离线缓存管理抽屉分组（渲染在现有 #download-drawer 内，与音乐下载区分）。
 * 状态来自 /api/music/audiobook/offline/books 与服务端下载队列；不新增 view- 前缀 DOM。
 */
(function () {
  'use strict'
  const el = () => document.getElementById('audiobook-offline-list')
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  const auth = () => (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}
  async function refresh() {
    const box = el()
    if (!box) return
    try {
      const [booksRes, queueRes] = await Promise.all([
        fetch('/api/music/audiobook/offline/books', { headers: auth() }),
        fetch('/api/music/cache/queue', { headers: auth() }),
      ])
      if (!booksRes.ok) { box.textContent = '有声书缓存列表需要登录查看'; return }
      const data = await booksRes.json()
      const books = (data && data.books) || []
      const usage = data && data.usage || {}
      const queue = queueRes.ok ? ((await queueRes.json()).data || []) : []
      const active = queue.filter(t => t.courseKind === 'audiobook')
      const queued = active.filter(t => ['waiting', 'downloading', 'tagging', 'paused'].includes(t.status))
      const failed = active.filter(t => t.status === 'error')
      const usageLine = usage.limitBytes
        ? `${(usage.usedBytes / 1024 / 1024 / 1024).toFixed(2)} / ${(usage.limitBytes / 1024 / 1024 / 1024).toFixed(0)} GB`
        : ''
      let html = ''
      if (usageLine) html += `<div class="px-2 py-1 text-[10px] t-text-muted">独立目录占用 ${usageLine} · 已缓存 ${usage.chapters || 0} 集</div>`
      if (queued.length) {
        html += `<div class="px-2 py-1 text-[11px] font-semibold text-sky-500">排队中 / 下载中（${queued.length}）</div>`
        html += queued.slice(0, 10).map(t => `<div class="flex items-center gap-2 px-2 py-1 rounded t-bg-main">
          <span class="flex-1 truncate">${esc((t.offlineMeta && t.offlineMeta.chapterTitle) || t.songInfo?.name || t.id)}</span>
          <span class="text-[10px] t-text-muted">${esc(t.status)} ${t.progress || 0}%</span>
        </div>`).join('')
      }
      if (failed.length) {
        html += `<div class="px-2 py-1 text-[11px] font-semibold text-red-500 flex items-center justify-between">
          <span>失败（${failed.length}）</span>
          <button onclick="window.AudiobookOfflineManager.retryFailed()" class="text-blue-500 hover:text-blue-400">重试失败集</button>
        </div>`
        html += failed.slice(0, 5).map(t => `<div class="flex items-center gap-2 px-2 py-1 rounded t-bg-main">
          <span class="flex-1 truncate" title="${esc(t.errorMsg || '')}">${esc((t.offlineMeta && t.offlineMeta.chapterTitle) || t.songInfo?.name || t.id)}</span>
          <span class="text-[10px] text-red-400 truncate max-w-[140px]">${esc(t.errorMsg || '失败')}</span>
        </div>`).join('')
      }
      if (!books.length && !active.length) { box.innerHTML = '暂无有声书缓存'; return }
      if (books.length) {
        html += `<div class="px-2 py-1 text-[11px] font-semibold t-text-main">已缓存书籍（${books.length}）</div>`
        html += books.map(b => `<div class="flex items-center gap-2 px-2 py-1.5 rounded t-bg-main">
          <span class="flex-1 truncate">${esc(b.bookTitle || b.bookId)}</span>
          <span class="text-[10px] t-text-muted">${esc(b.source)} · ${b.chapterCount} 集 · ${(b.totalBytes / 1024 / 1024).toFixed(1)} MB</span>
          <button onclick="window.AudiobookOfflineManager.removeBook('${esc(b.source)}','${esc(b.bookId)}','${esc(b.bookTitle || '')}')"
            title="删除该书离线缓存" class="text-red-500 hover:text-red-400"><i class="fas fa-trash"></i></button>
        </div>`).join('')
      }
      box.innerHTML = html
    } catch (_) { box.textContent = '有声书缓存列表加载失败' }
  }
  async function removeBook(source, bookId, bookTitle) {
    if (!confirm(`删除《${bookTitle || bookId}》的服务器离线缓存？`)) return
    try {
      const q = new URLSearchParams({ source, bookId, bookTitle })
      await fetch('/api/music/audiobook/offline/book?' + q.toString(), { method: 'DELETE', headers: auth() })
      await refresh()
    } catch (e) { console.warn('[有声书离线] 删除失败', e) }
  }
  async function retryFailed() {
    try {
      const q = await fetch('/api/music/cache/queue', { headers: auth() })
      const queue = q.ok ? ((await q.json()).data || []) : []
      const ids = queue.filter(t => t.courseKind === 'audiobook' && t.status === 'error').map(t => t.id)
      for (const id of ids) {
        await fetch('/api/music/cache/queue/resume', {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...auth() },
          body: JSON.stringify({ id }),
        })
      }
      await refresh()
    } catch (e) { console.warn('[有声书离线] 重试失败', e) }
  }
  window.AudiobookOfflineManager = { refresh, removeBook, retryFailed }
})()
