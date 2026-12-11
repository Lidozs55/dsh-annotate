/**
 * Host-side bridge adapter for DSH Desktop's embedded `<webview>`.
 *
 * Reads the bridge token from `$DSH_HOME/ext-bridge-token` (D21: single source
 * of truth), discovers the running DSH webServer via `$DSH_HOME/ext-bridge-endpoint.json`,
 * the loopback locator (`30810..30812`), or the default `127.0.0.1:3080` port,
 * and translates content-script messages into standard `/ext/anno` WebSocket
 * frames and authenticated HTTP requests.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import {
  DIRS_PATH,
  DISCOVERY_APP,
  ENDPOINT_FILE,
  HEALTH_PATH,
  LOCATE_HOST,
  LOCATE_PATH,
  LOCATE_PORTS,
  PROTOCOL_VERSION,
  SESSIONS_PATH,
  SESSION_CREATE_PATH,
  TOKEN_FILE,
  WS_PATH,
  encodeFrame,
  newAnnotationId,
  normalizeRecord,
  parseServerFrame,
} from './protocol.js'

const DEFAULT_ORIGIN = 'http://127.0.0.1:3080'
const TOKEN_RE = /^[0-9a-f]{64}$/
const DEFAULT_TIMEOUT_MS = 8_000
const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000

/** Resolve `$DSH_HOME` with the same rule as `packages/plugin/src/paths.js`. */
export function resolveDshHome(override) {
  if (typeof override === 'string' && override.trim() !== '') return override.trim()
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.trim() !== '') return env.trim()
  return join(homedir(), '.dsh')
}

/**
 * Read `$DSH_HOME/ext-bridge-token` (D21). Never generates or copies it.
 * @param {{ dshHome?: string, readFileImpl?: typeof readFile }} [options]
 * @returns {Promise<string>}
 */
export async function readBridgeToken(options = {}) {
  const home = resolveDshHome(options.dshHome)
  const reader = options.readFileImpl || readFile
  const text = (await reader(join(home, TOKEN_FILE), 'utf8')).trim()
  if (!TOKEN_RE.test(text)) {
    throw new Error(`Invalid bridge token format in ${join(home, TOKEN_FILE)}`)
  }
  return text
}

/**
 * Read `$DSH_HOME/ext-bridge-endpoint.json` if available.
 * @param {{ dshHome?: string, readFileImpl?: typeof readFile }} [options]
 * @returns {Promise<{ url: string, wsUrl: string, instanceId: string | null } | null>}
 */
export async function readEndpointRecord(options = {}) {
  const home = resolveDshHome(options.dshHome)
  const reader = options.readFileImpl || readFile
  try {
    const raw = await reader(join(home, ENDPOINT_FILE), 'utf8')
    const data = JSON.parse(raw)
    if (!data || typeof data !== 'object') return null
    if (data.app !== DISCOVERY_APP) return null
    const rawUrl = typeof data.origin === 'string' && data.origin ? data.origin : data.url
    const url = typeof rawUrl === 'string' ? rawUrl.replace(/\/+$/, '') : ''
    if (!url) return null
    const wsUrl = typeof data.wsUrl === 'string' && data.wsUrl ? data.wsUrl : toWsUrl(url)
    const instanceId = typeof data.instanceId === 'string' && data.instanceId ? data.instanceId : null
    return { url, wsUrl, instanceId }
  } catch {
    return null
  }
}

function toWsUrl(httpUrl) {
  const parsed = new URL(httpUrl)
  const scheme = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${parsed.host}${WS_PATH}`
}

async function probeHealth(origin, fetchImpl, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${origin.replace(/\/+$/, '')}${HEALTH_PATH}`, {
      signal: controller.signal,
    })
    if (!res.ok) return null
    const body = await res.json()
    if (!body || typeof body !== 'object' || body.ok !== true) return null
    return {
      httpUrl: origin.replace(/\/+$/, ''),
      wsUrl: typeof body.wsUrl === 'string' && body.wsUrl ? body.wsUrl : toWsUrl(origin),
      instanceId: typeof body.instanceId === 'string' && body.instanceId ? body.instanceId : null,
    }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function probeLocator(fetchImpl, timeoutMs) {
  for (const port of LOCATE_PORTS) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await fetchImpl(`http://${LOCATE_HOST}:${port}${LOCATE_PATH}`, {
        signal: controller.signal,
      })
      if (!res.ok) continue
      const body = await res.json()
      if (!body || typeof body !== 'object' || body.app !== DISCOVERY_APP || typeof body.url !== 'string') continue
      const health = await probeHealth(body.url, fetchImpl, timeoutMs)
      if (health && (!body.instanceId || !health.instanceId || body.instanceId === health.instanceId)) {
        return health
      }
    } catch {
      // Try next locator port.
    } finally {
      clearTimeout(timer)
    }
  }
  return null
}

