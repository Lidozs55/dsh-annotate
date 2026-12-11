import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import vm from 'node:vm'

import {
  buildContentBundle,
  buildDrainExpression,
  buildReceiveExpression,
  buildResolveExpression,
  createGuestBridgeScript,
  createHostBridge,
  createWebviewController,
  discoverHost,
  readBridgeToken,
  readEndpointRecord,
} from '../index.js'

const VALID_TOKEN = 'a'.repeat(64)

function createFakeDomContext() {
  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase()
      this.nodeType = 1
      this.id = ''
      this.className = ''
      this.textContent = ''
      this.title = ''
      this.type = ''
      this.value = ''
      this.disabled = false
      this.dataset = {}
      const styleProps = new Map()
      this.style = {
        setProperty(k, v) {
          styleProps.set(k, String(v))
        },
        getPropertyValue(k) {
          return styleProps.get(k) || ''
        },
        removeProperty(k) {
          styleProps.delete(k)
        },
      }
      this.children = []
      this.attributes = new Map()
      this.listeners = new Map()
      this.shadowRoot = null
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('shadow-root')
      return this.shadowRoot
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node && typeof node === 'object') node.parentNode = this
        this.children.push(node)
      }
    }
    appendChild(node) {
      if (node && typeof node === 'object') node.parentNode = this
      this.children.push(node)
      return node
    }
    insertBefore(node) {
      if (node && typeof node === 'object') node.parentNode = this
      this.children.push(node)
      return node
    }
    removeChild(node) {
      const idx = this.children.indexOf(node)
      if (idx >= 0) this.children.splice(idx, 1)
      if (node && typeof node === 'object') node.parentNode = null
      return node
    }
    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
        this.parentNode.removeChild(this)
      }
    }
    focus() {}
    setAttribute(k, v) {
      this.attributes.set(k, String(v))
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null
    }
    removeAttribute(k) {
      this.attributes.delete(k)
    }
    hasAttribute(k) {
      return this.attributes.has(k)
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    removeEventListener() {}
    querySelectorAll() {
      return []
    }
    querySelector() {
      return null
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }
    }
  }

  const body = new FakeElement('body')
  const documentElement = new FakeElement('html')
  const doc = {
    readyState: 'complete',
    contentType: 'text/html',
    title: 'Test Page',
    body,
    documentElement,
    createElement: (tag) => new FakeElement(tag),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    elementsFromPoint: () => [],
  }

  const sandbox = {
    document: doc,
    location: { href: 'https://example.com/app', protocol: 'https:', origin: 'https://example.com' },
    navigator: { language: 'zh-CN' },
    history: { pushState() {}, replaceState() {} },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    Element: FakeElement,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
    setTimeout,
    clearTimeout,
    getSelection: () => null,
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  return vm.createContext(sandbox)
}

test('createGuestBridgeScript queues outbound messages, drains, resolves, and is idempotent', async () => {
  const ctx = vm.createContext({ setTimeout, clearTimeout, globalThis: null })
  ctx.globalThis = ctx
  const script = createGuestBridgeScript({ timeoutMs: 500 })
  vm.runInContext(script, ctx)
  vm.runInContext(script, ctx)

  const pendingReply = vm.runInContext(
    `globalThis.__DSH_ANNO_BRIDGE__.send({ type: 'anno.query', url: 'https://example.com' })`,
    ctx,
  )
  const drained = vm.runInContext(buildDrainExpression(), ctx)
  assert.equal(drained.length, 1)
  assert.equal(drained[0].message.type, 'anno.query')
  assert.equal(vm.runInContext(buildDrainExpression(), ctx).length, 0)

  const resolved = vm.runInContext(buildResolveExpression(drained[0].id, { ok: true, records: [] }), ctx)
  assert.equal(resolved, true)
  const reply = await pendingReply
  assert.deepEqual(JSON.parse(JSON.stringify(reply)), { ok: true, records: [] })
})

