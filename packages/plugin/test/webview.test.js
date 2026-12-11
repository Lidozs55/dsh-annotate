import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createBridge } from '../src/bridge.js'
import { createFocusStore, focusedSession } from '../src/focus.js'
import { describeAnchor, formatAnnoMention } from '../src/protocol.js'
import { createMentionQueue } from '../src/queue.js'
import { AnnotationStore } from '../src/store.js'
import {
  WEBVIEW_BUNDLE_PATH,
  WEBVIEW_RPC_PATH,
  createWebviewRpcHandler,
  registerWebviewRoutes,
} from '../src/webview.js'

const VALID_TOKEN = 'b'.repeat(64)

function sampleElementRecord(overrides = {}) {
  return {
    url: 'https://example.com/dashboard',
    title: 'Dashboard',
    anchor: {
      kind: 'element',
      selector: 'button#deploy',
      fingerprint: { tag: 'button', id: 'deploy', textExcerpt: 'Deploy' },
      rect: { x: 10, y: 20, w: 80, h: 32 },
    },
    comment: '',
    routing: { source: 'user', label: '批注 · <button> Deploy' },
    ...overrides,
  }
}

function createFakeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

function invokeRoute(route, { method = 'GET', headers = {}, body = '' } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter()
    req.method = method
    req.headers = headers
    req.url = route.path

    let status = 200
    let resHeaders = {}
    const chunks = []
    const res = {
      writeHead(code, hdrs) {
        status = code
        resHeaders = hdrs || {}
      },
      end(chunk) {
        if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        resolve({ status, headers: resHeaders, text: Buffer.concat(chunks).toString('utf8') })
      },
    }

    route.handler(req, res)
    if (body !== '') req.emit('data', Buffer.from(body))
    req.emit('end')
  })
}