/**
 * Discover the running DSH host origin and WebSocket URL.
 * @param {{
 *   dshHome?: string,
 *   url?: string,
 *   fetchImpl?: typeof fetch,
 *   readFileImpl?: typeof readFile,
 *   timeoutMs?: number,
 * }} [options]
 * @returns {Promise<{ httpUrl: string, wsUrl: string, instanceId: string | null }>}
 */
export async function discoverHost(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 2_000

  if (typeof options.url === 'string' && options.url.trim() !== '') {
    const trimmed = options.url.trim().replace(/\/+$/, '')
    const httpUrl = trimmed.startsWith('ws://')
      ? `http://${trimmed.slice(5)}`
      : trimmed.startsWith('wss://')
        ? `https://${trimmed.slice(6)}`
        : trimmed
    const normalizedHttp = httpUrl.replace(/\/ext\/anno$/, '')
    return {
      httpUrl: normalizedHttp,
      wsUrl: toWsUrl(normalizedHttp),
      instanceId: null,
    }
  }

  const record = await readEndpointRecord(options)
  if (record && typeof fetchImpl === 'function') {
    const verified = await probeHealth(record.url, fetchImpl, timeoutMs)
    if (verified && (!record.instanceId || !verified.instanceId || record.instanceId === verified.instanceId)) {
      return verified
    }
  } else if (record) {
    return { httpUrl: record.url, wsUrl: record.wsUrl, instanceId: record.instanceId }
  }

  if (typeof fetchImpl === 'function') {
    const located = await probeLocator(fetchImpl, timeoutMs)
    if (located) return located
    const fallback = await probeHealth(DEFAULT_ORIGIN, fetchImpl, timeoutMs)
    if (fallback) return fallback
  }

  return {
    httpUrl: DEFAULT_ORIGIN,
    wsUrl: toWsUrl(DEFAULT_ORIGIN),
    instanceId: null,
  }
}

/**
 * Create a host-side WebSocket bridge for DSH Desktop's `<webview>` injector.
 * @param {{
 *   dshHome?: string,
 *   url?: string,
 *   token?: string,
 *   clientId?: string,
 *   WebSocketImpl?: typeof WebSocket,
 *   fetchImpl?: typeof fetch,
 *   readFileImpl?: typeof readFile,
 *   requestTimeoutMs?: number,
 *   logger?: { info?: Function, warn?: Function, debug?: Function },
 * }} [options]
 */
