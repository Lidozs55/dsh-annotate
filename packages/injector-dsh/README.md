# dsh-marker-injector

DSH Desktop embedded `<webview>` injector and WebSocket bridge adapter (P0 for [issue #53](https://github.com/modenicheng/dsh-annotate/issues/53)).

## Architecture

Because Electron's `<webview>` guest session policy blocks direct network requests to the DSH `webServer` host, the injected content script cannot open `/ext/anno` directly:

1. **Guest bridge (`src/bundle.js`)**: Concatenates dsh-marker's classic content scripts with an idempotent `globalThis.__DSH_ANNO_BRIDGE__` shim that queues outbound messages in memory.
2. **Webview controller (`src/webview-client.js`)**: Injects the bundle via `webview.executeJavaScript()`, drains queued messages from the guest, resolves their Promises, and pushes inbound host events (`anno.event`, `anno.pick.request`, `anno.pick.cancel`, `anno.status`) back into the guest.
3. **Host bridge (`src/host-bridge.js`)**: Reads `$DSH_HOME/ext-bridge-token` directly (D21), discovers the active DSH host (`ext-bridge-endpoint.json` → loopback locator `30810–30812` → `127.0.0.1:3080`), authenticates over WebSocket (`/ext/anno`), and forwards annotations without changing the wire protocol.

## Usage

```js
import { createHostBridge, createWebviewController } from 'dsh-marker-injector'

const bridge = createHostBridge({ dshHome: process.env.DSH_HOME })
const controller = createWebviewController({ webview, bridge })

// Trigger annotation mode on the embedded webview
await controller.activate()
```
