/**
 * Host-side routes for DSH Desktop's embedded `<webview>` annotation layer.
 *
 * The embedded browser runs inside the Host's own GUI (`dsh-app://app/`), where
 * `packages/plugin/client.js` already holds same-origin session trust via
 * `pageGate` and an open SSE stream (`/ext/anno/events`). Serving the content
 * bundle and forwarding guest RPC messages behind that same gate removes any
 * dependency on reading `$DSH_HOME/ext-bridge-token` from the renderer process
 * while reusing the exact Host store, session catalog, provisioner, and
 * mention-queue pipeline.
 *
 * @module dsh-marker/webview
 */

import { focusedSession } from './focus.js'
import { LIMITS, validateDirsPath, validateSessionCreateRequest } from './protocol.js'
import { defaultId } from './sessions.js'

export const WEBVIEW_BUNDLE_PATH = '/ext/anno/webview/bundle.js'
export const WEBVIEW_RPC_PATH = '/ext/anno/webview/rpc'

const MAX_RPC_BODY_BYTES = LIMITS.imageBase64Chars + 64 * 1024

const CONNECTED_STATUS = Object.freeze({
  connected: 'ok',
  connection: 'connected',
  outbox: 0,
})

/**
 * Default bundle loader: reuses `packages/injector-dsh`'s `buildContentBundle()`
 * inside the monorepo so the content-script load order and guest bridge shim
 * stay a single source of truth.
 * @returns {Promise<string>}
 */
async function defaultBundleLoader() {
  const mod = await import('../../injector-dsh/src/bundle.js')
  return mod.buildContentBundle()
}

/**
 * Build the RPC dispatcher for guest `<webview>` messages.
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} [options.catalog]
 * @param {any} [options.provisioner]
 * @param {any} [options.dirBrowser]
 * @param {any} [options.focus]
 * @param {{ warn?: (...args: any[]) => void }} [options.logger]
 */
export function createWebviewRpcHandler({ bridge, catalog, provisioner, dirBrowser, focus, logger }) {
  /**
   * Handle one content-script message from the embedded `<webview>`.
   * @param {any} message
   * @returns {Promise<Record<string, any>>}
   */
  return async function handleMessage(message) {
    if (!message || typeof message !== 'object') {
      return { ok: false, error: 'Invalid message' }
    }
    const type = message.type
    try {
      switch (type) {
        case 'anno.content.ready': {
          if (message.restricted === true) {
            return { ok: true, records: [], status: { ...CONNECTED_STATUS } }
          }
          const records = bridge.queryRecords(String(message.url ?? ''))
          return { ok: true, records, status: { ...CONNECTED_STATUS } }
        }
        case 'anno.query': {
          const records = bridge.queryRecords(String(message.url ?? ''))
          return { ok: true, records }
        }
        case 'anno.status': {
          return { ok: true, ...CONNECTED_STATUS }
        }
        case 'anno.mode.changed':
        case 'anno.hidden.changed':
        case 'anno.counts.changed':
        case 'anno.clear.request':
        case 'anno.composer.opened': {
          return { ok: true }
        }
        case 'anno.sessions': {
          if (!catalog) return { ok: false, error: 'Session catalog unavailable' }
          const value = await catalog.list({
            query: typeof message.query === 'string' ? message.query : '',
            ...(Number.isFinite(message.limit) ? { limit: message.limit } : {}),
            includeSubagents: message.includeSubagents === true,
          })
          let workspaces = []
          if (provisioner !== undefined) {
            try {
              workspaces = await provisioner.listWorkspaces()
            } catch (error) {
              logger?.warn?.(`annotations: workspace list unavailable (${messageOf(error)})`)
            }
          }
          const preferred = focus !== undefined ? focusedSession(focus) : undefined
          return {
            ok: true,
            ...value,
            workspaces,
            defaultSessionId: defaultId(value.items, preferred),
          }
        }
        case 'anno.session.create': {
          if (!provisioner) return { ok: false, error: 'Session creation unavailable' }
          const reqBody = {
            mode: message.mode,
            ...(message.workspaceId !== undefined ? { workspaceId: message.workspaceId } : {}),
            ...(message.path !== undefined ? { path: message.path } : {}),
            ...(message.title !== undefined ? { title: message.title } : {}),
          }
          const errors = validateSessionCreateRequest(reqBody)
          if (errors.length > 0) return { ok: false, error: errors.join('; ') }
          const created = await provisioner.createSession(reqBody)
          return { ok: true, ...created }
        }
        case 'anno.fs.dirs': {
          if (!dirBrowser) return { ok: false, error: 'Directory browsing unavailable' }
          const wanted = typeof message.path === 'string' ? message.path : ''
          const errors = validateDirsPath(wanted)
          if (errors.length > 0) return { ok: false, error: errors.join('; ') }
          const listing = await dirBrowser.list(wanted)
          return { ok: true, ...listing }
        }
        case 'anno.submit': {
          const result = await bridge.createRecord(message.record, {
            targetImageB64: message.targetImageB64,
            targetImageMime: message.targetImageMime,
          })
          return { ok: true, record: result.record }
        }
        case 'anno.mutate': {
          const result = await bridge.mutateRecord({
            id: message.id,
            action: message.action,
            note: message.note,
            comment: message.comment,
          })
          if (!result.ok) return { ok: false, error: result.error }
          return { ok: true }
        }
        case 'anno.pick.result': {
          bridge.submitPickResult({
            pickId: message.pickId,
            ok: message.ok === true,
            record: message.record,
            reason: message.reason,
          })
          return { ok: true }
        }
        default:
          return { ok: false, error: `Unsupported message type: ${String(type)}` }
      }
    } catch (error) {
      return { ok: false, error: messageOf(error) }
    }
  }
}

