// Shared between the single-player page (app.js) and the multiview page:
// upstream event catalog, source lists, embed resolution and the hls.js loader.

// API domain failover — tried in order until one responds
export const API_DOMAINS = ['ppv.tj', 'ppvs.pk', 'ppv.rw', 'ppv.ms', 'ppv.bi', 'ppv.ug']

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const HTML_ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }

export function clean(s) {
  return String(s ?? '').replace(ANSI_RE, '')
}

export function esc(s) {
  return clean(s).replace(/[&<>"']/g, (c) => HTML_ESC[c])
}

/** Raw upstream categories (each with a `streams` array). Throws when every domain fails. */
export async function fetchStreams() {
  let lastErr = null
  for (const domain of API_DOMAINS) {
    try {
      const res = await fetch(`https://api.${domain}/api/streams`)
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`
        continue
      }
      const data = await res.json()
      if (data?.success && data?.streams) return data.streams
      lastErr = data?.error || 'invalid response'
    } catch (e) {
      lastErr = e.message
    }
  }
  throw new Error(lastErr || 'all API domains failed')
}

/** Flatten the catalog into events plus a sorted list of category names. */
export function normalizeEvents(streams) {
  const events = []
  const cats = new Set()

  streams.forEach((cat) => {
    const catName = cat.category || cat.category_name || '(?)'
    cats.add(catName)
    ;(cat.streams || []).forEach((raw) => {
      const name = clean(raw.name || '?')
      const source = clean(raw.source_tag || '')
      events.push({
        id: Number(raw.id) || 0,
        name,
        tag: raw.tag,
        source_tag: source,
        locale: raw.locale,
        category_name: clean(catName),
        uri: raw.uri_name || '',
        poster: raw.poster,
        starts_at: Number(raw.starts_at) || 0,
        ends_at: Number(raw.ends_at) || 0,
        viewers: Number(raw.viewers) || 0,
        always_live: !!raw.always_live,
        iframe: raw.iframe,
        substreams: raw.substreams || [],
        searchable: `${name} ${source} ${catName}`.toLowerCase(),
      })
    })
  })

  return { events, categories: Array.from(cats).map(clean).sort() }
}

/** Playable sources of an event: the default embed first, then every substream. */
export function sourcesFor(event) {
  const sources = []
  if (event.iframe) {
    sources.push({ label: event.source_tag || 'Default', locale: event.locale, data: event.iframe, isDefault: true })
  }
  ;(event.substreams || []).forEach((sub) => {
    if (sub.iframe) {
      sources.push({
        label: clean(sub.source_tag || sub.uri_name || 'Stream'),
        locale: sub.locale,
        data: sub.iframe,
        isDefault: false,
      })
    }
  })
  return sources
}

/** POST an embed URL to this server; resolves to { streamUrl, proxiedUrl, ... }. */
export async function resolveEmbed(iframe) {
  const res = await fetch('/api/embed', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ iframe }),
  })
  const data = await res.json()
  if (!data.ok) throw new Error(`${data.stage || 'error'}: ${data.error || 'resolve failed'}`)
  if (!data.streamUrl || !data.proxiedUrl) throw new Error('missing stream URLs in response')
  return data
}

let hlsPromise = null

/** Lazy-load hls.js (once per page) from the CDN. */
export function loadHls() {
  hlsPromise ??= import('https://cdn.jsdelivr.net/npm/hls.js@1.5.20/+esm')
    .then((m) => m.default)
    .catch((err) => {
      hlsPromise = null
      throw err
    })
  return hlsPromise
}
