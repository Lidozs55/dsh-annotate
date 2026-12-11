/**
 * `@dsh-marker/injector-dsh` — DSH Desktop `<webview>` injector and bridge adapter.
 */

export {
  CONTENT_SCRIPT_FILES,
  buildContentBundle,
  buildDrainExpression,
  buildReceiveExpression,
  buildResolveExpression,
  createGuestBridgeScript,
} from './src/bundle.js'
export { createHostBridge, discoverHost, readBridgeToken, readEndpointRecord } from './src/host-bridge.js'
export { createWebviewController, inspectWebviewElement, toggleWebviewDevTools } from './src/webview-client.js'
export * from './src/protocol.js'
