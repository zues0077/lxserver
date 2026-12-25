/**
 * 有声书离线缓存管理抽屉分组（渲染在现有 #download-drawer 内，与音乐下载区分）。
 * 状态来自 /api/music/audiobook/offline/books 与服务端下载队列；不新增 view- 前缀 DOM。
 */
(function () {
  'use strict'
  const el = () => document.getElementById('audiobook-offline-list')
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  async function refresh() {
    const box = el()
    if (!box) return
    try {
      const auth = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}
      const res = await fetch('/api/music/audiobook/offline/books', { headers: auth })
      if (!res.ok) { box.textContent = '有声书缓存列表需要登录查看'; return }
      const data = await res.json()
      const books = (data && data.books) || []
      if (!books.length) { box.innerHTML = '暂无有声书缓存'; return }
      box.innerHTML = books.map(b => `<div class="flex items-center gap-2 px-2 py-1.5 rounded t-bg-main">
        <span class="flex-1 truncate">${esc(b.bookTitle || b.bookId)}</span>
        <span class="text-[10px] t-text-muted">${esc(b.source)} · ${b.chapterCount} 集 · ${(b.totalBytes / 1024 / 1024).toFixed(1)} MB</span>
        <button onclick="window.AudiobookOfflineManager.removeBook('${esc(b.source)}','${esc(b.bookId)}','${esc(b.bookTitle || '')}')"
          title="删除该书离线缓存" class="text-red-500 hover:text-red-400"><i class="fas fa-trash"></i></button>
      </div>`).join('')
    } catch (_) { box.textContent = '有声书缓存列表加载失败' }
  }
  async function removeBook(source, bookId, bookTitle) {
    if (!confirm(`删除《${bookTitle || bookId}》的服务器离线缓存？`)) return
    try {
      const auth = (typeof window.getUserAuthHeaders === 'function') ? window.getUserAuthHeaders() : {}
      const q = new URLSearchParams({ source, bookId, bookTitle })
      await fetch('/api/music/audiobook/offline/book?' + q.toString(), { method: 'DELETE', headers: auth })
      await refresh()
    } catch (e) { console.warn('[有声书离线] 删除失败', e) }
  }
  window.AudiobookOfflineManager = { refresh, removeBook }
})()
