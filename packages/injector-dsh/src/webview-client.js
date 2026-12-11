/**
 * Electron `<webview>` client controller for dsh-marker.
 *
 * Injects the classic content-script bundle into `<webview>` via
 * `executeJavaScript()`, drains queued outbound messages from the guest,
 * forwards them through `bridge.request()`, and delivers replies and host push
 * events back into the guest.
 */

import { buildContentBundle, buildDrainExpression, buildReceiveExpression, buildResolveExpression } from './bundle.js'

const DEFAULT_POLL_MS = 120

/**
 * Toggle DevTools on an Electron `<webview>` element, degrading cleanly when
 * DevTools are disabled (e.g. packaged builds with `devTools: false`).
 * @param {any} webview
 * @returns {{ ok: boolean, opened?: boolean, error?: string }}
 */
export function toggleWebviewDevTools(webview) {
  if (!webview || typeof webview.openDevTools !== 'function') {
    return { ok: false, error: 'devtools-unavailable' }
  }
  try {
    if (typeof webview.isDevToolsOpened === 'function' && webview.isDevToolsOpened()) {
      if (typeof webview.closeDevTools === 'function') {
        webview.closeDevTools()
        return { ok: true, opened: false }
      }
    }
    webview.openDevTools()
    return { ok: true, opened: true }
  } catch {
    return { ok: false, error: 'devtools-unavailable' }
  }
}

/**
 * Inspect an element at guest coordinates `(x, y)` inside an Electron `<webview>`,
 * falling back to `openDevTools()` or graceful error when disabled.
 * @param {any} webview
 * @param {number} x
 * @param {number} y
 * @returns {{ ok: boolean, error?: string }}
 */
export function inspectWebviewElement(webview, x, y) {
  if (!webview) return { ok: false, error: 'devtools-unavailable' }
  try {
    if (typeof webview.inspectElement === 'function') {
      webview.inspectElement(Math.round(Number(x) || 0), Math.round(Number(y) || 0))
      return { ok: true }
    }
    if (typeof webview.openDevTools === 'function') {
      webview.openDevTools()
      return { ok: true }
    }
    return { ok: false, error: 'devtools-unavailable' }
  } catch {
    return { ok: false, error: 'devtools-unavailable' }
  }
}

/**
 * @param {{
 *   webview: {
 *     executeJavaScript: (code: string) => Promise<any>,
 *     addEventListener?: (event: string, listener: Function) => void,
 *     removeEventListener?: (event: string, listener: Function) => void,
 *   },
 *   bridge: {
 *     request: (msg: any) => Promise<any>,
 *     onEvent?: (listener: (msg: any) => void) => (() => void),
 *   },
 *   bundleScript?: string,
 *   extensionRoot?: string,
 *   pollMs?: number,
 *   logger?: { warn?: Function, debug?: Function },
 * }} options
 */
export function createWebviewController(options) {
  const { webview, bridge, extensionRoot } = options
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs >= 0 ? options.pollMs : DEFAULT_POLL_MS
  const log = {
    warn: options.logger?.warn ?? (() => {}),
    debug: options.logger?.debug ?? (() => {}),
  }

  let disposed = false
  let draining = false
  let cachedBundle = typeof options.bundleScript === 'string' ? options.bundleScript : ''
  let pollTimer = 0
  let unsubscribe = null

  async function getBundle() {
    if (cachedBundle) return cachedBundle
    cachedBundle = await buildContentBundle({ extensionRoot })
    return cachedBundle
  }

  async function inject() {
    if (disposed) return false
    const script = await getBundle()
    await webview.executeJavaScript(script)
    await drainOnce()
    return true
  }

  async function drainOnce() {
    if (disposed || draining) return
    draining = true
    try {
      const items = await webview.executeJavaScript(buildDrainExpression())
      if (!Array.isArray(items) || items.length === 0) return
      for (const item of items) {
        if (disposed) return
        if (!item || typeof item !== 'object') continue
        let reply
        if (item.message?.type === 'anno.devtools') {
          reply = toggleWebviewDevTools(webview)
        } else if (item.message?.type === 'anno.inspect') {
          reply = inspectWebviewElement(webview, item.message.x, item.message.y)
        } else {
          reply = await bridge.request(item.message)
        }
        if (disposed) return
        await webview.executeJavaScript(buildResolveExpression(item.id, reply))
      }
    } catch (err) {
      log.debug(`injector-dsh: drain failed: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      draining = false
    }
  }

  async function receive(message) {
    if (disposed) return
    try {
      await webview.executeJavaScript(buildReceiveExpression(message))
      await drainOnce()
    } catch (err) {
      log.debug(`injector-dsh: receive failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  async function activate(activateOptions = {}) {
    if (disposed) return
    await inject()
    await receive({
      type: 'anno.activate',
      source: activateOptions.source || 'injector',
      mode: activateOptions.mode || 'auto',
    })
  }

  const onDomReady = () => {
    void inject().catch((err) => {
      log.warn(`injector-dsh: auto-inject failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }

  const onDestroyed = () => {
    dispose()
  }

  if (typeof webview.addEventListener === 'function') {
    webview.addEventListener('dom-ready', onDomReady)
    webview.addEventListener('did-finish-load', onDomReady)
    webview.addEventListener('destroyed', onDestroyed)
  }

  if (typeof bridge.onEvent === 'function') {
    unsubscribe = bridge.onEvent((event) => {
      void receive(event)
    })
  }

  if (pollMs > 0) {
    pollTimer = setInterval(() => {
      void drainOnce()
    }, pollMs)
    pollTimer.unref?.()
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (pollTimer) {
      clearInterval(pollTimer)
      pollTimer = 0
    }
    if (typeof unsubscribe === 'function') {
      unsubscribe()
      unsubscribe = null
    }
    if (typeof webview.removeEventListener === 'function') {
      webview.removeEventListener('dom-ready', onDomReady)
      webview.removeEventListener('did-finish-load', onDomReady)
      webview.removeEventListener('destroyed', onDestroyed)
    }
  }

  return {
    inject,
    drainOnce,
    receive,
    activate,
    dispose,
  }
}
