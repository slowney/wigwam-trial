import type { TrialDb } from './db.ts'

/**
 * The add-on saves battery in two ways that don't suit a garage: it waits up
 * to a minute to go live again after losing signal, and it stops being live
 * after about three minutes without a touch, which is one long rest.
 */
export function stayLive(db: TrialDb): void {
  const catchUp = () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine) return
    void db.cloud.sync({ purpose: 'pull', wait: false }).catch(() => {})
  }
  window.addEventListener('online', () => {
    // The connection isn't always usable the moment the phone says it is.
    catchUp()
    setTimeout(catchUp, 3000)
  })
  document.addEventListener('visibilitychange', catchUp)
  // While it isn't live, ask instead of waiting to be told.
  setInterval(() => {
    if (db.cloud.webSocketStatus.value !== 'connected') catchUp()
  }, 15_000)
  // Counts as a touch, so a phone lying on the bench stays live while its screen is on.
  setInterval(() => {
    if (document.visibilityState === 'visible') window.dispatchEvent(new MouseEvent('mousemove'))
  }, 60_000)
}