/**
 * Register the page-gated bundle and RPC routes on the DSH Host webserver.
 * @param {any} webServer
 * @param {object} options
 * @param {any} options.bridge
 * @param {any} [options.catalog]
 * @param {any} [options.provisioner]
 * @param {any} [options.dirBrowser]
 * @param {any} [options.focus]
 * @param {(request: any) => 401 | 403 | undefined} [options.gate]
 * @param {() => Promise<string>} [options.bundleLoader]
 * @param {{ warn?: (...args: any[]) => void }} [options.logger]
 * @returns {() => void} disposer
 */
export function registerWebviewRoutes(
  webServer,
  { bridge, catalog, provisioner, dirBrowser, focus, gate = headerGate, bundleLoader = defaultBundleLoader, logger },
) {
  const handleRpc = createWebviewRpcHandler({ bridge, catalog, provisioner, dirBrowser, focus, logger })
  /** @type {Promise<string> | null} */
  let cachedBundlePromise = null

  function loadBundle() {
    if (cachedBundlePromise === null) {
      cachedBundlePromise = Promise.resolve()
        .then(() => bundleLoader())
        .catch((error) => {
          cachedBundlePromise = null
          throw error
        })
    }
    return cachedBundlePromise
  }

  const disposeBundle = webServer.register({
    kind: 'exact',
    path: WEBVIEW_BUNDLE_PATH,
    auth: 'anonymous',
    handler: (request, response) => {
      const rejection = gate(request)
      if (rejection !== undefined) {
        sendJson(response, rejection, { ok: false, error: rejection === 401 ? 'auth' : 'origin' })
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { ok: false, error: 'method' }, { allow: 'GET, HEAD' })
        return
      }
      loadBundle()
        .then((script) => {
          response.writeHead(200, {
            'content-type': 'application/javascript; charset=utf-8',
            'cache-control': 'no-store',
            vary: 'sec-fetch-site',
          })
          response.end(request.method === 'HEAD' ? undefined : script)
        })
        .catch((error) => {
          logger?.warn?.(`annotations: failed to build webview content bundle (${messageOf(error)})`)
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        })
    },
  })

  const disposeRpc = webServer.register({
    kind: 'exact',
    path: WEBVIEW_RPC_PATH,
    auth: 'anonymous',
    handler: (request, response) => {
      const rejection = gate(request)
      if (rejection !== undefined) {
        sendJson(response, rejection, { ok: false, error: rejection === 401 ? 'auth' : 'origin' })
        return
      }
      if (request.method !== 'POST') {
        sendJson(response, 405, { ok: false, error: 'method' }, { allow: 'POST' })
        return
      }
      readJsonBody(request, MAX_RPC_BODY_BYTES)
        .then((body) => handleRpc(body))
        .then((reply) => sendJson(response, 200, reply))
        .catch((error) => {
          const status = error?.code === 'too-large' ? 413 : 400
          sendJson(response, status, { ok: false, error: messageOf(error) })
        })
    },
  })

  return () => {
    disposeBundle()
    disposeRpc()
  }
}

/** @param {any} response @param {number} status @param {any} payload @param {Record<string, string>} [extraHeaders] */
function sendJson(response, status, payload, extraHeaders = {}) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    vary: 'sec-fetch-site',
    ...extraHeaders,
  })
  response.end(JSON.stringify(payload))
}

/** @param {any} request @param {number} maxBytes */
function readJsonBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    request.on('data', (chunk) => {
      if (done) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      total += buf.length
      if (total > maxBytes) {
        done = true
        const err = new Error('request body too large')
        err.code = 'too-large'
        reject(err)
        return
      }
      chunks.push(buf)
    })
    request.on('end', () => {
      if (done) return
      done = true
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text === '' ? {} : JSON.parse(text))
      } catch {
        reject(new Error('invalid json'))
      }
    })
    request.on('error', (error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

/** @param {any} request */
function headerGate(request) {
  return request.headers?.['sec-fetch-site'] === 'same-origin' ? undefined : 403
}

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
