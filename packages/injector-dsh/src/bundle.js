/**
 * Classic-script bundle builder and `executeJavaScript` expression helpers for
 * injecting dsh-marker's content layer into an Electron `<webview>` guest.
 *
 * The `<webview>` guest cannot reach DSH's `/ext/anno` WebSocket directly
 * because Electron's guest session policy cancels requests to the webServer
 * host. Instead, the guest bridge queues outbound messages in memory and the
 * host drains them via `webview.executeJavaScript()`.
 */

import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_EXTENSION_ROOT = join(here, '..', '..', 'extension')

/**
 * Exact content-script load order from `packages/extension/manifest.json`,
 * omitting `platform.js` (no WebExtension runtime inside `<webview>`).
 */
export const CONTENT_SCRIPT_FILES = Object.freeze([
  'src/shared/protocol.global.js',
  'src/content/anchor.js',
  'src/content/hydrator.js',
  'src/shared/shortcut.js',
  'src/content/ui/strings.js',
  'src/content/ui/styles.js',
  'src/content/ui/dom.js',
  'src/content/ui/overlay.js',
  'src/content/ui/hud.js',
  'src/content/ui/target.js',
  'src/content/ui/composer.js',
  'src/content/ui/badges.js',
  'src/content/ui/index.js',
  'src/content/main.js',
])

/**
 * Build the idempotent guest-side bridge shim that `content/main.js` reads
 * from `globalThis.__DSH_ANNO_BRIDGE__`.
 * @param {{ timeoutMs?: number }} [options]
 * @returns {string}
 */
export function createGuestBridgeScript(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 15_000
  return `;(function installGuestBridge(global) {
  if (global.__DSH_ANNO_HOST__ && global.__DSH_ANNO_BRIDGE__) return
  let nextId = 1
  const outbox = []
  const pending = new Map()
  const listeners = new Set()

  function send(message) {
    const id = nextId++
    return new Promise((resolve) => {
      const timer = global.setTimeout(() => {
        pending.delete(id)
        resolve(undefined)
      }, ${timeoutMs})
      pending.set(id, { resolve, timer })
      outbox.push({ id, message })
    })
  }

  function onMessage(listener) {
    if (typeof listener === 'function') listeners.add(listener)
  }

  function drain() {
    if (outbox.length === 0) return []
    return outbox.splice(0, outbox.length)
  }

  function resolve(id, reply) {
    const entry = pending.get(id)
    if (!entry) return false
    pending.delete(id)
    global.clearTimeout(entry.timer)
    entry.resolve(reply)
    return true
  }

  function receive(message) {
    const ns = global.__DSH_ANNO__
    if (ns && typeof ns.receive === 'function') {
      try {
        return ns.receive(message)
      } catch {
        return undefined
      }
    }
    for (const listener of listeners) {
      try {
        listener(message)
      } catch {
        // Isolate host listener failures.
      }
    }
    return undefined
  }

  global.__DSH_ANNO_BRIDGE__ = { send, onMessage }
  global.__DSH_ANNO_HOST__ = { drain, resolve, receive }
})(globalThis);\n`
}

/**
 * Concatenate the guest bridge shim and every classic content script in load
 * order into one self-contained script string for `webview.executeJavaScript()`.
 * @param {{ extensionRoot?: string, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function buildContentBundle(options = {}) {
  const extensionRoot = options.extensionRoot || DEFAULT_EXTENSION_ROOT
  const parts = [createGuestBridgeScript({ timeoutMs: options.timeoutMs })]
  for (const rel of CONTENT_SCRIPT_FILES) {
    const code = await readFile(join(extensionRoot, rel), 'utf8')
    parts.push(`// ── ${rel} ──\n${code}\n`)
  }
  return parts.join('\n')
}

/** Expression executed in the guest to drain queued outbound messages. */
export function buildDrainExpression() {
  return 'globalThis.__DSH_ANNO_HOST__ ? globalThis.__DSH_ANNO_HOST__.drain() : []'
}

/**
 * Expression executed in the guest to resolve one pending `send()` call.
 * @param {number} id
 * @param {unknown} reply
 */
export function buildResolveExpression(id, reply) {
  return `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.resolve(${JSON.stringify(id)}, ${JSON.stringify(reply ?? null)})`
}

/**
 * Expression executed in the guest to deliver an inbound host message.
 * @param {unknown} message
 */
export function buildReceiveExpression(message) {
  return `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.receive(${JSON.stringify(message)})`
}
