import { fetchStreams, normalizeEvents, sourcesFor, loadHls, resolveEmbed, esc } from './shared/streams.js'

const $ = (id) => document.getElementById(id)
const stage = $('stage')
const layoutSeg = $('layout-seg')
const countSeg = $('count-seg')
const addBtn = $('add-btn')
const muteAllBtn = $('mute-all-btn')
const drawer = $('drawer')
const drawerTitle = $('drawer-title')
const drawerBack = $('drawer-back')
const drawerClose = $('drawer-close')
const drawerSearch = $('drawer-search')
const picker = $('picker')
const drawerList = $('drawer-list')
const sources = $('sources')
const sourcesDesc = $('sources-desc')
const sourceList = $('source-list')
const toast = $('toast')

const MAX_TILES = 6
const COUNTS = [2, 4, 6]
const LAYOUTS = ['grid', 'featured', 'stacked']
const STORE_KEY = 'multiview.prefs'
const CATALOG_TTL_MS = 5 * 60 * 1000
const LIVE_WINDOW_SECS = 4 * 3600
const PORTRAIT = window.matchMedia('(orientation: portrait)')
const FINE_POINTER = window.matchMedia('(hover: hover)')

/* ---------- Icons ---------- */

const ICON = {
  sound: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6v4h2.5L9 13V3L5 6z"/><path d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.5a6 6 0 0 1 0 9"/></svg>',
  muted: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 6v4h2.5L9 13V3L5 6z"/><path d="M11 6.5l3 3M14 6.5l-3 3"/></svg>',
  feature: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.5 2.5h4v4"/><path d="M13.5 2.5 7 9"/><path d="M6 4.5H3.5a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V10"/></svg>',
  full: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2.5H2.5V6M10 2.5h3.5V6M6 13.5H2.5V10M10 13.5h3.5V10"/></svg>',
  x: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9"/></svg>',
}

/* ---------- Preferences ---------- */

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
    return {
      count: COUNTS.includes(p.count) ? p.count : 2,
      layout: LAYOUTS.includes(p.layout) ? p.layout : 'grid',
    }
  } catch {
    return { count: 2, layout: 'grid' }
  }
}

const prefs = loadPrefs()
let count = prefs.count
let layout = prefs.layout

function savePrefs() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ count, layout }))
  } catch {
    /* storage unavailable — preferences just won't persist */
  }
}

/* ---------- Tiles ---------- */

// Tiles are created once and kept for the life of the page. Only the first
// `count` are in the DOM; the rest are parked (paused) so switching 6 → 4 → 6
// doesn't kill their streams.
const pool = []

function buildTile(i) {
  const el = document.createElement('section')
  el.className = 'mv-tile is-empty'
  el.innerHTML = `
    <video playsinline preload="auto"></video>
    <div class="mv-tile__status" hidden><span class="spinner" aria-hidden="true"></span><span class="mv-tile__status-text"></span></div>
    <div class="mv-tile__muted" title="Muted">${ICON.muted}</div>
    <button type="button" class="mv-tile__add">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>
      Add stream
    </button>
    <div class="mv-tile__bar">
      <span class="mv-tile__label"></span>
      <span class="mv-tile__btns">
        <input type="range" class="mv-tile__vol" min="0" max="1" step="0.01" value="1" aria-label="Volume">
        <button type="button" class="mv-tb" data-act="mute" title="Mute / unmute">${ICON.sound}</button>
        <button type="button" class="mv-tb" data-act="feature" title="Make this the featured stream" hidden>${ICON.feature}</button>
        <button type="button" class="mv-tb" data-act="fs" title="Fullscreen">${ICON.full}</button>
        <button type="button" class="mv-tb" data-act="remove" title="Remove stream">${ICON.x}</button>
      </span>
    </div>`

  return {
    i,
    el,
    video: el.querySelector('video'),
    status: el.querySelector('.mv-tile__status'),
    statusText: el.querySelector('.mv-tile__status-text'),
    label: el.querySelector('.mv-tile__label'),
    muteBtn: el.querySelector('[data-act="mute"]'),
    vol: el.querySelector('.mv-tile__vol'),
    featureBtn: el.querySelector('[data-act="feature"]'),
    mutedMark: el.querySelector('.mv-tile__muted'),
    hls: null,
    src: null, // { iframe, title, sub }
    token: 0,
    muted: false,
    parked: false, // paused because it is beyond the current tile count
  }
}