test('webview RPC handles ready, sessions, submit -> mention queue, mutate, and pick', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-webview-'))
  try {
    const store = new AnnotationStore({ dir })
    await store.load()
    const queue = createMentionQueue({ dir })
    await queue.load()
    const focus = createFocusStore({ dir })
    await focus.load()
    await focus.set('session-active-1')

    const broadcasted = []
    const bridge = createBridge({
      store,
      token: VALID_TOKEN,
      onBroadcast: (frame) => broadcasted.push(frame),
      hasExternalClients: () => true,
      onCreated: async (record) => {
        const sessionId = record.routing?.sessionId || focusedSession(focus)
        if (!sessionId) return
        const label = record.routing?.label || describeAnchor(record)
        const mention = formatAnnoMention({ id: record.id, label })
        await queue.enqueue({ id: record.id, sessionId, mention, label })
      },
    })

    const catalog = {
      async list() {
        return {
          items: [
            { id: 'session-active-1', title: 'Current chat', updatedAt: 200, running: false, blank: false },
            { id: 'session-other-2', title: 'Other chat', updatedAt: 100, running: false, blank: false },
          ],
          total: 2,
          truncated: false,
        }
      },
    }
    const provisioner = {
      async listWorkspaces() {
        return [{ id: 'ws-1', title: 'dsh-annotate', path: '/tmp/dsh-annotate' }]
      },
      async createSession(req) {
        return { sessionId: `created-${req.mode}`, workspace: null }
      },
    }

    const rpc = createWebviewRpcHandler({ bridge, catalog, provisioner, focus })

    // 1. ready
    const ready = await rpc({ type: 'anno.content.ready', url: 'https://example.com/dashboard', restricted: false })
    assert.equal(ready.ok, true)
    assert.equal(ready.status.connected, 'ok')
    assert.deepEqual(ready.records, [])

    // 2. sessions catalog with focused defaultSessionId
    const sessions = await rpc({ type: 'anno.sessions' })
    assert.equal(sessions.ok, true)
    assert.equal(sessions.defaultSessionId, 'session-active-1')
    assert.equal(sessions.items.length, 2)
    assert.equal(sessions.workspaces.length, 1)

    // 3. submit element annotation -> stored, broadcast, and enqueued into mention queue
    const submitted = await rpc({ type: 'anno.submit', record: sampleElementRecord() })
    assert.equal(submitted.ok, true)
    assert.ok(submitted.record.id)
    assert.equal(
      broadcasted.some((frame) => frame.t === 'anno.event' && frame.type === 'created'),
      true,
    )

    const queued = queue.list('session-active-1')
    assert.equal(queued.length, 1)
    assert.ok(queued[0].mention.includes(submitted.record.id))

    // 4. query returns the stored record
    const queried = await rpc({ type: 'anno.query', url: 'https://example.com/dashboard' })
    assert.equal(queried.ok, true)
    assert.equal(queried.records.length, 1)
    assert.equal(queried.records[0].id, submitted.record.id)

    // 5. mutate delete removes it
    const deleted = await rpc({ type: 'anno.mutate', id: submitted.record.id, action: 'delete' })
    assert.equal(deleted.ok, true)
    assert.equal((await rpc({ type: 'anno.query', url: 'https://example.com/dashboard' })).records.length, 0)

    // 6. pick request + pick result via RPC
    const pickPromise = bridge.requestPick({ mode: 'element', prompt: 'Click button', timeoutMs: 5_000 })
    const pickFrame = broadcasted.find((frame) => frame.t === 'pick.request')
    assert.ok(pickFrame?.pickId)
    const pickReply = await rpc({
      type: 'anno.pick.result',
      pickId: pickFrame.pickId,
      ok: true,
      record: submitted.record,
    })
    assert.equal(pickReply.ok, true)
    const pickResult = await pickPromise
    assert.equal(pickResult.ok, true)
    assert.equal(pickResult.record.id, submitted.record.id)

    // 7. session create
    const created = await rpc({ type: 'anno.session.create', mode: 'default' })
    assert.equal(created.ok, true)
    assert.equal(created.sessionId, 'created-default')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('registerWebviewRoutes enforces pageGate, serves bundle, and handles RPC', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-webview-route-'))
  try {
    const store = new AnnotationStore({ dir })
    await store.load()
    const bridge = createBridge({ store, token: VALID_TOKEN })
    const webServer = createFakeWebServer()

    const dispose = registerWebviewRoutes(webServer, {
      bridge,
      bundleLoader: async () => '/* bundle */ globalThis.__TEST_BUNDLE__ = true;',
    })

    const bundleRoute = webServer.routes.get(WEBVIEW_BUNDLE_PATH)
    const rpcRoute = webServer.routes.get(WEBVIEW_RPC_PATH)
    assert.ok(bundleRoute)
    assert.ok(rpcRoute)

    // Cross-origin request is rejected by default same-origin gate
    const denied = await invokeRoute(bundleRoute, { method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(denied.status, 403)

    // Same-origin bundle request succeeds
    const okBundle = await invokeRoute(bundleRoute, { method: 'GET', headers: { 'sec-fetch-site': 'same-origin' } })
    assert.equal(okBundle.status, 200)
    assert.match(okBundle.headers['content-type'], /application\/javascript/)
    assert.ok(okBundle.text.includes('__TEST_BUNDLE__'))

    // Same-origin RPC request succeeds
    const okRpc = await invokeRoute(rpcRoute, {
      method: 'POST',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'anno.status' }),
    })
    assert.equal(okRpc.status, 200)
    const parsed = JSON.parse(okRpc.text)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.connected, 'ok')

    dispose()
    assert.equal(webServer.routes.size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('client readHostThemeTokens maps DSH --dsw-* variables in both light and dark modes', async () => {
  const { readFileSync } = await import('node:fs')
  const vm = await import('node:vm')
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

  let loaded = null
  const vars = {
    '--dsw-alias-bg-layer-1': '#ffffff',
    '--dsw-alias-bg-module-platform': '#f7f7f8',
    '--dsw-alias-label-primary': '#222222',
    '--dsw-alias-label-secondary': '#666666',
    '--dsw-alias-border-l2': 'rgba(0, 0, 0, 0.12)',
    '--dsw-alias-button-primary-fill': '#4d6bfe',
  }
  let darkAttr = false

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(mod) {
          loaded = mod.factory(() => ({ createElement: () => ({}) }))
        },
      },
      getComputedStyle: () => ({
        getPropertyValue: (name) => vars[name] || '',
      }),
    },
    document: {
      documentElement: {},
      body: {
        hasAttribute: (attr) => attr === 'data-ds-dark-theme' && darkAttr,
      },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  vm.runInNewContext(clientSource, sandbox)

  const lightTokens = loaded.readHostThemeTokens()
  assert.equal(lightTokens['--chrome-solid'], '#ffffff')
  assert.equal(lightTokens['--panel'], '#f7f7f8')
  assert.equal(lightTokens['--ink'], '#222222')
  assert.equal(lightTokens['--accent'], '#4d6bfe')
  assert.equal(lightTokens['--field'], 'rgba(0, 0, 0, 0.04)')

  darkAttr = true
  vars['--dsw-alias-bg-layer-1'] = '#232324'
  const darkTokens = loaded.readHostThemeTokens()
  assert.equal(darkTokens['--chrome-solid'], '#232324')
  assert.equal(darkTokens['--field'], 'rgba(255, 255, 255, 0.05)')
})

test('client isDshDesktopHost detects dsh-app:// and Electron while excluding regular browsers', async () => {
  const { readFileSync } = await import('node:fs')
  const vm = await import('node:vm')
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

  const loadWith = (protocol, userAgent) => {
    let loaded = null
    const sandbox = {
      window: {
        location: { protocol, origin: `${protocol}//app` },
        navigator: { userAgent },
        __ModuleLoader__: {
          load(mod) {
            loaded = mod.factory(() => ({ createElement: () => ({}) }))
          },
        },
      },
      document: { documentElement: {}, body: null },
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    }
    vm.runInNewContext(clientSource, sandbox)
    return loaded
  }

  assert.equal(loadWith('dsh-app:', 'Mozilla/5.0').isDshDesktopHost(), true)
  assert.equal(loadWith('http:', 'Mozilla/5.0 Electron/33.0.0 Chrome/130.0').isDshDesktopHost(), true)
  assert.equal(loadWith('http:', 'Mozilla/5.0 Firefox/132.0').isDshDesktopHost(), false)
  assert.equal(loadWith('https:', 'Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36').isDshDesktopHost(), false)
})

test('webview RPC accepts anno.mode.changed gracefully', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-webview-mode-'))
  try {
    const store = new AnnotationStore({ dir })
    await store.load()
    const bridge = createBridge({ store, token: VALID_TOKEN })
    const rpc = createWebviewRpcHandler({ bridge })
    const reply = await rpc({ type: 'anno.mode.changed', active: true, source: 'user' })
    assert.deepEqual(reply, { ok: true })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('client createSurfaceCoordinator unifies numbering, composer mutex, mode sync, navigation reset, and host HUD offset', async () => {
  const { readFileSync } = await import('node:fs')
  const vm = await import('node:vm')
  const clientSource = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

  let loaded = null
  const sandbox = {
    window: {
      location: { protocol: 'dsh-app:', origin: 'dsh-app://app' },
      navigator: { userAgent: 'Electron' },
      __ModuleLoader__: {
        load(mod) {
          loaded = mod.factory(() => ({ createElement: () => ({}) }))
        },
      },
    },
    document: { documentElement: {}, body: null },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  }
  vm.runInNewContext(clientSource, sandbox)

  const rpcCalls = []
  const coordinator = loaded.createSurfaceCoordinator({
    sendRpc: async (msg) => {
      rpcCalls.push(msg)
      return { ok: true }
    },
    readThemeTokens: () => ({ '--chrome-solid': '#18181b' }),
    readHostHudOffset: () => ({ '--hud-top': '48px', '--pick-top': '94px' }),
  })

  const hostInbox = []
  const guest1Inbox = []
  const guest2Inbox = []
  coordinator.registerSurface({ id: 'host', isHost: true, receive: (m) => hostInbox.push(m) })
  coordinator.registerSurface({ id: 'guest-1', isHost: false, receive: (m) => guest1Inbox.push(m) })
  coordinator.registerSurface({ id: 'guest-2', isHost: false, receive: (m) => guest2Inbox.push(m) })

  // Host receives --hud-top offset; guests receive base theme only + suppressHud: true
  const hostTheme = hostInbox.find((m) => m.type === 'anno.theme')
  const guestTheme = guest1Inbox.find((m) => m.type === 'anno.theme')
  assert.equal(hostTheme.tokens['--hud-top'], '48px')
  assert.equal(guestTheme.tokens['--hud-top'], undefined)
  assert.equal(guestTheme.tokens['--chrome-solid'], '#18181b')
  assert.ok(guest1Inbox.some((m) => m.type === 'anno.surface' && m.suppressHud === true))

  // Global numbering merges host + guest records sorted by createdAt and updates extraCounts
  hostInbox.length = 0
  guest1Inbox.length = 0
  await coordinator.handleOutbound('host', {
    type: 'anno.counts.changed',
    total: 2,
    resolved: 1,
    records: [
      { id: 'an-1', createdAt: '2026-12-11T00:00:01Z' },
      { id: 'an-3', createdAt: '2026-12-11T00:00:03Z' },
    ],
  })
  await coordinator.handleOutbound('guest-1', {
    type: 'anno.counts.changed',
    total: 1,
    resolved: 0,
    records: [{ id: 'an-2', createdAt: '2026-12-11T00:00:02Z' }],
  })
  const plain = (v) => JSON.parse(JSON.stringify(v))
  assert.deepEqual(plain(coordinator.getState().indexMap), { 'an-1': 1, 'an-2': 2, 'an-3': 3 })
  const latestHostSurface = [...hostInbox].reverse().find((m) => m.type === 'anno.surface')
  assert.deepEqual(plain(latestHostSurface.extraCounts), { total: 1, resolved: 0 })
  assert.deepEqual(plain(latestHostSurface.indexMap), { 'an-1': 1, 'an-2': 2, 'an-3': 3 })
  assert.ok(guest1Inbox.some((m) => m.type === 'anno.surface' && m.indexMap?.['an-2'] === 2))

  // Composer mutex: opening composer on guest-1 closes host and guest-2, not guest-1
  hostInbox.length = 0
  guest1Inbox.length = 0
  guest2Inbox.length = 0
  await coordinator.handleOutbound('guest-1', { type: 'anno.composer.opened' })
  assert.ok(hostInbox.some((m) => m.type === 'anno.composer.close'))
  assert.ok(guest2Inbox.some((m) => m.type === 'anno.composer.close'))
  assert.equal(guest1Inbox.length, 0)

  // Mode sync & clear fan-out
  await coordinator.handleOutbound('host', { type: 'anno.mode.changed', active: true })
  assert.equal(coordinator.getState().active, true)
  assert.ok(guest1Inbox.some((m) => m.type === 'anno.activate' && m.source === 'sync'))

  await coordinator.handleOutbound('host', { type: 'anno.clear.request', kind: 'all' })
  assert.ok(guest1Inbox.some((m) => m.type === 'anno.clear' && m.kind === 'all'))
  assert.ok(guest2Inbox.some((m) => m.type === 'anno.clear' && m.kind === 'all'))

  // Navigation reset: anno.content.ready on guest-1 drops stale guest-1 counts/records immediately
  hostInbox.length = 0
  await coordinator.handleOutbound('guest-1', { type: 'anno.content.ready', url: 'https://new.example.com/' })
  assert.deepEqual(plain(coordinator.getState().indexMap), { 'an-1': 1, 'an-3': 2 })
  const resetHostSurface = [...hostInbox].reverse().find((m) => m.type === 'anno.surface')
  assert.deepEqual(plain(resetHostSurface.extraCounts), { total: 0, resolved: 0 })
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].type, 'anno.content.ready')

  coordinator.dispose()
})