test('buildContentBundle boots in a extension-less webview VM and talks through __DSH_ANNO_BRIDGE__', async () => {
  const ctx = createFakeDomContext()
  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx, { filename: 'bundle.js' })

  assert.equal(ctx.__DSH_ANNO__.booted, true)
  assert.equal(typeof ctx.__DSH_ANNO__.receive, 'function')

  const drained = vm.runInContext(buildDrainExpression(), ctx)
  assert.equal(drained.length, 1)
  assert.equal(drained[0].message.type, 'anno.content.ready')
  assert.equal(drained[0].message.url, 'https://example.com/app')

  vm.runInContext(buildResolveExpression(drained[0].id, { ok: true, records: [], status: { connected: 'ok' } }), ctx)
  const activateReply = vm.runInContext(buildReceiveExpression({ type: 'anno.activate', source: 'injector' }), ctx)
  assert.deepEqual(JSON.parse(JSON.stringify(await activateReply)), { ok: true })
})

test('readBridgeToken and readEndpointRecord read $DSH_HOME files safely', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-inj-'))
  try {
    await writeFile(join(dir, 'ext-bridge-token'), `${VALID_TOKEN}\n`, 'utf8')
    await writeFile(
      join(dir, 'ext-bridge-endpoint.json'),
      JSON.stringify({
        app: 'dsh-marker',
        url: 'http://127.0.0.1:41234/',
        wsUrl: 'ws://127.0.0.1:41234/ext/anno',
        instanceId: 'inst-1',
      }),
      'utf8',
    )

    assert.equal(await readBridgeToken({ dshHome: dir }), VALID_TOKEN)
    const record = await readEndpointRecord({ dshHome: dir })
    assert.deepEqual(record, {
      url: 'http://127.0.0.1:41234',
      wsUrl: 'ws://127.0.0.1:41234/ext/anno',
      instanceId: 'inst-1',
    })

    const discovered = await discoverHost({
      dshHome: dir,
      fetchImpl: async (url) => ({
        ok: url === 'http://127.0.0.1:41234/ext/anno/health',
        json: async () => ({ ok: true, wsUrl: 'ws://127.0.0.1:41234/ext/anno', instanceId: 'inst-1' }),
      }),
    })
    assert.equal(discovered.wsUrl, 'ws://127.0.0.1:41234/ext/anno')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createHostBridge + createWebviewController complete ready, submit, mutate, and event push', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-inj-ws-'))
  try {
    await writeFile(join(dir, 'ext-bridge-token'), `${VALID_TOKEN}\n`, 'utf8')
    const sentFrames = []
    let socketInstance = null

    class FakeWebSocket {
      constructor(url) {
        this.url = url
        this.listeners = new Map()
        socketInstance = this
        queueMicrotask(() => {
          this.emit('open', {})
        })
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, [])
        this.listeners.get(type).push(fn)
      }
      removeEventListener() {}
      emit(type, payload) {
        for (const fn of this.listeners.get(type) || []) fn(payload)
      }
      send(raw) {
        const frame = JSON.parse(raw)
        sentFrames.push(frame)
        if (frame.t === 'hello') {
          this.emit('message', { data: JSON.stringify({ t: 'hello.ok', version: 1, minProtocol: 1 }) })
        } else if (frame.t === 'anno.query') {
          this.emit('message', {
            data: JSON.stringify({ t: 'anno.query.ok', reqId: frame.reqId, records: [], openCount: 0 }),
          })
        } else if (frame.t === 'anno.create') {
          this.emit('message', {
            data: JSON.stringify({ t: 'anno.ack', reqId: frame.reqId, id: frame.record.id, seq: 1, state: 'open' }),
          })
        } else if (frame.t === 'anno.mutate') {
          this.emit('message', {
            data: JSON.stringify({ t: 'anno.ack', reqId: frame.reqId, id: frame.id, seq: 2, state: 'resolved' }),
          })
        }
      }
      close() {}
    }

    const bridge = createHostBridge({
      dshHome: dir,
      url: 'http://127.0.0.1:3080',
      WebSocketImpl: FakeWebSocket,
      fetchImpl: async () => ({ ok: false }),
    })

    const ctx = createFakeDomContext()
    const webviewListeners = new Map()
    const fakeWebview = {
      executeJavaScript: async (code) => vm.runInContext(code, ctx),
      addEventListener: (type, fn) => {
        if (!webviewListeners.has(type)) webviewListeners.set(type, [])
        webviewListeners.get(type).push(fn)
      },
      removeEventListener: () => {},
    }

    const controller = createWebviewController({
      webview: fakeWebview,
      bridge,
      pollMs: 0,
    })

    await controller.activate()
    assert.ok(sentFrames.some((f) => f.t === 'hello' && f.token === VALID_TOKEN))
    assert.ok(sentFrames.some((f) => f.t === 'anno.query' && f.url === 'https://example.com/app'))

    const submitPromise = vm.runInContext(
      `globalThis.__DSH_ANNO_BRIDGE__.send({
        type: 'anno.submit',
        record: {
          id: 'an-20261209-test01',
          kind: 'element',
          url: 'https://example.com/app',
          title: 'Test Page',
          comment: 'check button',
          anchor: {
            kind: 'element',
            selectors: { cssPath: 'button.primary' },
            fingerprint: { tag: 'button', text: 'Save' },
            rect: { x: 10, y: 20, w: 80, h: 32 },
          },
        },
      })`,
      ctx,
    )
    await controller.drainOnce()
    const submitReply = await submitPromise
    assert.equal(submitReply.ok, true)
    assert.equal(submitReply.record.id, 'an-20261209-test01')
    assert.ok(sentFrames.some((f) => f.t === 'anno.create'))

    socketInstance.emit('message', {
      data: JSON.stringify({ t: 'pick.request', pickId: 'pk-1', prompt: 'Pick a card', mode: 'element' }),
    })
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(ctx.__DSH_ANNO__.booted, true)

    controller.dispose()
    bridge.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('readEndpointRecord prefers origin field written by dsh-marker and falls back to url', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-injector-ep-'))
  try {
    await writeFile(
      join(dir, 'ext-bridge-endpoint.json'),
      JSON.stringify({
        app: 'dsh-marker',
        origin: 'http://127.0.0.1:10249/',
        wsUrl: 'ws://127.0.0.1:10249/ext/anno',
        instanceId: 'inst-origin',
      }),
      'utf8',
    )
    const fromOrigin = await readEndpointRecord({ dshHome: dir })
    assert.deepEqual(fromOrigin, {
      url: 'http://127.0.0.1:10249',
      wsUrl: 'ws://127.0.0.1:10249/ext/anno',
      instanceId: 'inst-origin',
    })

    await writeFile(
      join(dir, 'ext-bridge-endpoint.json'),
      JSON.stringify({
        app: 'dsh-marker',
        url: 'http://127.0.0.1:3080/',
        instanceId: 'inst-url',
      }),
      'utf8',
    )
    const fromUrl = await readEndpointRecord({ dshHome: dir })
    assert.deepEqual(fromUrl, {
      url: 'http://127.0.0.1:3080',
      wsUrl: 'ws://127.0.0.1:3080/ext/anno',
      instanceId: 'inst-url',
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createHostBridge rejects pending requests immediately on uncorrelated error frames', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-injector-err-'))
  try {
    await writeFile(join(dir, 'ext-bridge-token'), VALID_TOKEN, 'utf8')

    class RejectingWebSocket {
      constructor() {
        this.listeners = new Map()
        queueMicrotask(() => this.emit('open', {}))
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set())
        this.listeners.get(type).add(fn)
      }
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn)
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev)
      }
      send(raw) {
        const frame = JSON.parse(raw)
        if (frame.t === 'hello') {
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ t: 'hello.ok' }) }))
        } else if (frame.t === 'anno.create') {
          queueMicrotask(() =>
            this.emit('message', {
              data: JSON.stringify({ t: 'error', code: 'protocol', message: 'bad anchor' }),
            }),
          )
        }
      }
      close() {}
    }

    const bridge = createHostBridge({
      dshHome: dir,
      url: 'http://127.0.0.1:3080',
      requestTimeoutMs: 5_000,
      WebSocketImpl: RejectingWebSocket,
      fetchImpl: async () => ({ ok: false }),
    })

    const reply = await bridge.request({
      type: 'anno.submit',
      record: { id: 'an-20261211-bad1' },
    })
    assert.equal(reply.ok, false)
    assert.equal(reply.error, 'bad anchor')
    bridge.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('embedded webview right-click shows dual entries and quick-sends element', async () => {
  const ctx = createFakeDomContext()
  const windowListeners = new Map()
  ctx.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, [])
    windowListeners.get(type).push(fn)
  }
  ctx.removeEventListener = () => {}

  // Build a clickable target button inside the fake DOM
  const button = ctx.document.createElement('button')
  button.id = 'save-btn'
  button.textContent = '保存设置'
  button.ownerDocument = ctx.document
  ctx.document.body.ownerDocument = ctx.document
  button.parentElement = ctx.document.body
  button.parentNode = ctx.document.body
  button.attributes.set('id', 'save-btn')
  button.getAttribute = (k) => (k === 'id' ? 'save-btn' : null)
  button.closest = () => null
  button.matches = () => false
  ctx.document.body.appendChild(button)
  ctx.document.elementsFromPoint = () => [button, ctx.document.body]
  ctx.document.querySelectorAll = (sel) => (sel === '#save-btn' ? [button] : [])
  ctx.getComputedStyle = () => ({ display: 'inline-block', visibility: 'visible', opacity: '1' })

  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx, { filename: 'bundle.js' })

  // Drain initial ready message
  const readyItems = vm.runInContext(buildDrainExpression(), ctx)
  assert.equal(readyItems.length, 1)
  vm.runInContext(
    buildResolveExpression(readyItems[0].id, { ok: true, records: [], status: { connection: 'connected' } }),
    ctx,
  )

  // Trigger right-click on the button
  let prevented = false
  for (const fn of windowListeners.get('contextmenu') || []) {
    fn({
      target: button,
      clientX: 40,
      clientY: 20,
      preventDefault() {
        prevented = true
      },
      stopPropagation() {},
    })
  }
  assert.equal(prevented, true)

  // Inspect the mounted Shadow DOM context menu
  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  assert.ok(host?.shadowRoot)
  const menu = host.shadowRoot.children.find((el) => el.className === 'ctx-menu')
  assert.ok(menu)
  assert.equal(menu.hasAttribute('f-hidden'), false)
  const labels = menu.children.filter((el) => el.className === 'ctx-menu-item').map((el) => el.textContent)
  assert.equal(labels.length, 2)
  assert.equal(labels[0], '进入标注模式')
  assert.match(labels[1], /^发送元素 <button> 保存设置$/)

  // Clicking "发送元素 ..." submits a standard element record directly
  const sendBtn = menu.children.find((el) => el.dataset?.action === 'send-element')
  assert.ok(sendBtn)
  for (const fn of sendBtn.listeners.get('click') || []) {
    fn({ preventDefault() {}, stopPropagation() {} })
  }
  const afterSend = vm.runInContext(buildDrainExpression(), ctx)
  assert.equal(afterSend.length, 1)
  assert.equal(afterSend[0].message.type, 'anno.submit')
  assert.equal(afterSend[0].message.record.anchor.kind, 'element')
  assert.equal(afterSend[0].message.record.comment, '')
  vm.runInContext(
    buildResolveExpression(afterSend[0].id, {
      ok: true,
      record: { ...afterSend[0].message.record, id: 'an-20261211-quick1' },
    }),
    ctx,
  )
})