for (let i = 0; i < MAX_TILES; i++) pool.push(buildTile(i))

const visible = () => pool.slice(0, count)
const occupied = (t) => !!t.src

function freeIndex() {
  const idx = pool.findIndex((t, i) => i < count && !t.src)
  return idx === -1 ? null : idx
}

/* ---------- Layout ---------- */

const range = (n) => Array.from({ length: n }, (_, k) => k)

// Where each tile sits. Tile i is grid area "ti"; the stage grid is rebuilt
// from these specs on every change so the videos always fill the window.
function gridSpec() {
  const n = count
  const portrait = PORTRAIT.matches

  if (layout === 'stacked') return null

  if (layout === 'grid') {
    if (portrait) {
      // Narrow + tall: one column, videos as wide as the screen
      return { cols: 'minmax(0, 1fr)', rows: `repeat(${n}, minmax(0, 1fr))`, areas: range(n).map((i) => `"t${i}"`).join(' ') }
    }
    const cols = n === 6 ? 3 : 2
    const rows = n / cols
    const areas = range(rows)
      .map((r) => `"${range(cols).map((c) => `t${r * cols + c}`).join(' ')}"`)
      .join(' ')
    return { cols: `repeat(${cols}, minmax(0, 1fr))`, rows: `repeat(${rows}, minmax(0, 1fr))`, areas }
  }

  // featured: tile 0 is the hero, the others sit beneath / beside it.
  // Portrait videos are width-bound, so the hero gets exactly a full-width
  // 16:9 row (nothing letterboxed away) and the rest share what's left.
  if (portrait) {
    const four = 'repeat(4, minmax(0, 1fr))'
    const heroRow = 'calc((100vw - 12px) * 9 / 16)'
    if (n === 2) {
      // 2-up: hero centred on the stage, the other tile floats in its corner
      return { cols: 'minmax(0, 1fr)', rows: `minmax(0, 1fr) ${heroRow} minmax(0, 1fr)`, areas: '". " "t0" "."', pip: [1] }
    }
    if (n === 4) return { cols: four, rows: `${heroRow} repeat(2, minmax(0, 1fr))`, areas: '"t0 t0 t0 t0" "t1 t1 t2 t2" ". t3 t3 ."' }
    return { cols: four, rows: `${heroRow} repeat(3, minmax(0, 1fr))`, areas: '"t0 t0 t0 t0" "t1 t1 t2 t2" ". t3 t3 ." "t4 t4 t5 t5"' }
  }
  const small = n - 1
  return {
    cols: `repeat(${small}, minmax(0, 1fr))`,
    rows: 'minmax(0, 1fr) clamp(96px, 24%, 220px)',
    areas: `"${range(small).map(() => 't0').join(' ')}" "${range(small).map((k) => `t${k + 1}`).join(' ')}"`,
  }
}

function render() {
  const spec = gridSpec()
  stage.classList.toggle('mv-stage--stacked', !spec)

  if (spec) {
    stage.style.gridTemplateColumns = spec.cols
    stage.style.gridTemplateRows = spec.rows
    stage.style.gridTemplateAreas = spec.areas
  } else {
    stage.style.gridTemplateColumns = stage.style.gridTemplateRows = stage.style.gridTemplateAreas = ''
    // Stacked: split the stage height between the streams that are live, so
    // every one of them is on screen at once (2-up = two half-height videos).
    const live = Math.max(1, visible().filter(occupied).length)
    const gaps = 6 * (live - 1) + 12 // row gaps + stage padding
    stage.style.setProperty('--mv-row-h', `calc((100dvh - var(--mv-bar) - ${gaps}px) / ${live})`)
  }

  const wanted = pool.filter((_, i) => i < count).map((t) => t.el)
  const current = Array.from(stage.children)
  if (current.length !== wanted.length || current.some((el, k) => el !== wanted[k])) {
    wanted.forEach((el) => stage.appendChild(el)) // keeps DOM order = tile order
  }

  if (spec?.pip) pool[0].el.appendChild(pool[spec.pip[0]].el) // floats inside the hero
  const target = freeIndex() ?? activeIndex

  pool.forEach((t, i) => {
    const on = i < count
    t.el.dataset.i = i
    t.el.style.gridArea = spec && on ? `t${i}` : ''
    if (on && t.parked) resumeTile(t)
    if (!on) {
      if (!t.parked && occupied(t)) parkTile(t) // out of view: pause, but keep the stream
      t.el.remove()
    }
    t.el.classList.toggle('is-target', on && i === target && !!t.src)
    t.el.classList.toggle('is-pip', !!spec?.pip?.includes(i))
    t.featureBtn.hidden = !(spec && on && i !== 0)
    updateTile(t)
  })
}

