/**
 * dsh-marker — Web Client half.
 *
 * Turns the canonical `@[批注 · 那段话](dsh-anno:an-20261118-ab12cd)` mention into
 * one atomic chip inside a user message, the same way `@session` renders. The
 * chip is display only: it never invents navigation, and the annotation body
 * stays out of the transcript — the Host attaches that at `agent/pre-step`.
 * Hovering the chip opens the product's own `HoverCard` with what the user
 * marked and the crop the browser took, read back from the Host on demand.
 *
 * It also answers the reverse question: which Session is this page showing. The
 * Host needs that to default an annotation's target to the conversation the user
 * is actually looking at.
 *
 * This file is a classic script, not a module: it registers a lazy factory with
 * the page's module table, which is the only supported shape for a Client half.
 */

window.__ModuleLoader__.load({
  id: 'dsh-marker',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Sticky matcher for one canonical mention; shared shape with the Host parser. */
    const WIRE = /@\[((?:\\.|[^\\\]\n])*)\]\(dsh-anno:([A-Za-z0-9_-]+)\)/uy

    /** The Host's push channel: one stream per page, however many Sessions it shows. */
    const EVENTS_PATH = '/ext/anno/events'

    /**
     * The repair interval, not the delivery path.
     *
     * A nudge from {@link EVENTS_PATH} is what makes a queued mention arrive
     * immediately; this poll only exists for the case a nudge cannot cover — a
     * stream that was down (or absent) while something was queued. It is slow on
     * purpose: it is a safety net, so a missed event costs a wait instead of a
     * lost delivery.
     */
    const REPAIR_POLL_MS = 30_000

    /** Queue, focus, and annotation reads the Host serves to the page it serves. */
    const QUEUE_PATH = '/ext/anno/queue'
    const QUEUE_ACK_PATH = '/ext/anno/queue/ack'
    const FOCUS_PATH = '/ext/anno/focus'
    const ITEM_PATH = '/ext/anno/item'
    const WEBVIEW_BUNDLE_PATH = '/ext/anno/webview/bundle.js'
    const WEBVIEW_RPC_PATH = '/ext/anno/webview/rpc'
    const WEBVIEW_POLL_MS = 120

    /**
     * The reference chip's own declarations, copied from the product's
     * `ReferenceChip` stylesheet (`refChip` / `refIcon`): an inline run in the
     * business colour with a one-em glyph. Kept as literal declarations rather
     * than `var()` aliases because those class names are hashed per build.
     *
     * The card's frame belongs to the product's `HoverCard`; only what goes
     * inside it is styled here.
     */
    const CSS = `
.dsh-anno-chip {
  display: inline;
  max-width: 100%;
  margin: 0 2px;
  color: var(--dsw-alias-state-business-primary);
  font-weight: 500;
  white-space: inherit;
  overflow-wrap: anywhere;
  text-align: inherit;
}
.dsh-anno-chip-glyph {
  width: 1em;
  height: 1em;
  margin-right: 4px;
  vertical-align: -0.125em;
}
.dsh-anno-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  white-space: normal;
}
.dsh-anno-card-shot {
  display: block;
  width: 100%;
  max-height: 132px;
  object-fit: cover;
  object-position: top left;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
}
.dsh-anno-card-page {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
.dsh-anno-card-title {
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-anno-card-url {
  color: var(--dsw-alias-label-secondary);
  /* The whole URL, wrapped rather than ellipsised: a truncated address is what
     makes two different pages read as the same one. */
  white-space: normal;
  overflow-wrap: anywhere;
  user-select: text;
}
.dsh-anno-card-mark {
  margin: 0;
  padding-left: 8px;
  border-left: 2px solid color-mix(in srgb, currentColor 22%, transparent);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.dsh-anno-card-mark[data-kind="element"] {
  font-family: var(--dsw-font-markdown-code-block, ui-monospace, monospace);
  font-size: 11px;
}
.dsh-anno-card-comment {
  color: var(--dsw-alias-label-primary);
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 4;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.dsh-anno-card-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  color: var(--dsw-alias-label-secondary);
  font-size: 11px;
}
.dsh-anno-card-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 12%, transparent);
}
`

    /**
     * The product's primitives, when this build exposes them.
     *
     * `HoverCard` is the exact interaction an official reference gets — open
     * delay, hover bridge, Escape, body portal, viewport-aware placement — so the
     * chip uses it rather than a lookalike. A build that renamed the module
     * leaves the chip working, with its mention as the fallback tooltip.
     */
    const primitives = (() => {
      try {
        return require('@deepseek-ai/dsh-client-ui-primitives')
      } catch {
        return undefined
      }
    })()
    const HoverCard = typeof primitives?.HoverCard === 'function' ? primitives.HoverCard : undefined

    /** @param {string} label */
    function unescapeLabel(label) {
      return label.replace(/\\(.)/gu, '$1')
    }

    /** Record one line of state on the document element, for support and tests. */
    function mark(attribute, value) {
      try {
        document.documentElement.setAttribute(attribute, value)
      } catch {
        // A document without a root element is not a page we can serve.
      }
    }

    /**
     * Record the last delivery decision on the document element.
     *
     * This module's realm has no console of its own (its output never reaches
     * the page), so the only place a diagnostic can land where a human — or an
     * automation — can read it is the page's own DOM.
     * @param {string} reason
     */
    function trace(reason) {
      mark('data-dsh-anno-trace', reason)
    }

    /**
     * One event stream per page, shared by every mounted Session dock.
     *
     * The stream carries an event *name*, never the queue's contents: a `mention`
     * frame says "this Session has something waiting", and the reader still
     * fetches `GET /ext/anno/queue?session=…` and acknowledges it. That keeps one
     * delivery path — the pushed frame only decides *when* it runs — so a lost
     * frame degrades to the repair poll instead of a lost mention.
     *
     * @type {Set<(event: any) => void>}
     */
    const STREAM_LISTENERS = new Set()
    /** @type {any} */
    let stream = null

    /** @param {any} payload */
    function emitStreamEvent(payload) {
      for (const listener of [...STREAM_LISTENERS]) {
        try {
          listener(payload)
        } catch {
          // One listener's failure must not silence the others.
        }
      }
    }

    /** Open the stream if it is not open yet. */
    function openStream() {
      if (stream !== null) return
      const Source = window.EventSource
      if (typeof Source !== 'function') {
        trace('no-eventsource')
        return
      }
      const opened = new Source(EVENTS_PATH)
      stream = opened
      opened.onmessage = (message) => {
        let payload
        try {
          payload = JSON.parse(message.data)
        } catch {
          return
        }
        if (payload === null || typeof payload !== 'object') return
        emitStreamEvent(payload)
      }
      // A reconnection is a first-class moment, not a retry: it is exactly when
      // events may have been missed, so listeners catch up on `open`.
      opened.onopen = () => {
        trace('events-open')
        emitStreamEvent({ t: 'open' })
      }
      // `EventSource` retries on its own; recording it is all this needs to do.
      opened.onerror = () => {
        trace('events-error')
      }
    }

    /**
     * Listen for the Host's nudges, opening the stream on first use.
     * @param {(event: any) => void} listener
     * @returns {() => void} unsubscribe
     */
    function listenForEvents(listener) {
      STREAM_LISTENERS.add(listener)
      openStream()
      return () => {
        STREAM_LISTENERS.delete(listener)
      }
    }

    /** Close the page's stream (plugin disposal). */
    function closeStream() {
      STREAM_LISTENERS.clear()
      const opened = stream
      stream = null
      try {
        opened?.close()
      } catch {
        // A stream that already failed has nothing left to close.
      }
    }

    /**
     * Find the nearest annotation mention at or after `from`. Mentions carry
     * their own label, so no Host read is needed to draw one.
     */
    const annoRule = {
      id: 'anno',
      order: 20,
      match(text, from) {
        for (let start = text.indexOf('@', from); start >= 0; start = text.indexOf('@', start + 1)) {
          WIRE.lastIndex = start
          const found = WIRE.exec(text)
          if (found === null) continue
          return {
            id: 'anno',
            start,
            end: start + found[0].length,
            data: { id: found[2], label: unescapeLabel(found[1]) },
          }
        }
        return undefined
      },
    }

    /**
     * The region glyph: a selection frame with corner handles and a centred
     * bar, drawn at the product's regular one-pixel stroke once scaled to 1em.
     * Decorative, so it inherits the chip's colour and stays out of the tree.
     */
    function RegionGlyph() {
      return h(
        'svg',
        {
          class: 'dsh-anno-chip-glyph',
          width: 16,
          height: 16,
          viewBox: '0 0 24 24',
          fill: 'none',
          xmlns: 'http://www.w3.org/2000/svg',
          'aria-hidden': 'true',
        },
        h(
          'g',
          {
            fill: 'none',
            stroke: 'currentColor',
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            strokeWidth: 1.5,
          },
          h('path', { d: 'M7.5 4.5h9m-9 15h9m-12-12v9m15-9v9' }),
          h('rect', { width: 3.5, height: 3.5, x: 2.75, y: 2.75, rx: 1 }),
          h('rect', { width: 3.5, height: 3.5, x: 17.75, y: 2.75, rx: 1 }),
          h('rect', { width: 3.5, height: 3.5, x: 2.75, y: 17.75, rx: 1 }),
          h('rect', { width: 3.5, height: 3.5, x: 17.75, y: 17.75, rx: 1 }),
          h('rect', { width: 7.5, height: 3.5, x: 8.25, y: 10.25, rx: 1.25 }),
        ),
      )
    }

    /**
     * Annotation reads, cached per page: a card is asked for once and then
     * answered from memory, because the record never changes underneath a
     * transcript.
     *
     * @type {Map<string, { status: 'loading' | 'ready' | 'failed', item?: any, error?: string }>}
     */
    const ITEMS = new Map()
    /** In-flight reads, so a hover and a prefetch share one request. @type {Map<string, Promise<any>>} */
    const READING = new Map()

    /** @param {string} id */
    function readAnnotation(id) {
      const known = ITEMS.get(id)
      if (known !== undefined && known.status !== 'loading') return Promise.resolve(known)
      const pending = READING.get(id)
      if (pending !== undefined) return pending
      const request = fetch(`${window.location.origin}${ITEM_PATH}?id=${encodeURIComponent(id)}`, {
        credentials: 'same-origin',
        cache: 'no-store',
      })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          const body = await response.json()
          if (body?.ok !== true || body.item === undefined) throw new Error('unreadable')
          const entry = { status: 'ready', item: body.item }
          ITEMS.set(id, entry)
          return entry
        })
        .catch((error) => {
          const entry = { status: 'failed', error: String(error).slice(0, 80) }
          ITEMS.set(id, entry)
          return entry
        })
        .finally(() => READING.delete(id))
      ITEMS.set(id, { status: 'loading' })
      READING.set(id, request)
      return request
    }

    /** @param {number} bytes */
    function readableBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return ''
      if (bytes < 1_024) return `${bytes} B`
      if (bytes < 1_024 * 1_024) return `${Math.round(bytes / 1_024)} KB`
      return `${(bytes / (1_024 * 1_024)).toFixed(1)} MB`
    }

    /** @param {string} iso */
    function clockOf(iso) {
      const at = new Date(iso)
      if (Number.isNaN(at.getTime())) return ''
      return at.toLocaleString(undefined, {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    }

    /**
     * The page an annotation came from, as the card names it: host + path for
     * the compact label, and the full URL — scheme, port, query string, hash —
     * for anything that has to be unambiguous or copyable. The query and the
     * hash are what tell two pages of the same SPA (or two paginated views)
     * apart, so dropping them would make two different pages look the same.
     * @param {string} url
     */
    function pageParts(url) {
      const absolute = String(url ?? '')
      try {
        const parsed = new URL(absolute)
        // Opaque schemes (`about:blank`, `mailto:`) have no host; their own
        // string is the most useful thing to show.
        if (parsed.host === '') return { label: absolute, full: absolute }
        return { label: `${parsed.host}${parsed.pathname}`, full: parsed.href }
      } catch {
        return { label: absolute, full: absolute }
      }
    }

    /**
     * The line that says what was marked: the quote, the element, or the box.
     * @param {any} item
     */
    function markOf(item) {
      const anchor = item.anchor ?? {}
      if (anchor.kind === 'selection') return { kind: 'selection', text: `“${anchor.quote ?? ''}”` }
      if (anchor.kind === 'element') {
        const head = `<${anchor.tag ?? 'element'}>`
        const body = anchor.name ?? anchor.text ?? anchor.selector ?? ''
        return { kind: 'element', text: body === '' ? head : `${head} ${body}` }
      }
      const rect = anchor.rect ?? {}
      return { kind: 'region', text: `区域 ${Math.round(rect.w ?? 0)}×${Math.round(rect.h ?? 0)}` }
    }

    /**
     * One annotation, as the chip's hover card: the crop the browser took, the
     * page it came from, what was marked, and what the user said about it.
     * @param {{ id: string }} props
     */
    function AnnotationCard({ id }) {
      const [entry, setEntry] = React.useState(() => ITEMS.get(id) ?? { status: 'loading' })
      React.useEffect(() => {
        if (entry.status !== 'loading') return undefined
        let live = true
        void readAnnotation(id).then((next) => {
          if (live) setEntry(next)
        })
        return () => {
          live = false
        }
      }, [id, entry.status])

      if (entry.status === 'loading') return h('div', { class: 'dsh-anno-card' }, '读取批注…')
      if (entry.status === 'failed') return h('div', { class: 'dsh-anno-card' }, `这条批注读不出来了（${entry.error}）`)

      const item = entry.item
      const mark = markOf(item)
      const page = pageParts(item.url)
      const bytes = readableBytes(item.image?.bytes ?? 0)
      return h(
        'div',
        { class: 'dsh-anno-card' },
        item.image === undefined
          ? null
          : h('img', {
              class: 'dsh-anno-card-shot',
              src: `${window.location.origin}${item.image.href}`,
              alt: `批注 ${id} 的截图`,
              decoding: 'async',
            }),
        h(
          'div',
          { class: 'dsh-anno-card-page' },
          h('div', { class: 'dsh-anno-card-title' }, item.title === '' ? page.label : item.title),
          // The full URL, not a truncated one: the query string and the hash
          // are what tell two pages of the same site apart, and a card that
          // hides them points the reader at the wrong page. It is a `title`
          // and copyable text rather than a link, because a hover card should
          // not be able to navigate the GUI elsewhere on a stray click.
          h('div', { class: 'dsh-anno-card-url', title: page.full }, page.full),
        ),
        h('p', { class: 'dsh-anno-card-mark', 'data-kind': mark.kind }, mark.text),
        item.comment === '' ? null : h('div', { class: 'dsh-anno-card-comment' }, item.comment),
        h(
          'div',
          { class: 'dsh-anno-card-meta' },
          item.intent === undefined ? null : h('span', { class: 'dsh-anno-card-tag' }, item.intent),
          h('span', null, item.state),
          h('span', null, clockOf(item.snapshot?.at ?? item.createdAt)),
          item.image === undefined ? null : h('span', null, `截图 ${bytes}`),
        ),
      )
    }

    /**
     * One annotation citation, marked up exactly like the product's
     * `ReferenceChip` in its non-interactive form: an inline `span` whose
     * `title` is the whole mention, a leading decorative glyph, then the label.
     * With `HoverCard` available it becomes the same hover target an official
     * reference is, showing what the user marked instead of just its name.
     */
    function AnnoReference({ node, raw }) {
      const { id, label } = node.data
      const chip = h(
        'span',
        {
          class: 'dsh-anno-chip',
          'data-ref-chip': 'anno',
          'data-anno-id': id,
          ...(HoverCard === undefined ? { title: raw } : {}),
        },
        h(RegionGlyph, null),
        label === '' ? id : label,
      )
      if (HoverCard === undefined) return chip
      return h(HoverCard, {
        anchor: chip,
        content: h(AnnotationCard, { id }),
        inline: true,
        grouped: true,
        openDelayMs: 200,
      })
    }

    /**
     * The `@` source that owns our chip.
     *
     * A chip is only sendable while some source claims it: submit serializes
     * every occurrence through its owner's codec and refuses the message when
     * that owner is missing. This is the product's own reference source, and its
     * codec is the identity, so the sent text is exactly the mention — which is
     * what the transcript renders and what the Host parses at `agent/pre-step`.
     */
    const REFERENCE_SOURCE = 'reference'

    /**
     * Fold queued mentions into the draft the composer already holds.
     *
     * Everything stays in clipboard coordinates: `draft` is the whole document
     * with chips expanded, and each reference is a span inside it. Mentions go
     * after the last line, so a question the user already drafted survives, and
     * a mention the draft already carries is never added twice.
     *
     * @param {any} state live input snapshot (`draft`, `occurrences`, `phase`, `claim`)
     * @param {readonly any[]} items queue entries for one Session
     * @returns {{ text?: string, references?: readonly any[], ack: readonly string[] } | undefined}
     *   the document to write and the entries it accounts for, or undefined
     *   when the composer cannot take an edit right now
     */
    function composeDraft(state, items) {
      // A busy composer owns the draft: adjudication and submission (and a
      // pending command claim, whose chip is not part of `references`) would be
      // lost by a wholesale write. The next poll retries.
      if (state === undefined || state === null || state.phase !== 'plain' || state.claim !== undefined) {
        return undefined
      }
      const known = new Set(state.occurrences.map((occurrence) => occurrence.ref))
      const ack = []
      const fresh = []
      for (const item of items) {
        if (typeof item?.id !== 'string' || typeof item?.mention !== 'string' || item.mention === '') continue
        // Accounted for either way: an entry whose mention is already in the
        // draft describes a delivery that happened, so acknowledging is the
        // whole repair.
        ack.push(item.id)
        if (known.has(item.mention)) continue
        known.add(item.mention)
        fresh.push(item)
      }
      if (fresh.length === 0) return { ack }
      let text = state.draft
      const references = [...state.occurrences]
      for (const item of fresh) {
        if (text !== '' && !text.endsWith('\n')) text += '\n'
        references.push({
          source: REFERENCE_SOURCE,
          ref: item.mention,
          offset: text.length,
          length: item.mention.length,
          label: typeof item.label === 'string' && item.label !== '' ? item.label : item.mention,
          clipboardText: item.mention,
        })
        text += item.mention
      }
      return { text, references, ack }
    }

    /** Tell the Host that these entries are in a composer now. @param {readonly string[]} ids */
    async function acknowledge(ids) {
      await fetch(`${window.location.origin}${QUEUE_ACK_PATH}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids }),
      })
    }

    /**
     * Tell the Host which Session this page is showing.
     *
     * The overlay's default target is the conversation the user is looking at,
     * and the Host cannot see browser focus — this is the only half that can.
     * @param {string} sessionId
     */
    async function reportFocus(sessionId) {
      const response = await fetch(`${window.location.origin}${FOCUS_PATH}`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
    }

    /**
     * The dock seat that delivers queued mentions into its own Session.
     *
     * It is the only place holding both halves of the problem: the Session id
     * and that Session's live input actions. Being mounted is what "the user is
     * looking at this Session" means, so that is exactly when a delivery
     * happens — a chip appears in the composer, visible and removable before it
     * counts, and nothing is sent. A Session the user is not looking at is never
     * touched, and its entries simply wait in the queue.
     *
     * Delivery is event-driven: the Host's stream says *when* to read, and the
     * queue says *what*. A slow repair poll plus the mount and visibility pulls
     * cover the case where no event arrives at all.
     *
     * Being mounted is also what the Host needs to know, so the same effect
     * reports the focus.
     */
    function QueuedMentions({ sessionId, input, inputActions }) {
      // The pull is asynchronous but must not restart on every keystroke, so it
      // reads the newest state through a ref instead of a dependency.
      const latest = React.useRef({ input, inputActions })
      React.useEffect(() => {
        latest.current = { input, inputActions }
      })

      React.useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined
        let cancelled = false
        const pull = async () => {
          // A background tab must not take a delivery meant for the one the
          // user is looking at: two tabs of the same Session each hold their own
          // draft, and the queue is a single hand-off.
          if (document.visibilityState === 'hidden') return trace('hidden')
          try {
            const url = `${window.location.origin}${QUEUE_PATH}?session=${encodeURIComponent(sessionId)}`
            const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
            if (!response.ok) return trace(`http-${response.status}`)
            const body = await response.json()
            const items = Array.isArray(body?.items) ? body.items : []
            trace(`queue-${items.length}`)
            if (cancelled || items.length === 0) return
            const plan = composeDraft(latest.current.input, items)
            if (plan === undefined) return trace('busy')
            if (plan.text !== undefined) {
              // A structured document, not text: this is what makes the editor
              // build a chip node instead of a run of mention characters.
              latest.current.inputActions.setDraft({ text: plan.text, references: plan.references })
              trace(`appended-${plan.ack.length}`)
            }
            if (plan.ack.length > 0) await acknowledge(plan.ack)
          } catch (error) {
            trace(`throw-${String(error).slice(0, 48)}`)
          }
        }
        const announce = () => {
          if (document.visibilityState === 'hidden') return
          void reportFocus(sessionId).catch((error) => trace(`focus-${String(error).slice(0, 40)}`))
        }
        const onStreamEvent = (event) => {
          if (event?.t === 'open') {
            // A (re)connected stream is the one moment events may have been
            // missed, so it re-announces the focus and catches up.
            announce()
            void pull()
            return
          }
          if (event?.t === 'mention' && event.sessionId === sessionId) void pull()
        }
        const stopListening = listenForEvents(onStreamEvent)
        announce()
        void pull()
        const timer = setInterval(() => void pull(), REPAIR_POLL_MS)
        // A hidden tab has its timers frozen, so the moment the user comes back
        // is also the moment to look.
        const onVisible = () => {
          if (document.visibilityState !== 'visible') return
          announce()
          void pull()
        }
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('focus', onVisible)
        return () => {
          cancelled = true
          stopListening()
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('focus', onVisible)
        }
      }, [sessionId])

      return null
    }

    /**
     * Follow the Host's "a session was created" nudge by switching the page to
     * that session, when the build exposes a way to do it.
     *
     * The overlay's "new session" target creates a conversation the user is not
     * looking at; without this the mention chip waits in the queue until they
     * find it in the sidebar. Navigation is best-effort: the primary path is
     * the `uiWorkspace` service (its `openSession` is what the workspace
     * browser itself calls); `uiConversation` fallbacks are duck-typed because
     * their selection APIs are not part of any stable contract, and a build
     * with none keeps the queued delivery — the chip lands the moment the user
     * opens the session by hand.
     * @param {string} sessionId
     */
    function navigateToSession(sessionId) {
      if (typeof sessionId === 'string' && sessionId !== '') {
        try {
          const navigation = window.__DSH_ANNO_CONTEXT__?.get?.('uiWorkspace')
          if (navigation && typeof navigation.openSession === 'function') {
            navigation.openSession(sessionId)
            trace('session-nav')
            return
          }
        } catch {
          // A closed-over service that threw is the same as none.
        }
      }
      try {
        const conversation = window.__DSH_ANNO_CONTEXT__?.uiConversation
        const opener =
          conversation && (conversation.openSession ?? conversation.selectSession ?? conversation.navigateToSession)
        if (typeof opener === 'function') {
          opener(sessionId)
          trace('session-nav')
          return
        }
      } catch {
        // A closed-over service that threw is the same as none.
      }
      trace('session-nav-unavailable')
    }

    /**
     * The page-level listener for created sessions. It is deliberately outside
     * {@link QueuedMentions}: that component only exists for a session the page
     * is already showing, and this event is about one it is not.
     * @returns {() => void} unsubscribe
     */
    function followCreatedSessions() {
      return listenForEvents((event) => {
        if (event?.t === 'session') navigateToSession(String(event.sessionId ?? ''))
      })
    }

    // ── embedded <webview> bridge (DSH Desktop sidebar browser) ──────────────

    const WEBVIEW_DRAIN_EXPR = 'globalThis.__DSH_ANNO_HOST__ ? globalThis.__DSH_ANNO_HOST__.drain() : []'
    /** @type {Promise<string> | null} */
    let cachedWebviewBundlePromise = null

    function fetchWebviewBundle() {
      if (cachedWebviewBundlePromise === null) {
        cachedWebviewBundlePromise = fetch(`${window.location.origin}${WEBVIEW_BUNDLE_PATH}`, {
          credentials: 'same-origin',
          cache: 'no-store',
        })
          .then(async (response) => {
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            return response.text()
          })
          .catch((error) => {
            cachedWebviewBundlePromise = null
            throw error
          })
      }
      return cachedWebviewBundlePromise
    }

    /** @param {any} message */
    async function sendWebviewRpc(message) {
      try {
        const response = await fetch(`${window.location.origin}${WEBVIEW_RPC_PATH}`, {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(message),
        })
        const data = await response.json().catch(() => null)
        if (!response.ok) {
          return { ok: false, error: (data && (data.error || data.message)) || `HTTP ${response.status}` }
        }
        return data && typeof data === 'object' ? data : { ok: true }
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) }
      }
    }

    /**
     * Read DSH's active theme tokens (`--dsw-*`, respecting both the built-in
     * light/dark palette and any user skin plugin) and map them to the HUD's
     * Shadow DOM CSS custom properties.
     * @returns {Record<string, string>}
     */
    function readHostThemeTokens() {
      if (typeof window.getComputedStyle !== 'function' || !document.documentElement) return {}
      const style = window.getComputedStyle(document.documentElement)
      const pick = (...names) => {
        for (const name of names) {
          const val = style.getPropertyValue(name)?.trim()
          if (val) return val
        }
        return ''
      }

      const bgLayer1 = pick('--dsw-alias-bg-layer-1')
      const bgModule = pick('--dsw-alias-bg-module-platform', '--dsw-specific-input-major', '--dsw-alias-bg-layer-2')
      const inputMajor = pick('--dsw-specific-input-major')
      const labelPrimary = pick('--dsw-alias-label-primary')
      const labelSecondary = pick('--dsw-alias-label-secondary')
      const labelTertiary = pick('--dsw-alias-label-tertiary', '--dsw-alias-label-caption')
      const labelOnPrimary = pick('--dsw-alias-label-primary-foreground')
      const borderL2 = pick('--dsw-alias-border-l2')
      const hoverBg = pick('--dsw-alias-interactive-bg-hover')
      const accent = pick(
        '--dsw-alias-button-primary-fill',
        '--dsw-alias-state-business-primary',
        '--dsw-alias-brand-primary',
      )
      const accentHover = pick('--dsw-alias-button-primary-hover')
      const accentLine = pick('--dsw-alias-state-business-primary', '--dsw-alias-brand-primary')
      const danger = pick('--dsw-alias-state-error-primary')
      const warn = pick('--dsw-alias-state-warn-primary')
      const elevation = pick('--dsw-elevation-panel')
      const fontFamily = pick('--dsw-font-family')

      if (!bgLayer1 && !labelPrimary && !accent) return {}

      const isDark = document.body ? document.body.hasAttribute('data-ds-dark-theme') : true
      /** @type {Record<string, string>} */
      const tokens = {}

      if (bgLayer1) {
        tokens['--chrome-solid'] = bgLayer1
        tokens['--chrome'] = `color-mix(in srgb, ${bgLayer1} 96%, transparent)`
      }
      if (bgModule || bgLayer1) tokens['--panel'] = bgModule || bgLayer1
      tokens['--field'] = inputMajor || (isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.04)')
      tokens['--fill'] = hoverBg || (isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)')
      tokens['--fill-quiet'] = isDark ? 'rgba(255, 255, 255, 0.04)' : 'rgba(0, 0, 0, 0.03)'
      tokens['--wash'] = hoverBg || (isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.08)')
      tokens['--wash-strong'] = isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.12)'

      if (borderL2) {
        tokens['--line-faint'] = borderL2
        tokens['--line-soft'] = borderL2
        tokens['--line'] = borderL2
        tokens['--line-strong'] = borderL2
      } else if (!isDark) {
        tokens['--line-faint'] = 'rgba(0, 0, 0, 0.08)'
        tokens['--line-soft'] = 'rgba(0, 0, 0, 0.12)'
        tokens['--line'] = 'rgba(0, 0, 0, 0.14)'
        tokens['--line-strong'] = 'rgba(0, 0, 0, 0.18)'
      }

      if (labelPrimary) {
        tokens['--ink'] = labelPrimary
        tokens['--ink-hi'] = labelPrimary
      }
      if (labelSecondary) {
        tokens['--ink-soft'] = labelSecondary
        tokens['--text-dim'] = labelSecondary
      }
      if (labelTertiary) {
        tokens['--ink-faint'] = labelTertiary
        tokens['--mute'] = labelTertiary
      }
      if (labelOnPrimary) tokens['--white'] = labelOnPrimary
      if (accent) tokens['--accent'] = accent
      if (accentHover) tokens['--accent-hover'] = accentHover
      if (accentLine) tokens['--accent-line'] = accentLine
      if (danger) tokens['--danger'] = danger
      if (warn) tokens['--warn'] = warn
      if (elevation) {
        tokens['--shadow-panel'] = elevation
        tokens['--shadow-card'] = elevation
      }
      if (fontFamily) tokens['--font-ui'] = fontFamily

      return tokens
    }

    /** True when running inside DSH Desktop's Electron renderer (not a regular web browser). */
    function isDshDesktopHost() {
      try {
        const protocol = String(window.location?.protocol || '')
        if (protocol === 'dsh-app:') return true
        const ua = String(window.navigator?.userAgent || '')
        return /\bElectron\b/i.test(ua)
      } catch {
        return false
      }
    }

    /** @param {any} node */
    function isWebviewElement(node) {
      return (
        node !== null &&
        typeof node === 'object' &&
        node.nodeType === 1 &&
        String(node.tagName || '').toUpperCase() === 'WEBVIEW'
      )
    }

    /**
     * Unified DSH Desktop annotation coordinator:
     * 1. Mounts self-annotation directly onto the DSH Desktop host window
     *    (`dsh-app://app/`) with an in-process RPC bridge, restoring Web-like
     *    self-annotation without conflicting with external browser extensions.
     * 2. Discovers and persistently manages every embedded `<webview>` guest.
     * 3. Synchronizes annotation mode (`Alt+Shift+A`, `Esc`, HUD Exit, right-click
     *    entry/exit), `--dsw-*` theme tokens, and Host SSE events across the host
     *    and all `<webview>` surfaces so they behave as one global marker.
     * @returns {() => void} disposer
     */
    function mountWebviewBridge() {
      /** @type {Map<any, { inject: () => Promise<void>, receive: (msg: any) => Promise<void>, dispose: () => void }>} */
      const controllers = new Map()
      /** @type {Map<'host' | any, { total: number, resolved: number, records: Array<{ id: string, createdAt: string }> }>} */
      const surfaceState = new Map()
      let disposed = false
      let globalModeActive = false
      let globalHidden = false
      let hostSurfaceActive = false
      let lastGlobalIndexJson = ''
      /** @type {Record<string, number>} */
      let currentGlobalIndexMap = {}
      /** @type {HTMLScriptElement | null} */
      let selfBundleScript = null

      /** Compute HUD vertical offset below Electron's draggable titlebar on DSH Desktop host. */
      function hostHudOffsetTokens() {
        let hudTop = 44
        try {
          if (typeof document.elementsFromPoint === 'function' && typeof window.getComputedStyle === 'function') {
            const midX = Math.max(120, Math.floor((Number(window.innerWidth) || 800) / 2))
            for (const el of document.elementsFromPoint(midX, 8) || []) {
              if (!el || el.nodeType !== 1) continue
              const cs = window.getComputedStyle(el)
              const region = cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region') || ''
              if (String(region).trim() === 'drag') {
                const rect = el.getBoundingClientRect?.()
                if (rect && rect.bottom >= 24 && rect.bottom <= 72) {
                  hudTop = Math.round(rect.bottom) + 8
                }
                break
              }
            }
          }
        } catch {
          // Fall back to default Electron titlebar clearance.
        }
        return { '--hud-top': `${hudTop}px`, '--pick-top': `${hudTop + 46}px` }
      }

      function normalizeRecordsSummary(list) {
        if (!Array.isArray(list)) return []
        const out = []
        for (const item of list) {
          if (!item || typeof item.id !== 'string' || item.id === '') continue
          out.push({ id: item.id, createdAt: String(item.createdAt || '') })
        }
        return out
      }

      function syncGlobalCountsAndNumbers(forceBroadcast = false) {
        let extraTotal = 0
        let extraResolved = 0
        /** @type {Map<string, { id: string, createdAt: string }>} */
        const merged = new Map()
        for (const [key, entry] of surfaceState.entries()) {
          if (key !== 'host') {
            extraTotal += entry.total
            extraResolved += entry.resolved
          }
          for (const rec of entry.records) {
            if (!merged.has(rec.id)) merged.set(rec.id, rec)
          }
        }
        const ordered = [...merged.values()].sort((left, right) => {
          const a = Date.parse(left.createdAt) || 0
          const b = Date.parse(right.createdAt) || 0
          if (a !== b) return a - b
          return left.id < right.id ? -1 : 1
        })
        /** @type {Record<string, number>} */
        const indexMap = {}
        for (let i = 0; i < ordered.length; i += 1) indexMap[ordered[i].id] = i + 1
        currentGlobalIndexMap = indexMap
        const indexJson = JSON.stringify(indexMap)
        const indexChanged = forceBroadcast || indexJson !== lastGlobalIndexJson
        lastGlobalIndexJson = indexJson
        sendToHostSurface({
          type: 'anno.surface',
          extraCounts: { total: extraTotal, resolved: extraResolved },
          indexMap,
        })
        if (indexChanged) {
          for (const controller of [...controllers.values()]) {
            void controller.receive({ type: 'anno.surface', indexMap })
          }
        }
      }

      /** @param {'host' | any} origin */
      function closeComposerOnOtherSurfaces(origin) {
        const message = { type: 'anno.composer.close' }
        if (origin !== 'host') sendToHostSurface(message)
        for (const [wv, controller] of [...controllers.entries()]) {
          if (wv !== origin) void controller.receive(message)
        }
      }

      /** @param {'host' | any} origin @param {boolean} hidden */
      function syncHiddenAcrossSurfaces(origin, hidden) {
        globalHidden = hidden === true
        const message = { type: 'anno.hidden', hidden: globalHidden }
        if (origin !== 'host') sendToHostSurface(message)
        for (const [wv, controller] of [...controllers.entries()]) {
          if (wv !== origin) void controller.receive(message)
        }
      }

      /** @param {'all' | 'resolved'} kind */
      function broadcastClearToGuests(kind) {
        const message = { type: 'anno.clear', kind: kind === 'resolved' ? 'resolved' : 'all' }
        for (const controller of [...controllers.values()]) {
          void controller.receive(message)
        }
      }

      /** @param {any} message */
      function sendToHostSurface(message) {
        if (disposed || !hostSurfaceActive) return
        try {
          window.__DSH_ANNO_HOST__?.receive?.(message)
        } catch {
          // Ignore host surface dispatch errors.
        }
      }

      /**
       * Broadcast annotation mode enter/exit from one surface (`'host'` or a
       * `<webview>` node) to every other surface so the whole DSH Desktop window
       * acts as a single global marker.
       * @param {'host' | any} origin
       * @param {boolean} active
       */
      function syncModeAcrossSurfaces(origin, active) {
        globalModeActive = active === true
        const message = globalModeActive
          ? { type: 'anno.activate', mode: 'enter', source: 'sync' }
          : { type: 'anno.deactivate', source: 'sync' }
        if (origin !== 'host') sendToHostSurface(message)
        for (const [wv, controller] of [...controllers.entries()]) {
          if (wv !== origin) void controller.receive(message)
        }
      }

      function mountHostSelfAnnotation() {
        if (!isDshDesktopHost()) return
        if (window.__DSH_ANNO__?.booted) {
          hostSurfaceActive = typeof window.__DSH_ANNO_HOST__?.receive === 'function'
          return
        }
        if (!document.head || typeof document.createElement !== 'function') return

        /** @type {Set<(msg: any) => void>} */
        const hostListeners = new Set()
        window.__DSH_ANNO_BRIDGE__ = {
          surface: 'host',
          send(message) {
            if (message && message.type === 'anno.mode.changed') {
              syncModeAcrossSurfaces('host', message.active === true)
              return Promise.resolve({ ok: true })
            }
            if (message && message.type === 'anno.hidden.changed') {
              syncHiddenAcrossSurfaces('host', message.hidden === true)
              return Promise.resolve({ ok: true })
            }
            if (message && message.type === 'anno.clear.request') {
              broadcastClearToGuests(message.kind)
              return Promise.resolve({ ok: true })
            }
            if (message && message.type === 'anno.counts.changed') {
              surfaceState.set('host', {
                total: Math.max(0, Number(message.total) || 0),
                resolved: Math.max(0, Number(message.resolved) || 0),
                records: normalizeRecordsSummary(message.records),
              })
              syncGlobalCountsAndNumbers()
              return Promise.resolve({ ok: true })
            }
            if (message && message.type === 'anno.composer.opened') {
              closeComposerOnOtherSurfaces('host')
              return Promise.resolve({ ok: true })
            }
            return sendWebviewRpc(message)
          },
          onMessage(listener) {
            if (typeof listener === 'function') hostListeners.add(listener)
          },
        }
        window.__DSH_ANNO_HOST__ = {
          drain() {
            return []
          },
          resolve() {
            return false
          },
          receive(message) {
            const ns = window.__DSH_ANNO__
            if (ns && typeof ns.receive === 'function') {
              try {
                return ns.receive(message)
              } catch {
                return undefined
              }
            }
            for (const listener of hostListeners) {
              try {
                listener(message)
              } catch {
                // Isolate host listener errors.
              }
            }
            return undefined
          },
        }

        const existing = document.head.querySelector?.('script[data-dsh-anno="self-bundle"]')
        if (existing) {
          hostSurfaceActive = true
          return
        }

        const script = document.createElement('script')
        script.dataset.dshAnno = 'self-bundle'
        script.src = `${window.location.origin}${WEBVIEW_BUNDLE_PATH}`
        script.onload = () => {
          if (disposed) return
          hostSurfaceActive = true
          const hostTokens = Object.assign({}, readHostThemeTokens(), hostHudOffsetTokens())
          sendToHostSurface({ type: 'anno.theme', tokens: hostTokens })
          if (globalHidden) {
            sendToHostSurface({ type: 'anno.hidden', hidden: true })
          }
          if (globalModeActive) {
            sendToHostSurface({ type: 'anno.activate', mode: 'enter', source: 'sync' })
          }
          // Host now owns the single unified HUD bar; suppress duplicate guest HUDs.
          for (const controller of [...controllers.values()]) {
            void controller.receive({ type: 'anno.surface', suppressHud: true, indexMap: currentGlobalIndexMap })
          }
          syncGlobalCountsAndNumbers(true)
          trace('host-self-injected')
        }
        script.onerror = () => {
          trace('host-self-failed')
        }
        selfBundleScript = script
        document.head.appendChild(script)
      }

      mountHostSelfAnnotation()

      function attach(webview) {
        if (disposed || !isWebviewElement(webview) || controllers.has(webview)) return
        if (typeof webview.executeJavaScript !== 'function') return

        let localDisposed = false
        let draining = false
        let pollTimer = 0

        async function drainOnce() {
          if (disposed || localDisposed || draining) return
          draining = true
          try {
            const items = await webview.executeJavaScript(WEBVIEW_DRAIN_EXPR)
            if (!Array.isArray(items) || items.length === 0) return
            for (const item of items) {
              if (disposed || localDisposed) return
              if (!item || typeof item !== 'object') continue
              let reply
              if (item.message && item.message.type === 'anno.mode.changed') {
                syncModeAcrossSurfaces(webview, item.message.active === true)
                reply = { ok: true }
              } else if (item.message && item.message.type === 'anno.hidden.changed') {
                syncHiddenAcrossSurfaces(webview, item.message.hidden === true)
                reply = { ok: true }
              } else if (item.message && item.message.type === 'anno.counts.changed') {
                surfaceState.set(webview, {
                  total: Math.max(0, Number(item.message.total) || 0),
                  resolved: Math.max(0, Number(item.message.resolved) || 0),
                  records: normalizeRecordsSummary(item.message.records),
                })
                syncGlobalCountsAndNumbers()
                reply = { ok: true }
              } else if (item.message && item.message.type === 'anno.composer.opened') {
                closeComposerOnOtherSurfaces(webview)
                reply = { ok: true }
              } else {
                reply = await sendWebviewRpc(item.message)
              }
              if (disposed || localDisposed) return
              await webview.executeJavaScript(
                `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.resolve(${JSON.stringify(item.id)}, ${JSON.stringify(reply ?? null)})`,
              )
            }
          } catch {
            // Guest may be navigating or not yet dom-ready; next tick retries.
          } finally {
            draining = false
          }
        }

        async function inject() {
          if (disposed || localDisposed) return
          try {
            const bundle = await fetchWebviewBundle()
            if (disposed || localDisposed) return
            await webview.executeJavaScript(bundle)
            const tokens = readHostThemeTokens()
            if (Object.keys(tokens).length > 0) {
              await webview.executeJavaScript(
                `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.receive(${JSON.stringify({ type: 'anno.theme', tokens })})`,
              )
            }
            if (hostSurfaceActive) {
              await webview.executeJavaScript(
                `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.receive(${JSON.stringify({ type: 'anno.surface', suppressHud: true, indexMap: currentGlobalIndexMap })})`,
              )
            }
            if (globalHidden) {
              await webview.executeJavaScript(
                `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.receive(${JSON.stringify({ type: 'anno.hidden', hidden: true })})`,
              )
            }
            if (globalModeActive) {
              await webview.executeJavaScript(
                `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.receive(${JSON.stringify({ type: 'anno.activate', mode: 'enter', source: 'sync' })})`,
              )
            }
            await drainOnce()
            trace('webview-injected')
          } catch {
            // Guest not ready yet; dom-ready / did-finish-load will retry.
          }
        }

        async function receive(message) {
          if (disposed || localDisposed) return
          try {
            await webview.executeJavaScript(
              `globalThis.__DSH_ANNO_HOST__ && globalThis.__DSH_ANNO_HOST__.receive(${JSON.stringify(message)})`,
            )
            await drainOnce()
          } catch {
            // Guest may be mid-navigation.
          }
        }

        const onReady = () => {
          void inject()
        }
        const onDestroyed = () => {
          disposeOne()
        }

        function disposeOne() {
          if (localDisposed) return
          localDisposed = true
          controllers.delete(webview)
          if (surfaceState.delete(webview)) syncGlobalCountsAndNumbers()
          if (pollTimer) {
            clearInterval(pollTimer)
            pollTimer = 0
          }
          webview.removeEventListener?.('dom-ready', onReady)
          webview.removeEventListener?.('did-finish-load', onReady)
          webview.removeEventListener?.('destroyed', onDestroyed)
        }

        webview.addEventListener?.('dom-ready', onReady)
        webview.addEventListener?.('did-finish-load', onReady)
        webview.addEventListener?.('destroyed', onDestroyed)
        pollTimer = setInterval(() => void drainOnce(), WEBVIEW_POLL_MS)

        controllers.set(webview, { inject, receive, dispose: disposeOne })
        // Attempt an immediate idempotent injection for a <webview> that was
        // already mounted and loaded before this plugin attached.
        void inject()
      }

      function scanRoot(root) {
        if (!root) return
        if (isWebviewElement(root)) attach(root)
        if (typeof root.querySelectorAll === 'function') {
          for (const node of root.querySelectorAll('webview')) attach(node)
        }
      }

      function pruneDisconnected() {
        for (const [webview, controller] of [...controllers.entries()]) {
          if (webview.isConnected === false) controller.dispose()
        }
      }

      scanRoot(document)

      /** @type {MutationObserver | null} */
      let observer = null
      if (typeof window.MutationObserver === 'function' && document.documentElement) {
        observer = new window.MutationObserver((mutations) => {
          let sawRemovals = false
          for (const mutation of mutations) {
            for (const added of mutation.addedNodes || []) scanRoot(added)
            if (mutation.removedNodes && mutation.removedNodes.length > 0) sawRemovals = true
          }
          if (sawRemovals) pruneDisconnected()
        })
        observer.observe(document.documentElement, { childList: true, subtree: true })
      }

      // Forward host-side SSE events into the host self-marker and every embedded <webview>.
      const stopEvents = listenForEvents((event) => {
        if (!event || typeof event !== 'object') return
        let forwarded = null
        if (event.t === 'anno.event') {
          forwarded = { type: 'anno.event', event: event.type, record: event.record, seq: event.seq }
        } else if (event.t === 'pick.request') {
          forwarded = {
            type: 'anno.pick.request',
            pickId: event.pickId,
            prompt: event.prompt,
            mode: event.mode,
            timeoutMs: event.timeoutMs,
          }
        } else if (event.t === 'pick.cancel') {
          forwarded = { type: 'anno.pick.cancel', pickId: event.pickId, reason: event.reason }
        }
        if (!forwarded) return
        sendToHostSurface(forwarded)
        for (const controller of [...controllers.values()]) {
          void controller.receive(forwarded)
        }
      })

      let lastThemeJson = ''
      let themeSyncTimer = 0
      function syncThemeToAll() {
        if (disposed) return
        const tokens = readHostThemeTokens()
        if (Object.keys(tokens).length === 0) return
        const serialized = JSON.stringify(tokens)
        if (serialized === lastThemeJson) return
        lastThemeJson = serialized
        const hostThemeMsg = { type: 'anno.theme', tokens: Object.assign({}, tokens, hostHudOffsetTokens()) }
        sendToHostSurface(hostThemeMsg)
        const guestThemeMsg = { type: 'anno.theme', tokens }
        for (const controller of [...controllers.values()]) {
          void controller.receive(guestThemeMsg)
        }
      }
      function scheduleThemeSync() {
        if (disposed || themeSyncTimer) return
        themeSyncTimer = setTimeout(() => {
          themeSyncTimer = 0
          syncThemeToAll()
        }, 50)
      }

      /** @type {MutationObserver | null} */
      let themeObserver = null
      if (typeof window.MutationObserver === 'function' && document.documentElement) {
        themeObserver = new window.MutationObserver(() => scheduleThemeSync())
        themeObserver.observe(document.documentElement, {
          attributes: true,
          attributeFilter: ['class', 'style', 'data-theme', 'data-ds-dark-theme'],
        })
        if (document.body) {
          themeObserver.observe(document.body, {
            attributes: true,
            attributeFilter: ['class', 'style', 'data-theme', 'data-ds-dark-theme'],
          })
        }
        if (document.head) {
          themeObserver.observe(document.head, { childList: true, subtree: true })
        }
      }

      return () => {
        if (hostSurfaceActive) {
          sendToHostSurface({ type: 'anno.deactivate', source: 'sync' })
          hostSurfaceActive = false
        }
        disposed = true
        selfBundleScript?.remove?.()
        selfBundleScript = null
        if (themeSyncTimer) {
          clearTimeout(themeSyncTimer)
          themeSyncTimer = 0
        }
        themeObserver?.disconnect()
        observer?.disconnect()
        stopEvents()
        for (const controller of [...controllers.values()]) controller.dispose()
        controllers.clear()
      }
    }

    return {
      inject: ['slots', 'uiConversation'],
      /** The draft composition this plugin owns; exported for its unit test. */
      composeDraft,
      /** Host `--dsw-*` theme reader; exported for its unit test. */
      readHostThemeTokens,
      /** DSH Desktop renderer detector; exported for its unit test. */
      isDshDesktopHost,
      apply(ctx) {
        window.__DSH_ANNO_CONTEXT__ = ctx
        mark('data-dsh-anno-hovercard', HoverCard === undefined ? 'unavailable' : 'primitives')
        // One stylesheet for the whole page, removed when the plugin disposes.
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshAnno = 'chip'
          style.textContent = CSS
          document.head.appendChild(style)
          return () => {
            style.remove()
          }
        }, 'dsh-marker: chip styles')

        ctx.effect(() => ctx.uiConversation.userText.register(annoRule), 'dsh-marker: user-text rule')
        // The page's stream outlives any one Session: it is opened on the first
        // mounted dock and closed here, with the plugin.
        ctx.effect(
          () => () => {
            closeStream()
          },
          'dsh-marker: event stream',
        )
        // "A session was created for something you marked" — switch to it when
        // the build allows, so the chip is in the composer the user lands on.
        ctx.effect(() => followCreatedSessions(), 'dsh-marker: created-session follow')
        // Discover and bridge embedded <webview> panels in DSH Desktop.
        ctx.effect(() => mountWebviewBridge(), 'dsh-marker: webview bridge')
        ctx.slots.inject('conversation.user.text.node', function* () {
          yield ctx.slots.register({ name: 'conversation.user.text.node', key: 'anno', priority: 100 }, AnnoReference)
        })

        // The composer zone, not the composer dock: it is rendered for the
        // session body's hero and composer alike, and it carries the live input
        // state and actions the delivery needs.
        ctx.slots.inject('conversation.input.dock', function* () {
          yield ctx.slots.register({ name: 'conversation.input.dock', id: 'dsh-anno-queue', order: 90 }, QueuedMentions)
        })
      },
    }
  },
})