test('HUD stylesheet aligns with DSH neutral charcoal theme instead of cold slate', async () => {
  const bundle = await buildContentBundle()
  assert.ok(bundle.includes('--chrome-solid: #18181b;'))
  assert.ok(bundle.includes('--panel: #121214;'))
  assert.equal(bundle.includes('--chrome-solid: #111827;'), false)
  assert.equal(bundle.includes('--panel: #0b1220;'), false)
})

test('anno.theme overrides Shadow DOM host CSS variables dynamically for DSH default/skin themes', async () => {
  const ctx = createFakeDomContext()
  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)

  const reply = await vm.runInContext(
    `globalThis.__DSH_ANNO__.receive({
      type: 'anno.theme',
      tokens: {
        '--chrome-solid': 'rgb(255, 255, 255)',
        '--panel': 'rgb(245, 245, 245)',
        '--ink': 'rgb(34, 34, 34)',
        '--accent': 'rgb(77, 107, 254)',
      },
    })`,
    ctx,
  )
  assert.equal(reply.ok, true)
  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  assert.ok(host)
  assert.equal(host.style.getPropertyValue('--chrome-solid'), 'rgb(255, 255, 255)')
  assert.equal(host.style.getPropertyValue('--panel'), 'rgb(245, 245, 245)')
  assert.equal(host.style.getPropertyValue('--ink'), 'rgb(34, 34, 34)')
  assert.equal(host.style.getPropertyValue('--accent'), 'rgb(77, 107, 254)')
})