function parkTile(t) {
  if (t.hls) t.hls.stopLoad()
  t.video.pause()
  t.parked = true
}

function resumeTile(t) {
  t.parked = false
  if (!t.hls) return
  t.hls.startLoad()
  const live = t.hls.liveSyncPosition
  if (Number.isFinite(live) && live > 0) t.video.currentTime = live
  safePlay(t)
}

function updateTile(t) {
  const has = occupied(t)
  t.el.classList.toggle('is-empty', !has)
  t.label.textContent = has ? t.src.title : ''
  t.label.title = has && t.src.sub ? `${t.src.title} — ${t.src.sub}` : ''
  t.muteBtn.innerHTML = t.muted ? ICON.muted : ICON.sound
  t.vol.value = t.video.volume
  t.muteBtn.classList.toggle('is-off', t.muted)
  t.muteBtn.title = `${t.muted ? 'Unmute' : 'Mute'}${has ? ' — ' + t.src.title : ''}`
  t.muteBtn.setAttribute('aria-label', t.muteBtn.title)
  t.muteBtn.setAttribute('aria-pressed', String(t.muted))
  t.mutedMark.style.display = has && t.muted ? '' : 'none'
  updateMuteAll()
}

function setStatus(t, text, isError = false) {
  t.status.hidden = !text
  t.status.classList.toggle('is-error', isError)
  t.statusText.textContent = text || ''
}

/* ---------- Audio (per tile) ---------- */

// Play with sound. If the browser refuses autoplay-with-sound, fall back to
// muted playback; the tile then shows its muted marker so it's obvious.
async function safePlay(t) {
  try {
    await t.video.play()
  } catch (e) {
    if (e?.name === 'NotAllowedError' && !t.video.muted) {
      t.video.muted = true
      t.muted = true
      updateTile(t)
      await t.video.play().catch(() => {})
      return
    }
    if (e?.name !== 'AbortError') throw e
  }
}

function setMuted(t, muted) {
  t.muted = muted
  t.video.muted = muted
  if (!muted && !t.parked) safePlay(t).catch(() => {})
  updateTile(t)
}

function toggleMute(t) {
  setMuted(t, !t.muted)
}

// Per-tile volume (0–1). Dragging the slider off zero also unmutes the tile.
function setVolume(t, volume) {
  const v = Math.min(1, Math.max(0, Number(volume) || 0))
  t.video.volume = v
  if (v > 0 && t.muted) setMuted(t, false)
  updateTile(t)
}

function nudgeVolume(t, dir) {
  setVolume(t, Math.round((t.video.volume + dir * 0.05) * 100) / 100)
}

function updateMuteAll() {
  const anyOn = visible().some((t) => occupied(t) && !t.muted)
  muteAllBtn.innerHTML = anyOn ? ICON.sound : ICON.muted
  muteAllBtn.title = anyOn ? 'Mute every tile' : 'Unmute every tile'
  muteAllBtn.setAttribute('aria-label', muteAllBtn.title)
  muteAllBtn.setAttribute('aria-pressed', String(!anyOn))
}

function muteAll() {
  const next = visible().some((t) => occupied(t) && !t.muted)
  visible().forEach((t) => occupied(t) && setMuted(t, next))
}

/* ---------- Stream lifecycle ---------- */

function stopTile(t) {
  t.token++
  if (t.hls) {
    t.hls.destroy()
    t.hls = null
  }
  t.video.pause()
  t.video.removeAttribute('src')
  t.video.load()
}

function removeStream(t) {
  stopTile(t)
  t.src = null
  t.muted = false
  t.parked = false
  setStatus(t, '')
  updateTile(t)
  render()
}