export function createHostBridge(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket
  const requestTimeoutMs =
    Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_TIMEOUT_MS
  const log = {
    info: options.logger?.info ?? (() => {}),
    warn: options.logger?.warn ?? (() => {}),
    debug: options.logger?.debug ?? (() => {}),
  }
  const clientId = options.clientId || 'dsh-webview-injector'

  /** @type {Set<(msg: any) => void>} */
  const listeners = new Set()
  /** @type {Map<string, { resolve: Function, reject: Function, timer: any }>} */
  const pending = new Map()

  let closed = false
  let ws = null
  let connected = false
  let connectPromise = null
  let reconnectTimer = 0
  let reconnectAttempt = 0
  let reqCounter = 1
  let currentHttpUrl = ''
  let currentToken = ''

  function emit(message) {
    for (const listener of listeners) {
      try {
        listener(message)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  function statusPayload() {
    return {
      connected: connected ? 'ok' : '',
      connection: connected ? 'connected' : 'disconnected',
      outbox: 0,
    }
  }

  function rejectAllPending(reason) {
    for (const [reqId, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      pending.delete(reqId)
      entry.reject(new Error(reason))
    }
  }

  function scheduleReconnect() {
    if (closed || reconnectTimer) return
    const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** reconnectAttempt)
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = 0
      void connect().catch(() => {})
    }, delay)
    reconnectTimer.unref?.()
  }

  async function connect() {
    if (closed) throw new Error('Bridge is closed')
    if (connected && ws) return
    if (connectPromise) return connectPromise

    connectPromise = (async () => {
      if (typeof WebSocketImpl !== 'function') {
        throw new Error('No WebSocket implementation available')
      }
      const token = options.token || (await readBridgeToken(options))
      const endpoint = await discoverHost({ ...options, fetchImpl })
      currentToken = token
      currentHttpUrl = endpoint.httpUrl

      await new Promise((resolve, reject) => {
        const socket = new WebSocketImpl(endpoint.wsUrl)
        ws = socket
        let settled = false

        const cleanupOpen = () => {
          socket.removeEventListener?.('open', onOpen)
          socket.removeEventListener?.('error', onError)
        }

        const onOpen = () => {
          cleanupOpen()
          socket.send(
            encodeFrame({
              t: 'hello',
              version: PROTOCOL_VERSION,
              token,
              clientId,
            }),
          )
        }

        const onError = (err) => {
          if (settled) return
          settled = true
          cleanupOpen()
          reject(err instanceof Error ? err : new Error('WebSocket connection error'))
        }

        const onMessage = (event) => {
          const text = typeof event?.data === 'string' ? event.data : String(event?.data ?? '')
          const parsed = parseServerFrame(text)
          if (!parsed.ok) return
          const frame = parsed.frame

          if (frame.t === 'hello.ok') {
            if (!settled) {
              settled = true
              connected = true
              reconnectAttempt = 0
              emit({ type: 'anno.status', ...statusPayload() })
              resolve()
            }
            return
          }

          if (frame.t === 'error') {
            const message = frame.message || frame.code || 'Host error'
            if (!settled) {
              settled = true
              reject(new Error(message))
              return
            }
            if (frame.reqId && pending.has(frame.reqId)) {
              const entry = pending.get(frame.reqId)
              pending.delete(frame.reqId)
              clearTimeout(entry.timer)
              entry.reject(new Error(message))
              return
            }
            // Uncorrelated protocol error (e.g. validation rejection on an in-flight frame):
            // fail pending requests immediately instead of waiting for requestTimeoutMs.
            if (pending.size > 0) {
              rejectAllPending(message)
            } else {
              log.warn(`injector-dsh: host error: ${message}`)
            }
            return
          }

          if (frame.reqId && pending.has(frame.reqId)) {
            const entry = pending.get(frame.reqId)
            pending.delete(frame.reqId)
            clearTimeout(entry.timer)
            entry.resolve(frame)
            return
          }

          if (frame.t === 'anno.event') {
            emit({ type: 'anno.event', event: frame.type, eventType: frame.type, record: frame.record, seq: frame.seq })
          } else if (frame.t === 'pick.request') {
            emit({
              type: 'anno.pick.request',
              pickId: frame.pickId,
              prompt: frame.prompt,
              mode: frame.mode,
              timeoutMs: frame.timeoutMs,
            })
          } else if (frame.t === 'pick.cancel') {
            emit({ type: 'anno.pick.cancel', pickId: frame.pickId, reason: frame.reason })
          }
        }

        const onClose = () => {
          const wasConnected = connected
          connected = false
          if (ws === socket) ws = null
          rejectAllPending('WebSocket closed')
          if (wasConnected) emit({ type: 'anno.status', ...statusPayload() })
          if (!settled) {
            settled = true
            reject(new Error('WebSocket closed before handshake'))
          }
          scheduleReconnect()
        }

        if (typeof socket.addEventListener === 'function') {
          socket.addEventListener('open', onOpen)
          socket.addEventListener('message', onMessage)
          socket.addEventListener('error', onError)
          socket.addEventListener('close', onClose)
        } else if (typeof socket.on === 'function') {
          socket.on('open', onOpen)
          socket.on('message', (data) => onMessage({ data: data.toString() }))
          socket.on('error', onError)
          socket.on('close', onClose)
        }
      })
    })()

    try {
      await connectPromise
    } finally {
      connectPromise = null
    }
  }

  function sendAndWait(frame) {
    if (!connected || !ws) {
      return Promise.reject(new Error('Not connected to DSH host'))
    }
    const reqId = `inj-${reqCounter++}`
    const payload = { ...frame, reqId }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(reqId)
        reject(new Error(`Request ${frame.t} timed out`))
      }, requestTimeoutMs)
      timer.unref?.()
      pending.set(reqId, { resolve, reject, timer })
      try {
        ws.send(encodeFrame(payload))
      } catch (err) {
        clearTimeout(timer)
        pending.delete(reqId)
        reject(err)
      }
    })
  }

  async function authedFetch(path, init = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable')
    if (!currentHttpUrl || !currentToken) await connect()
    const res = await fetchImpl(`${currentHttpUrl}${path}`, {
      ...init,
      headers: {
        ...(init.headers || {}),
        Authorization: `Bearer ${currentToken}`,
      },
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      throw new Error((data && (data.error || data.message)) || `HTTP ${res.status}`)
    }
    return data
  }

  /**
   * Handle one outbound content-script message and return the flat reply.
   * @param {any} message
   * @returns {Promise<any>}
   */
  async function request(message) {
    if (!message || typeof message !== 'object') return { ok: false, error: 'Invalid message' }
    const type = message.type

    try {
      if (!connected) await connect()
    } catch (err) {
      log.warn(`injector-dsh: connect failed: ${err instanceof Error ? err.message : String(err)}`)
      if (type === 'anno.content.ready') {
        return { ok: true, records: [], status: statusPayload() }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    try {
      switch (type) {
        case 'anno.content.ready': {
          if (message.restricted) return { ok: true, records: [], status: statusPayload() }
          const res = await sendAndWait({ t: 'anno.query', url: String(message.url || '') })
          return { ok: true, records: res.records || [], status: statusPayload() }
        }
        case 'anno.query': {
          const res = await sendAndWait({ t: 'anno.query', url: String(message.url || '') })
          return { ok: true, records: res.records || [] }
        }
        case 'anno.status': {
          return { ok: true, ...statusPayload() }
        }
        case 'anno.submit': {
          const draft = message.record && typeof message.record === 'object' ? { ...message.record } : {}
          if (!draft.id) draft.id = newAnnotationId()
          const record = normalizeRecord(draft)
          await sendAndWait({ t: 'anno.create', record })
          return { ok: true, record }
        }
        case 'anno.mutate': {
          await sendAndWait({
            t: 'anno.mutate',
            id: message.id,
            action: message.action,
            note: message.note,
            comment: message.comment,
          })
          return { ok: true }
        }
        case 'anno.pick.result': {
          ws.send(
            encodeFrame({
              t: 'pick.result',
              pickId: message.pickId,
              ok: message.ok === true,
              record: message.record,
              reason: message.reason,
            }),
          )
          return { ok: true }
        }
        case 'anno.sessions': {
          const data = await authedFetch(SESSIONS_PATH, { method: 'GET' })
          return { ok: true, ...(data || {}) }
        }
        case 'anno.session.create': {
          const data = await authedFetch(SESSION_CREATE_PATH, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              mode: message.mode,
              workspaceId: message.workspaceId,
              path: message.path,
              title: message.title,
            }),
          })
          return { ok: true, ...(data || {}) }
        }
        case 'anno.fs.dirs': {
          const pathParam =
            typeof message.path === 'string' && message.path !== '' ? `?path=${encodeURIComponent(message.path)}` : ''
          const data = await authedFetch(`${DIRS_PATH}${pathParam}`, { method: 'GET' })
          return { ok: true, ...(data || {}) }
        }
        default:
          return { ok: false, error: `Unsupported message type: ${String(type)}` }
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  function onEvent(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function close() {
    closed = true
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = 0
    }
    connected = false
    rejectAllPending('Bridge closed')
    if (ws) {
      try {
        ws.close()
      } catch {
        // Ignore close errors.
      }
      ws = null
    }
  }

  return {
    connect,
    request,
    onEvent,
    status: statusPayload,
    close,
  }
}