test('Alt+Shift+A toggles mode and emits anno.mode.changed while sync activate/deactivate never loops', async () => {
  const ctx = createFakeDomContext()
  const windowListeners = new Map()
  ctx.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, [])
    windowListeners.get(type).push(fn)
  }
  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)
  // Drain initial anno.content.ready
  vm.runInContext(buildDrainExpression(), ctx)

  // Press Alt+Shift+A -> enters mode and emits anno.mode.changed { active: true }
  let prevented = false
  for (const fn of windowListeners.get('keydown') || []) {
    fn({
      code: 'KeyA',
      key: 'A',
      altKey: true,
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      target: ctx.document.body,
      preventDefault() {
        prevented = true
      },
      stopPropagation() {},
    })
  }
  assert.equal(prevented, true)
  const enterOut = vm.runInContext(buildDrainExpression(), ctx)
  assert.equal(enterOut.length, 1)
  assert.equal(enterOut[0].message.type, 'anno.mode.changed')
  assert.equal(enterOut[0].message.active, true)

  // Receiving synced anno.deactivate exits without re-emitting anno.mode.changed
  await vm.runInContext(buildReceiveExpression({ type: 'anno.deactivate', source: 'sync' }), ctx)
  assert.equal(vm.runInContext(buildDrainExpression(), ctx).length, 0)

  // Receiving synced anno.activate enters without re-emitting anno.mode.changed
  await vm.runInContext(buildReceiveExpression({ type: 'anno.activate', mode: 'enter', source: 'sync' }), ctx)
  assert.equal(vm.runInContext(buildDrainExpression(), ctx).length, 0)

  // Pressing Escape leaves mode and emits anno.mode.changed { active: false }
  for (const fn of windowListeners.get('keydown') || []) {
    fn({
      code: 'Escape',
      key: 'Escape',
      altKey: false,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      target: ctx.document.body,
      preventDefault() {},
      stopPropagation() {},
    })
  }
  const exitOut = vm.runInContext(buildDrainExpression(), ctx)
  assert.equal(exitOut.length, 1)
  assert.equal(exitOut[0].message.type, 'anno.mode.changed')
  assert.equal(exitOut[0].message.active, false)
})