async function startTile(t, event, src) {
  stopTile(t)
  const token = t.token
  t.src = { iframe: src.data, title: event.name, sub: sourcesFor(event).length > 1 ? src.label : '' }
  t.muted = false
  updateTile(t)
  setStatus(t, 'Resolving stream…')

  try {
    const data = await resolveEmbed(src.data)
    if (token !== t.token) return
    setStatus(t, 'Loading video…')
    await play(t, data.proxiedUrl, token)
    if (token !== t.token) return
    setStatus(t, '')
    updateTile(t)
  } catch (error) {
    if (token !== t.token) return
    setStatus(t, error?.message || 'stream failed', true)
  }
}

async function play(t, url, token) {
  const Hls = await loadHls()
  if (token !== t.token) return

  if (Hls.isSupported()) {
    // Small tiles don't need the top rendition; short buffers keep six
    // concurrent streams from saturating memory and bandwidth.
    const hls = new Hls({ capLevelToPlayerSize: true, maxBufferLength: 20, maxMaxBufferLength: 40 })
    t.hls = hls
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (data.fatal && token === t.token) setStatus(t, 'Stream error — remove and re-add', true)
    })
    hls.loadSource(url)
    hls.attachMedia(t.video)
    await new Promise((resolve, reject) => {
      hls.once(Hls.Events.MANIFEST_PARSED, resolve)
      hls.once(Hls.Events.ERROR, (_, data) => data.fatal && reject(new Error('playback failed — try another source')))
    })
  } else if (t.video.canPlayType('application/vnd.apple.mpegurl')) {
    t.video.src = url
  } else {
    throw new Error('HLS playback is not supported in this browser.')
  }

  if (token !== t.token || t.parked) return // parked while resolving: wait until it's back on screen
  await safePlay(t)
}

// Feature = swap this tile with the hero tile.
function featureTile(t) {
  const hero = pool[0]
  if (t === hero) return
  ;[pool[0], pool[t.i]] = [pool[t.i], pool[0]]
  pool.forEach((p, i) => (p.i = i))
  render()
}

function fullscreenTile(t) {
  if (document.fullscreenElement) return document.exitFullscreen()
  if (t.el.requestFullscreen) return t.el.requestFullscreen().catch(() => {})
  t.video.webkitEnterFullscreen?.() // iOS: only the video itself can go fullscreen
}

/* ---------- Adding streams ---------- */

let activeIndex = 0
let activeTimer = 0
let toastTimer = 0

// Active tile: the one a new stream replaces when every slot is taken.
function setActive(i) {
  activeIndex = i
  pool.forEach((t) => t.el.classList.remove('is-active'))
  const t = pool[i]
  t.el.classList.add('is-active')
  clearTimeout(activeTimer)
  activeTimer = setTimeout(() => t.el.classList.remove('is-active'), 2500)
  render()
}

function showToast(text) {
  toast.textContent = text
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (toast.hidden = true), 1800)
}

function addStream(event, src) {
  const idx = freeIndex() ?? activeIndex
  startTile(pool[idx], event, src)
  // Point the next add at the next free slot.
  activeIndex = freeIndex() ?? idx
  render()
  showToast(`${event.name} → tile ${idx + 1}`)
}

/* ---------- Catalog (drawer) ---------- */

let catalog = { events: [], at: 0, loading: null }

