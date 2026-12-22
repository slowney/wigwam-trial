// Dev build only: turns this page's signal off, as airplane mode would.
let signal = true
const sockets = new Set<WebSocket>()
const realFetch = window.fetch.bind(window)
window.fetch = (input, init) => (signal ? realFetch(input, init) : Promise.reject(new TypeError('Failed to fetch')))
const RealSocket = window.WebSocket
window.WebSocket = class extends RealSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    // Nothing listens on this port, so it fails the way a lost network does.
    super(signal ? url : 'ws://localhost:9', protocols)
    sockets.add(this)
  }
}
Object.defineProperty(navigator, 'onLine', { get: () => signal, configurable: true })

export function airplane(on: boolean): void {
  signal = !on
  if (on) {
    for (const s of sockets) s.close()
    sockets.clear()
  }
  window.dispatchEvent(new Event(on ? 'offline' : 'online'))
}
// Survives a reload, so the app can be closed and reopened without signal.
if (sessionStorage.getItem('airplane')) signal = false