test('non-hijacking right-click yields to defaultPrevented, editable controls, selection, and <webview>, but opens on Alt+Right-Click', async () => {
  const ctx = createFakeDomContext()
  const windowListeners = new Map()
  ctx.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, [])
    windowListeners.get(type).push(fn)
  }
  const input = ctx.document.createElement('input')
  input.id = 'msg-input'
  input.type = 'text'
  input.ownerDocument = ctx.document
  ctx.document.body.ownerDocument = ctx.document
  input.parentElement = ctx.document.body
  input.parentNode = ctx.document.body
  input.closest = () => null
  input.getBoundingClientRect = () => ({ left: 0, top: 0, width: 120, height: 32, right: 120, bottom: 32 })
  input.matches = () => false
  ctx.document.querySelectorAll = (sel) => (sel === '#msg-input' ? [input] : [])
  const webview = ctx.document.createElement('webview')
  ctx.document.body.appendChild(input)
  ctx.document.body.appendChild(webview)
  ctx.document.elementsFromPoint = (x) => (x === 99 ? [webview, ctx.document.body] : [input, ctx.document.body])
  ctx.getComputedStyle = () => ({ display: 'inline-block', visibility: 'visible', opacity: '1' })

  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)

  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  const menu = host.shadowRoot.children.find((el) => el.className === 'ctx-menu')

  const fireContextMenu = (ev) => {
    for (const fn of windowListeners.get('contextmenu') || []) fn(ev)
  }

  // 1. defaultPrevented (app/page custom context menu) -> yields
  let prevented = false
  fireContextMenu({
    clientX: 10,
    clientY: 10,
    defaultPrevented: true,
    target: ctx.document.body,
    preventDefault() {
      prevented = true
    },
    stopPropagation() {},
  })
  assert.equal(prevented, false)
  assert.equal(menu.hasAttribute('f-hidden'), true)

  // 2. Editable <input type="text"> -> yields to native Copy/Paste
  fireContextMenu({
    clientX: 10,
    clientY: 10,
    defaultPrevented: false,
    target: input,
    preventDefault() {
      prevented = true
    },
    stopPropagation() {},
  })
  assert.equal(prevented, false)
  assert.equal(menu.hasAttribute('f-hidden'), true)

  // 3. <webview> element on host -> yields to guest + meaningfulAt returns null
  assert.equal(ctx.__DSH_ANNO__.anchor.meaningfulAt(99, 10), null)
  fireContextMenu({
    clientX: 99,
    clientY: 10,
    defaultPrevented: false,
    target: webview,
    preventDefault() {
      prevented = true
    },
    stopPropagation() {},
  })
  assert.equal(prevented, false)
  assert.equal(menu.hasAttribute('f-hidden'), true)

  // 4. Alt+Right-Click forces our menu open even on editable controls
  fireContextMenu({
    clientX: 10,
    clientY: 10,
    altKey: true,
    defaultPrevented: false,
    target: input,
    preventDefault() {
      prevented = true
    },
    stopPropagation() {},
  })
  assert.equal(prevented, true)
  assert.equal(menu.hasAttribute('f-hidden'), false)
})