async function ensureCatalog() {
  if (catalog.events.length && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog.events
  catalog.loading ??= fetchStreams()
    .then((streams) => {
      const { events } = normalizeEvents(streams)
      catalog = { events, at: Date.now(), loading: null }
      return events
    })
    .catch((err) => {
      catalog.loading = null
      throw err
    })
  return catalog.loading
}

// Events with a start time but no end time count as live for this long.
function eventState(ev, now = Math.floor(Date.now() / 1000)) {
  if (ev.always_live) return 'live'
  if (!ev.starts_at) return 'info'
  if (ev.ends_at && ev.ends_at < now) return 'ended'
  if (ev.starts_at <= now) return ev.ends_at || now - ev.starts_at <= LIVE_WINDOW_SECS ? 'live' : 'ended'
  return 'soon'
}

const ORDER = { live: 0, soon: 1, info: 2, ended: 3 }
const BADGE = { live: ['badge--live', 'LIVE'], soon: ['badge--soon', 'SOON'], ended: ['', 'DONE'] }

function renderDrawerList() {
  if (!catalog.events.length) return
  const q = drawerSearch.value.trim().toLowerCase()
  const now = Math.floor(Date.now() / 1000)
  const rows = catalog.events
    .map((ev) => ({ ev, state: eventState(ev, now) }))
    .filter(({ ev }) => !q || ev.searchable.includes(q))
    .sort((a, b) => {
      if (a.ev.always_live !== b.ev.always_live) return a.ev.always_live ? 1 : -1
      if (ORDER[a.state] !== ORDER[b.state]) return ORDER[a.state] - ORDER[b.state]
      return a.ev.starts_at - b.ev.starts_at
    })

  if (!rows.length) {
    drawerList.innerHTML = `<div class="mv-list__note">${q ? 'No events match.' : 'No events available.'}</div>`
    return
  }

  const groupOf = ({ ev, state }) =>
    ev.always_live ? '24/7 channels' : state === 'live' ? 'Live now' : state === 'soon' ? 'Starting soon' : state === 'ended' ? 'Ended' : 'Later'

  let lastGroup = null
  const html = []
  for (const row of rows) {
    const g = groupOf(row)
    if (g !== lastGroup) {
      html.push(`<div class="mv-group" role="presentation">${g}</div>`)
      lastGroup = g
    }
    const { ev, state } = row
    const [cls, text] = ev.always_live ? ['badge--live badge--247', '24/7'] : BADGE[state] || ['', '']
    const n = sourcesFor(ev).length
    html.push(`
      <button type="button" class="mv-item" role="listitem" data-uri="${esc(ev.uri)}">
        <span class="badge ${cls}">${text || '&nbsp;'}</span>
        <span class="mv-item__main">
          <span class="mv-item__name" title="${esc(ev.name)}">${esc(ev.name)}</span>
          <span class="mv-item__meta">${esc(ev.category_name)}${ev.source_tag ? ` · ${esc(ev.source_tag)}` : ''}${n > 1 ? ` · <em>${n} sources</em>` : ''}</span>
        </span>
      </button>`)
  }
  drawerList.innerHTML = html.join('')
}

async function loadDrawer() {
  if (catalog.events.length && Date.now() - catalog.at < CATALOG_TTL_MS) return renderDrawerList()
  drawerList.innerHTML = '<div class="mv-list__note">Loading events…</div>'
  try {
    await ensureCatalog()
    renderDrawerList()
  } catch (error) {
    drawerList.innerHTML = `<div class="mv-list__note is-error">Failed to load events: ${esc(error.message)}<br><button type="button" class="btn" data-retry>Retry</button></div>`
  }
}

function showPicker() {
  sources.hidden = true
  picker.hidden = false
  drawerTitle.textContent = 'Add stream'
  drawerBack.hidden = true
}

function showSources(event) {
  const list = sourcesFor(event)
  picker.hidden = true
  sources.hidden = false
  drawerTitle.textContent = event.name
  drawerBack.hidden = false
  sourcesDesc.textContent = `Choose a source (${list.length} available):`
  sourceList.innerHTML = list
    .map(
      (src, idx) => `
      <button type="button" class="source-item${src.isDefault ? ' source-item--default' : ''}" data-idx="${idx}">
        <span class="source-item__label">${esc(src.label)}</span>
        ${src.locale ? `<span class="source-item__locale">${esc(src.locale)}</span>` : ''}
        ${src.isDefault ? '<span class="source-item__badge">default</span>' : ''}
      </button>`,
    )
    .join('')
  sourceList.dataset.uri = event.uri
  sourceList.querySelector('.source-item')?.focus()
}

function openDrawer() {
  if (!sources.hidden) showPicker() // reopened mid-pick: start from the event list
  drawer.hidden = false
  loadDrawer()
  if (FINE_POINTER.matches) drawerSearch.focus({ preventScroll: true })
}

function closeDrawer() {
  drawer.hidden = true
  addBtn.focus({ preventScroll: true })
}

/* ---------- Wiring ---------- */

stage.addEventListener('click', (e) => {
  const el = e.target.closest('.mv-tile')
  if (!el) return
  const t = pool[Number(el.dataset.i)]
  const act = e.target.closest('[data-act]')?.dataset.act
  if (act === 'mute') return toggleMute(t)
  if (act === 'fs') return fullscreenTile(t)
  if (act === 'feature') return featureTile(t)
  if (act === 'remove') return removeStream(t)
  if (e.target.closest('.mv-tile__add')) return openDrawer()
  if (e.target.closest('.mv-tile__vol')) return // slider drag: leave the active tile alone
  if (occupied(t)) setActive(t.i)
})

stage.addEventListener('input', (e) => {
  const slider = e.target.closest('.mv-tile__vol')
  if (slider) setVolume(pool[Number(slider.closest('.mv-tile').dataset.i)], slider.value)
})

stage.addEventListener('dblclick', (e) => {
  const el = e.target.closest('.mv-tile')
  if (el && !e.target.closest('button')) fullscreenTile(pool[Number(el.dataset.i)])
})

pool.forEach((t) => {
  t.video.addEventListener('volumechange', () => {
    // The browser can mute or re-volume a video on its own (e.g. audio device switch) — track it.
    if (t.video.muted !== t.muted || Number(t.vol.value) !== t.video.volume) {
      t.muted = t.video.muted
      updateTile(t)
    }
  })
})

function setSeg(seg, attr, value) {
  seg.querySelectorAll('.seg__btn').forEach((b) => {
    const on = b.dataset[attr] === String(value)
    b.classList.toggle('is-active', on)
    b.setAttribute('aria-pressed', String(on))
  })
}

function setLayout(next) {
  if (!LAYOUTS.includes(next) || next === layout) return
  layout = next
  setSeg(layoutSeg, 'layout', next)
  savePrefs()
  render()
}

function setCount(next) {
  if (!COUNTS.includes(next) || next === count) return
  count = next
  setSeg(countSeg, 'count', next)
  savePrefs()
  activeIndex = Math.min(activeIndex, next - 1)
  render()
}

layoutSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-layout]')
  if (btn) setLayout(btn.dataset.layout)
})

countSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-count]')
  if (btn) setCount(Number(btn.dataset.count))
})

addBtn.addEventListener('click', openDrawer)
drawerClose.addEventListener('click', closeDrawer)
drawerBack.addEventListener('click', showPicker)
muteAllBtn.addEventListener('click', muteAll)
drawerSearch.addEventListener('input', renderDrawerList)

drawerList.addEventListener('click', (e) => {
  if (e.target.closest('[data-retry]')) return loadDrawer()
  const item = e.target.closest('.mv-item')
  const event = item && catalog.events.find((ev) => ev.uri === item.dataset.uri)
  if (!event) return
  const list = sourcesFor(event)
  if (list.length === 0) return showToast(`${event.name}: no playable sources`)
  if (list.length === 1) return addStream(event, list[0])
  showSources(event)
})

sourceList.addEventListener('click', (e) => {
  const item = e.target.closest('.source-item')
  if (!item) return
  const event = catalog.events.find((ev) => ev.uri === sourceList.dataset.uri)
  const src = event && sourcesFor(event)[Number(item.dataset.idx)]
  if (src) addStream(event, src)
})

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !drawer.hidden) return closeDrawer()
  if (e.target.matches?.('input, textarea') || e.metaKey || e.ctrlKey || e.altKey) return
  // Shortcuts: A add · G/F/S layout · 2/4/6 tiles · M mute active · ↑/↓ volume · D remove active
  const k = e.key.toLowerCase()
  if (k === 'a' || k === '+') return openDrawer()
  if (k === 'g') return setLayout('grid')
  if (k === 'f') return setLayout('featured')
  if (k === 's') return setLayout('stacked')
  if (k === '2' || k === '4' || k === '6') return setCount(Number(k))
  if (k === 'm') return toggleMute(pool[activeIndex])
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return nudgeVolume(pool[activeIndex], e.key === 'ArrowUp' ? 1 : -1)
  if (k === 'd' || k === 'delete') return occupied(pool[activeIndex]) && removeStream(pool[activeIndex])
})

PORTRAIT.addEventListener('change', render)
window.addEventListener('resize', updateMuteAll)

setSeg(layoutSeg, 'layout', layout)
setSeg(countSeg, 'count', count)
render()
if (freeIndex() !== null) openDrawer()
