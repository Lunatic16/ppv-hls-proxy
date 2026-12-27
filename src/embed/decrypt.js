import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Window } from 'happy-dom'
import { USER_AGENT, nativeFetch } from '../env.js'

const WASM_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wasm')
const WASM_JS = pathToFileURL(path.join(WASM_DIR, 'gasm.js')).href
let wasmLoadGeneration = 0

async function loadWasmModule() {
  wasmLoadGeneration += 1
  return import(`${WASM_JS}?${wasmLoadGeneration}`)
}

function encodeFetchBody(path) {
  const bytes = Buffer.from(path, 'utf8')
  return Buffer.concat([Buffer.from([0x0a, bytes.length]), bytes])
}

async function postEmbedFetch(embed) {
  const res = await nativeFetch(`${embed.origin}/fetch`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      Origin: embed.origin,
      Referer: `${embed.origin}/embed/${embed.path}`,
      'User-Agent': USER_AGENT,
    },
    body: encodeFetchBody(embed.path),
  })
  if (!res.ok) throw new Error(`embed fetch ${res.status}`)
  const island = res.headers.get('island')
  if (!island) throw new Error('missing island header')
  return { island, body: Buffer.from(await res.arrayBuffer()) }
}

function readVarint(buf, offset) {
  let value = 0
  let shift = 0
  let i = offset
  while (i < buf.length) {
    const byte = buf[i++]
    value |= (byte & 0x7f) << shift
    if (!(byte & 0x80)) return { value, next: i }
    shift += 7
  }
  return { value, next: i }
}

function slugFromFetchBody(body) {
  const buf = Buffer.from(body)
  let i = 0
  while (i < buf.length) {
    const tag = buf[i++]
    const field = tag >> 3
    const wire = tag & 7
    if (wire !== 2) break
    const { value: len, next } = readVarint(buf, i)
    i = next
    if (i + len > buf.length) break
    const value = buf.subarray(i, i + len).toString('utf8')
    i += len
    if (field === 2 && value && !value.startsWith('{')) return value
  }
  return null
}

function extractUrl(memory, slug) {
  const buf = Buffer.from(memory.buffer)
  const text = buf.toString('latin1')
  const re = /https:\/\/[a-z0-9.-]+\/secure\/[^\x00-\x1f\s"']+?index\.m3u8/g
  const matches = []
  let match = null
  while ((match = re.exec(text)) !== null) matches.push(match[0])
  if (slug) return matches.find((url) => url.includes(`/${slug}/`)) || null
  return matches.at(-1) || null
}

async function decryptStreamUrl(island, body, embed, slug) {
  const saved = {
    fetch: globalThis.fetch,
    Request: globalThis.Request,
    Response: globalThis.Response,
    window: globalThis.window,
    Window: globalThis.Window,
    document: globalThis.document,
    location: globalThis.location,
    self: globalThis.self,
    jwplayer: globalThis.jwplayer,
  }

  const jwEngine = { destroy() {} }
  const jwPlayer = {
    remove() {
      return jwEngine
    },
    setup() {},
    on() {},
    load() {},
    getPlaylistItem: () => ({}),
    getState: () => 'idle',
  }
  Object.defineProperty(jwPlayer, '__wasm_jw_player', { value: jwPlayer, enumerable: false })
  Object.defineProperty(jwEngine, '__wasm_jw_engine', { value: jwEngine, enumerable: false })

  const window = new Window({
    url: `${embed.origin}/embed/${embed.path}`,
    settings: { disableJavaScriptFileLoading: true, disableJavaScriptEvaluation: false },
  })

  window.eval = () => undefined
  window.jwplayer = () => jwPlayer
  window.__wasm_jw_player = jwPlayer
  window.__wasm_jw_engine = jwEngine
  window.__wasm_player = { core: { mediaControl: { volume: 0 } } }
  window.__wasm_p2p_config = {}
  window.P2PEngineHls = class {}

  const resolveEmbedUrl = (url) => (typeof url === 'string' && url.startsWith('/') ? `${embed.origin}${url}` : url)

  const embedFetch = async () =>
    new window.Response(body, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream', island },
    })

  const BaseRequest = saved.Request
  globalThis.Request = class extends BaseRequest {
    constructor(input, init) {
      if (typeof input === 'string') {
        super(resolveEmbedUrl(input), init)
        return
      }
      super(input, init)
    }
  }

  globalThis.fetch = embedFetch
  window.fetch = embedFetch
  window.Request = globalThis.Request
  globalThis.Response = window.Response

  Object.assign(globalThis, {
    window,
    Window,
    document: window.document,
    location: window.location,
    self: window,
    jwplayer: window.jwplayer,
  })

  try {
    const mod = await loadWasmModule()
    const wasm = await mod.default({ module_or_path: fs.readFileSync(path.join(WASM_DIR, 'gasm.wasm')) })

    const u8 = new Uint8Array(wasm.memory.buffer)
    const dv = new DataView(wasm.memory.buffer)
    u8[1070512] = 3
    u8[1070513] = 1
    u8[1070488] = 1
    u8[1070508] = 1
    dv.setInt32(1070476, -2147483648, true)
    dv.setInt32(1070472, 0, true)
    dv.setInt32(1070496, -2147483648, true)
    dv.setInt32(1070492, 0, true)

    const result = wasm.set_stream_jw(island, new Uint8Array(body))
    await Promise.race([result, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 15000))]).catch(
      () => {},
    )

    const streamUrl = extractUrl(wasm.memory, slug)
    if (!streamUrl) throw new Error('decrypt did not produce m3u8 url')
    return streamUrl
  } finally {
    globalThis.fetch = saved.fetch
    globalThis.Request = saved.Request
    globalThis.Response = saved.Response
    globalThis.window = saved.window
    globalThis.Window = saved.Window
    globalThis.document = saved.document
    globalThis.location = saved.location
    globalThis.self = saved.self
    globalThis.jwplayer = saved.jwplayer
  }
}

// decryptStreamUrl() swaps globals (fetch, window, ...) and restores them when done.
// Overlapping runs would save and restore each other's fakes, so run one at a time.
let decryptQueue = Promise.resolve()

function queueDecrypt(...args) {
  const run = decryptQueue.then(() => decryptStreamUrl(...args))
  decryptQueue = run.catch(() => {})
  return run
}

export async function resolveEmbedStreamUrl(embed) {
  const { island, body } = await postEmbedFetch(embed)
  const slug = slugFromFetchBody(body)
  return queueDecrypt(island, body, embed, slug)
}