test('anno.event ignores records belonging to a different document URL', async () => {
  const ctx = createFakeDomContext()
  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)
  // Drain initial anno.content.ready
  const ready = vm.runInContext(buildDrainExpression(), ctx)
  vm.runInContext(
    buildResolveExpression(ready[0].id, { ok: true, records: [], status: { connection: 'connected' } }),
    ctx,
  )

  // Broadcast from DSH host (`dsh-app://app/`) arriving in `https://example.com/app` must be ignored
  await vm.runInContext(
    buildReceiveExpression({
      type: 'anno.event',
      event: 'created',
      record: {
        id: 'an-host-only-1',
        url: 'dsh-app://app/',
        title: 'DSH',
        state: 'open',
        createdAt: '2026-12-11T00:00:00Z',
        anchor: { kind: 'region', pageRect: { x: 10, y: 10, w: 40, h: 20 } },
        comment: 'from host',
      },
    }),
    ctx,
  )

  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  const countBadges = () => {
    let n = 0
    const walk = (node) => {
      if (node.className === 'badge') n += 1
      for (const child of node.children || []) walk(child)
    }
    walk(host.shadowRoot)
    return n
  }
  assert.equal(countBadges(), 0)

  // Broadcast matching this document (`https://example.com/app`) IS accepted and painted
  await vm.runInContext(
    buildReceiveExpression({
      type: 'anno.event',
      event: 'created',
      record: {
        id: 'an-guest-match-1',
        url: 'https://example.com/app',
        title: 'Test Page',
        state: 'open',
        createdAt: '2026-12-11T00:00:01Z',
        anchor: { kind: 'region', pageRect: { x: 20, y: 30, w: 80, h: 40 } },
        comment: 'from guest',
      },
    }),
    ctx,
  )
  assert.equal(countBadges(), 1)
})

