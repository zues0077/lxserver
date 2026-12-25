/* 有声书离线缓存选集面板（替换 confirm/prompt，复用现有 t-bg/t-border 样式） */
(function () {
  'use strict'
  let mask = null
  let selected = new Set()
  let current = null

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
  }
  function close() {
    if (mask) mask.remove()
    mask = null
    current = null
  }
  function render() {
    if (!mask || !current) return
    const { book, chapters, onConfirm } = current
    const list = document.getElementById('ab-offline-panel-list')
    if (!list) return
    list.innerHTML = chapters.map((c, i) => {
      const idx = String(i)
      const on = selected.has(idx)
      return `<label class="flex items-center gap-2 px-2 py-1.5 border-b t-border-main cursor-pointer hover:t-bg-main">
        <input type="checkbox" data-idx="${idx}" ${on ? 'checked' : ''} class="ab-offline-cb accent-emerald-500">
        <span class="w-6 text-xs t-text-muted">${i + 1}</span>
        <span class="flex-1 text-xs truncate">${esc(c.title || `第${i + 1}集`)}</span>
        ${c.duration ? `<span class="text-[10px] t-text-muted">${esc(c.duration)}</span>` : ''}
      </label>`
    }).join('')
    list.querySelectorAll('.ab-offline-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(cb.dataset.idx)
        else selected.delete(cb.dataset.idx)
        updateStat()
      })
    })
    updateStat()
  }
  function updateStat() {
    const stat = document.getElementById('ab-offline-panel-stat')
    if (!stat || !current) return
    const dur = current.chapters.reduce((a, c, i) => a + (selected.has(String(i)) ? (Number(c.durationSec) || 0) : 0), 0)
    const mb = Math.round((dur * 24000 + selected.size * 2 * 1024 * 1024) / 1024 / 1024)
    stat.textContent = `已选 ${selected.size} 集 · 预计 ≈ ${mb} MB`
  }
  function open(opts) {
    close()
    current = opts
    selected = new Set((opts.initialIndices || []).map(String))
    mask = document.createElement('div')
    mask.id = 'ab-offline-panel'
    mask.className = 'fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4'
    mask.innerHTML = `<div class="w-full max-w-lg max-h-[80vh] flex flex-col rounded-xl t-bg-panel border t-border-main shadow-2xl">
      <div class="p-4 border-b t-border-main flex items-center justify-between">
        <div>
          <h3 class="text-sm font-bold t-text-main">离线缓存 · ${esc(opts.book.title || '')}</h3>
          <p class="text-[11px] t-text-muted mt-0.5">仅免费整集；保存到服务器独立有声书目录（按插件 / 书名 / 集序）</p>
        </div>
        <button id="ab-offline-close" class="p-1 t-text-muted hover:text-red-500"><i class="fas fa-times"></i></button>
      </div>
      <div class="px-4 py-2 flex items-center gap-2 border-b t-border-main text-xs">
        <button data-act="next20" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">后续 20 集</button>
        <button data-act="first20" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">前 20 集</button>
        <button data-act="all" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">全选（最多 20 集）</button>
        <button data-act="none" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">清空</button>
      </div>
      <div id="ab-offline-panel-list" class="flex-1 overflow-y-auto custom-scrollbar px-4"></div>
      <div class="p-4 border-t t-border-main flex items-center justify-between">
        <span id="ab-offline-panel-stat" class="text-xs t-text-muted"></span>
        <div class="flex gap-2">
          <button id="ab-offline-cancel" class="px-3 py-1.5 text-xs rounded t-bg-main t-text-main">取消</button>
          <button id="ab-offline-ok" class="px-3 py-1.5 text-xs rounded bg-emerald-500 text-white">开始缓存</button>
        </div>
      </div>
    </div>`
    document.body.appendChild(mask)
    mask.querySelector('#ab-offline-close').onclick = close
    mask.querySelector('#ab-offline-cancel').onclick = close
    mask.querySelector('#ab-offline-ok').onclick = () => {
      const chosen = opts.chapters.filter((_, i) => selected.has(String(i)))
      close()
      if (chosen.length) opts.onConfirm(chosen)
    }
    mask.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = () => {
        const n = opts.chapters.length
        selected = new Set()
        if (btn.dataset.act === 'next20') for (let i = 0; i < Math.min(20, n); i++) selected.add(String(i))
        else if (btn.dataset.act === 'first20') for (let i = Math.max(0, n - 20); i < n; i++) selected.add(String(i))
        else if (btn.dataset.act === 'all') for (let i = 0; i < Math.min(20, n); i++) selected.add(String(i))
        render()
      }
    })
    render()
  }
  window.AudiobookOfflinePanel = { open, close }
})()
