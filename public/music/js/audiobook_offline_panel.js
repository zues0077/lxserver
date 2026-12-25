/* 有声书离线缓存选集面板（区间 + 勾选，复用现有 t-bg/t-border 样式，不新增 view- 前缀 DOM） */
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
  function clampSelection() {
    if (!current) return
    const limit = current.maxPerEnqueue || 20
    if (selected.size <= limit) return
    const keep = new Set()
    for (const i of selected) {
      if (keep.size >= limit) break
      keep.add(i)
    }
    selected = keep
  }
  function render() {
    if (!mask || !current) return
    clampSelection()
    const { chapters, cachedIds } = current
    const list = document.getElementById('ab-offline-panel-list')
    if (!list) return
    list.innerHTML = chapters.map((c, i) => {
      const idx = String(i)
      const on = selected.has(idx)
      const cached = cachedIds && cachedIds.has(String(c.id))
      const no = c.displayNo || (i + 1)
      return `<label class="flex items-center gap-2 px-2 py-1.5 border-b t-border-main cursor-pointer hover:t-bg-main">
        <input type="checkbox" data-idx="${idx}" ${on ? 'checked' : ''} ${cached ? 'disabled' : ''} class="ab-offline-cb accent-emerald-500">
        <span class="w-8 text-xs t-text-muted">${no}</span>
        <span class="flex-1 text-xs truncate">${esc(c.title || `第${no}集`)}${cached ? '<span class="text-emerald-500 ml-1">已缓存</span>' : ''}</span>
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
    const limit = current.maxPerEnqueue || 20
    stat.textContent = `已选 ${selected.size} 集（单次上限 ${limit}）· 预计 ≈ ${mb} MB` +
      (current.truncatedHint ? ` · ${current.truncatedHint}` : '')
  }
  function open(opts) {
    close()
    current = opts
    selected = new Set((opts.initialIndices || []).map(String))
    const limit = opts.maxPerEnqueue || 20
    const n = opts.chapters.length
    mask = document.createElement('div')
    mask.id = 'ab-offline-panel'
    mask.className = 'fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-4'
    mask.innerHTML = `<div class="w-full max-w-lg max-h-[80vh] flex flex-col rounded-xl t-bg-panel border t-border-main shadow-2xl">
      <div class="p-4 border-b t-border-main flex items-center justify-between">
        <div>
          <h3 class="text-sm font-bold t-text-main">离线缓存 · ${esc(opts.book.title || '')}</h3>
          <p class="text-[11px] t-text-muted mt-0.5">仅免费整集；保存到服务器独立有声书目录（按插件 / 书名 / 集序），单次最多 ${limit} 集</p>
        </div>
        <button id="ab-offline-close" class="p-1 t-text-muted hover:text-red-500"><i class="fas fa-times"></i></button>
      </div>
      <div class="px-4 py-2 flex items-center gap-2 border-b t-border-main text-xs flex-wrap">
        <input id="ab-offline-from" type="number" min="1" max="${n}" placeholder="起始集" class="w-16 px-1.5 py-1 rounded t-bg-main border t-border-main">
        <span class="t-text-muted">—</span>
        <input id="ab-offline-to" type="number" min="1" max="${n}" placeholder="结束集" class="w-16 px-1.5 py-1 rounded t-bg-main border t-border-main">
        <button id="ab-offline-range" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">选区间</button>
        <button data-act="head" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">第 1~${Math.min(limit, n)} 集</button>
        <button data-act="tail" class="px-2 py-1 rounded t-bg-main hover:t-bg-page">最后 ${Math.min(limit, n)} 集</button>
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
    mask.querySelector('#ab-offline-range').onclick = () => {
      const from = Math.max(1, parseInt(mask.querySelector('#ab-offline-from').value, 10) || 1)
      const to = Math.min(n, parseInt(mask.querySelector('#ab-offline-to').value, 10) || from)
      selected = new Set()
      for (let i = from - 1; i < to && selected.size < limit; i++) {
        if (opts.cachedIds && opts.cachedIds.has(String(opts.chapters[i].id))) continue
        selected.add(String(i))
      }
      current.truncatedHint = to - from + 1 > limit ? `区间超单次上限，已截取前 ${limit} 集` : ''
      render()
    }
    mask.querySelectorAll('[data-act]').forEach(btn => {
      btn.onclick = () => {
        selected = new Set()
        current.truncatedHint = ''
        if (btn.dataset.act === 'head') for (let i = 0; i < Math.min(limit, n) && selected.size < limit; i++) {
          if (!(opts.cachedIds && opts.cachedIds.has(String(opts.chapters[i].id)))) selected.add(String(i))
        }
        else if (btn.dataset.act === 'tail') for (let i = Math.max(0, n - limit); i < n && selected.size < limit; i++) {
          if (!(opts.cachedIds && opts.cachedIds.has(String(opts.chapters[i].id)))) selected.add(String(i))
        }
        render()
      }
    })
    render()
  }
  window.AudiobookOfflinePanel = { open, close }
})()