test('anno.surface suppressHud hides duplicate guest HUD while still reporting counts to host', async () => {
  const ctx = createFakeDomContext()
  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)
  // Drain initial ready
  const ready = vm.runInContext(buildDrainExpression(), ctx)
  vm.runInContext(
    buildResolveExpression(ready[0].id, { ok: true, records: [], status: { connection: 'connected' } }),
    ctx,
  )

  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  const hud = host.shadowRoot.children.find((el) => el.className === 'hud')
  assert.ok(hud)

  // Suppress HUD on guest surface and activate annotation mode
  await vm.runInContext(buildReceiveExpression({ type: 'anno.surface', suppressHud: true }), ctx)
  vm.runInContext(buildDrainExpression(), ctx)
  await vm.runInContext(buildReceiveExpression({ type: 'anno.activate', mode: 'enter', source: 'sync' }), ctx)
  assert.equal(hud.hasAttribute('f-hidden'), true)

  // Creating a matching record emits anno.counts.changed so the host HUD can aggregate it
  await vm.runInContext(
    buildReceiveExpression({
      type: 'anno.event',
      event: 'created',
      record: {
        id: 'an-guest-count-1',
        url: 'https://example.com/app',
        title: 'Test Page',
        state: 'open',
        createdAt: '2026-12-11T00:00:02Z',
        anchor: { kind: 'region', pageRect: { x: 20, y: 30, w: 80, h: 40 } },
        comment: 'guest mark',
      },
    }),
    ctx,
  )
  const out = vm.runInContext(buildDrainExpression(), ctx)
  const countMsg = out.find((item) => item.message.type === 'anno.counts.changed')
  assert.ok(countMsg)
  assert.equal(countMsg.message.total, 1)
  assert.equal(countMsg.message.resolved, 0)
})

test('anno.surface indexMap unifies global badge numbers and counts.changed reports record summaries', async () => {
  const ctx = createFakeDomContext()
  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)
  const ready = vm.runInContext(buildDrainExpression(), ctx)
  vm.runInContext(
    buildResolveExpression(ready[0].id, { ok: true, records: [], status: { connection: 'connected' } }),
    ctx,
  )
  await new Promise((r) => setTimeout(r, 0))

  await vm.runInContext(
    buildReceiveExpression({
      type: 'anno.event',
      event: 'created',
      record: {
        id: 'an-guest-global-2',
        url: 'https://example.com/app',
        title: 'Test Page',
        state: 'open',
        createdAt: '2026-12-11T00:00:05Z',
        anchor: { kind: 'region', pageRect: { x: 20, y: 30, w: 80, h: 40 } },
        comment: 'second globally',
      },
    }),
    ctx,
  )

  const out = vm.runInContext(buildDrainExpression(), ctx)
  const countMsg = out.find((item) => item.message.type === 'anno.counts.changed')
  assert.ok(countMsg)
  assert.deepEqual(JSON.parse(JSON.stringify(countMsg.message.records)), [
    { id: 'an-guest-global-2', createdAt: '2026-12-11T00:00:05Z' },
  ])

  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  const firstBadge = () => {
    let found = null
    const walk = (node) => {
      if (found) return
      if (node.className === 'badge') {
        found = node
        return
      }
      for (const child of node.children || []) walk(child)
    }
    walk(host.shadowRoot)
    return found
  }
  assert.equal(firstBadge().textContent, '1')

  // Coordinator assigns global number 3 to this record
  await vm.runInContext(
    buildReceiveExpression({
      type: 'anno.surface',
      indexMap: { 'an-host-1': 1, 'an-host-2': 2, 'an-guest-global-2': 3 },
    }),
    ctx,
  )
  assert.equal(firstBadge().textContent, '3')
})

test('anno.composer.close closes an open composer and locked outline without leaving annotation mode', async () => {
  const ctx = createFakeDomContext()
  const windowListeners = new Map()
  ctx.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, [])
    windowListeners.get(type).push(fn)
  }
  const button = ctx.document.createElement('button')
  button.id = 'cta-btn'
  button.textContent = '提交'
  button.ownerDocument = ctx.document
  ctx.document.body.ownerDocument = ctx.document
  button.parentElement = ctx.document.body
  button.parentNode = ctx.document.body
  button.attributes.set('id', 'cta-btn')
  button.getAttribute = (k) => (k === 'id' ? 'cta-btn' : null)
  button.closest = () => null
  button.matches = () => false
  ctx.document.body.appendChild(button)
  ctx.document.elementsFromPoint = () => [button, ctx.document.body]
  ctx.document.querySelectorAll = (sel) => (sel === '#cta-btn' ? [button] : [])
  ctx.getComputedStyle = () => ({ display: 'inline-block', visibility: 'visible', opacity: '1' })

  const bundle = await buildContentBundle()
  vm.runInContext(bundle, ctx)
  const ready = vm.runInContext(buildDrainExpression(), ctx)
  vm.runInContext(
    buildResolveExpression(ready[0].id, { ok: true, records: [], status: { connection: 'connected' } }),
    ctx,
  )

  await vm.runInContext(buildReceiveExpression({ type: 'anno.activate', mode: 'enter', source: 'sync' }), ctx)

  // Click button to open composer
  for (const fn of windowListeners.get('pointerdown') || []) {
    fn({ button: 0, clientX: 20, clientY: 10, target: button, preventDefault() {}, stopPropagation() {} })
  }
  for (const fn of windowListeners.get('pointerup') || []) {
    fn({ button: 0, clientX: 20, clientY: 10, target: button, preventDefault() {}, stopPropagation() {} })
  }

  const afterOpen = vm.runInContext(buildDrainExpression(), ctx)
  assert.ok(afterOpen.some((item) => item.message.type === 'anno.composer.opened'))

  const host = ctx.document.documentElement.children.find((el) => el.id === 'dsh-anno-root')
  const composer = host.shadowRoot.children.find((el) => el.className === 'composer')
  const hud = host.shadowRoot.children.find((el) => el.className === 'hud')
  assert.equal(composer.hasAttribute('f-hidden'), false)

  // Remote surface opened its own composer -> this surface closes its composer while staying active
  await vm.runInContext(buildReceiveExpression({ type: 'anno.composer.close' }), ctx)
  assert.equal(composer.hasAttribute('f-hidden'), true)
  assert.equal(hud.hasAttribute('f-hidden'), false)
})

test('HUD stylesheet disables Electron window-drag hijacking and supports --hud-top offset', async () => {
  const bundle = await buildContentBundle()
  assert.ok(bundle.includes('--hud-top: 12px;'))
  assert.ok(bundle.includes('top: var(--hud-top);'))
  assert.ok(bundle.includes('-webkit-app-region: no-drag;'))
  assert.ok(bundle.includes('app-region: no-drag;'))
})
