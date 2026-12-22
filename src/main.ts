import { liveQuery } from 'dexie'
import { bySlot, invite, joinWorkout, logSet, realmOf, startWorkout, TrialDb, waiting, type Ack, type Lifter, type Log, type Workout } from './db.ts'
import { stayLive } from './live.ts'

declare const __BUILD__: string

type Child = Node | string | false | undefined
/** Text goes in as text, never as HTML: names come from other people. */
function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), props)
  el.append(...children.filter((c): c is Node | string => c !== false && c !== undefined))
  return el
}
function button(label: string, act: () => Promise<unknown> | void, className = ''): HTMLButtonElement {
  const el = h('button', { type: 'button', className, textContent: label })
  el.addEventListener('click', async () => {
    el.disabled = true
    try {
      await act()
      error = ''
    } catch (e) {
      error = (e as Error).message
      draw()
    }
    el.disabled = false
  })
  return el
}

const query = new URLSearchParams(location.search)
// Pretend people, for the tests on the computer. Never in what the phones get.
const demo = import.meta.env.DEV ? query.get('demo') : null
const db = new TrialDb(demo ? `phone-${query.get('run')}-${demo}` : 'wigwam-trial')

const LIFTS = [
  { name: 'Squat', weights: [95, 135, 155, 175, 185] },
  { name: 'Bench', weights: [65, 85, 95, 105, 115] },
]
const REPS = 5

interface State {
  workouts: Workout[]
  lifters: Lifter[]
  logs: Log[]
  acks: Ack[]
  notes: number
  othersNotes: number
  waiting: number
  unsent: Set<string>
}
let state: State = { workouts: [], lifters: [], logs: [], acks: [], notes: 0, othersNotes: 0, waiting: 0, unsent: new Set() }
let error = ''
let offline = 'saving itself for no signal…'
let openId = localStorage.getItem('open') ?? ''

/** When this phone pressed ✓, to time the answer. */
const pressed = new Map<string, number>()
const trips: number[] = []

const me = () => db.cloud.currentUserId
const myName = () => demo || localStorage.getItem('name') || db.cloud.currentUser.value.name || 'Me'
const signedIn = () => db.cloud.currentUser.value.isLoggedIn === true

const app = document.querySelector<HTMLElement>('#app')!
const status = h('p', { className: 'status' })
const body = h('div')
const nameInput = h('input', { placeholder: 'Your first name', value: localStorage.getItem('name') ?? '', autocomplete: 'off' })
nameInput.addEventListener('input', () => localStorage.setItem('name', nameInput.value.trim()))
const inviteInput = h('input', { type: 'email', placeholder: "Their email", autocomplete: 'off' })
const noteInput = h('input', { placeholder: 'Something private, made up', autocomplete: 'off' })
app.append(h('h1', { textContent: 'Wigwam trial' }), status, body)

function statusText(): string {
  const n = state.waiting
  const left = n ? `${n} waiting to send` : 'all sent'
  if (!signedIn()) return 'Made-up data only'
  if (!navigator.onLine) return `No signal: ${left}`
  return db.cloud.webSocketStatus.value === 'connected' ? `Live: ${left}` : `Connecting: ${left}`
}

function draw(): void {
  status.textContent = statusText()
  status.dataset.state = !navigator.onLine ? 'off' : db.cloud.webSocketStatus.value === 'connected' ? 'live' : 'wait'
  const workout = state.workouts.find((w) => w.id === openId)
  body.replaceChildren(
    ...[
      error ? h('p', { className: 'error', textContent: error }) : undefined,
      !signedIn() ? signIn() : workout ? workoutScreen(workout) : home(),
      signedIn() ? extras() : undefined,
      h('p', { className: 'muted', textContent: `Version ${__BUILD__} · ${offline}` }),
    ].filter((x) => x !== undefined),
  )
}

function signIn(): HTMLElement {
  return h('section', {},
    h('h2', { textContent: 'Sign in' }),
    h('p', { className: 'muted', textContent: "You'll get a code by email. Use a different email on each phone." }),
    nameInput,
    button('Sign in with email', async () => {
      if (!nameInput.value.trim()) throw new Error('Type your name first.')
      await db.cloud.login({ grant_type: 'otp' })
    }, 'main'),
  )
}

/** Accepted, and opened as soon as it arrives. */
let joining = ''
let invites: Array<{ id: string; realmId: string; invite?: boolean; accepted?: Date; rejected?: Date; invitedBy?: { name: string }; accept(): Promise<void> }> = []

function home(): HTMLElement {
  // The starter's own row in the workout comes back here too, but it isn't an invitation.
  const open = invites.filter((i) => i.invite && !i.accepted && !i.rejected)
  return h('section', {},
    ...open.map((i) =>
      h('div', { className: 'card' },
        h('p', { textContent: `${i.invitedBy?.name ?? 'Someone'} asked you to join a workout.` }),
        button('Join', () => {
          joining = i.realmId
          return i.accept()
        }, 'main'),
      ),
    ),
    ...[...state.workouts].sort((a, b) => b.startedAt - a.startedAt).slice(0, 5).map((w) =>
      button(`Open the workout from ${new Date(w.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`, () => openWorkout(w.id)),
    ),
    button('Start a workout', async () => openWorkout(await startWorkout(db, myName())), open.length ? '' : 'main'),
  )
}

async function openWorkout(id: string): Promise<void> {
  await joinWorkout(db, id, myName())
  openId = id
  localStorage.setItem('open', id)
  void navigator.wakeLock?.request('screen').catch(() => {})
  draw()
}

function workoutScreen(w: Workout): HTMLElement {
  const lifters = state.lifters.filter((l) => l.workoutId === w.id).sort((a, b) => (a.id < b.id ? -1 : 1))
  const logs = state.logs.filter((l) => l.workoutId === w.id)
  const slots = bySlot(logs)
  const mine = lifters.filter((l) => l.userId === me())
  const others = lifters.filter((l) => l.userId !== me())
  const best = trips.length ? `Last trip there and back ${sec(trips.at(-1)!)}, slowest ${sec(Math.max(...trips))}, ${trips.length} timed` : 'No trips timed yet'
  return h('section', {},
    h('p', { textContent: `In it: ${lifters.map((l) => l.name).join(', ')}. ${logs.length} logged.` }),
    h('p', { className: 'muted', textContent: best }),
    ...[...mine, ...others].map((lifter) =>
      h('div', { className: 'card' },
        h('h2', { textContent: lifter.userId === me() ? `${lifter.name} (you)` : lifter.name }),
        ...LIFTS.flatMap((lift) => [
          h('h3', { textContent: lift.name }),
          ...lift.weights.map((weight, i) => setRow(w.id, `${lifter.userId}/${lift.name}/${i}`, weight, slots)),
        ]),
      ),
    ),
    w.owner === me() &&
      h('div', { className: 'card' },
        h('h2', { textContent: 'Ask someone to join' }),
        inviteInput,
        button('Invite', async () => {
          const email = inviteInput.value.trim()
          if (!email.includes('@')) throw new Error('Type their email.')
          await invite(db, w.id, email)
          inviteInput.value = ''
        }),
      ),
    button('Back', () => {
      openId = ''
      localStorage.removeItem('open')
      draw()
    }),
  )
}

const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`

function setRow(workoutId: string, slot: string, weight: number, slots: ReturnType<typeof bySlot>): HTMLElement {
  const done = slots.get(slot)
  const press = (reps: number) => async () => {
    const id = await logSet(db, { workoutId, slot, weight, reps, by: myName(), at: Date.now() })
    pressed.set(id, performance.now())
  }
  return h('div', { className: 'set' },
    h('span', { className: 'grow' },
      h('strong', { textContent: done ? `${weight} × ${done.shown.reps}` : `${weight} × ${REPS}` }),
      done && h('small', { textContent: ` ${done.shown.by}${state.unsent.has(done.shown.id) ? ', on this phone only' : ''}` }),
      ...(done?.others ?? []).map((o) => h('small', { className: 'also', textContent: `Also logged: ${o.reps} by ${o.by}. Kept.` })),
    ),
    ...(done ? [h('span', { className: 'tick', textContent: '✓' })] : [button('Got 3', press(3)), button(`✓ ${REPS}`, press(REPS), 'main')]),
  )
}

function extras(): HTMLElement {
  return h('div', { className: 'card' },
    h('h2', { textContent: 'Private note' }),
    h('p', { className: 'muted', textContent: `Yours: ${state.notes}. Other people's that this phone can see: ${state.othersNotes}.` }),
    noteInput,
    button('Save note', async () => {
      if (!noteInput.value.trim()) return
      await db.notes.add({ text: noteInput.value.trim() })
      noteInput.value = ''
    }),
    button('Save a copy of everything', saveCopy),
  )
}

async function saveCopy(): Promise<void> {
  const tables = [db.workouts, db.lifters, db.logs, db.notes]
  const all = Object.fromEntries(await Promise.all(tables.map(async (t) => [t.name, await t.toArray()] as const)))
  const url = URL.createObjectURL(new Blob([JSON.stringify(all, null, 1)], { type: 'application/json' }))
  h('a', { href: url, download: 'wigwam-trial.json' }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** Other people's new sets get an answer, at most every 8 seconds so the timing doesn't eat the sync limit. */
let answeredAt = 0
const seen = new Set<string>()
async function answer(): Promise<void> {
  const fresh = state.logs.filter((l) => l.owner !== me() && !seen.has(l.id))
  for (const l of fresh) seen.add(l.id)
  const log = fresh.find((l) => Math.abs(Date.now() - l.at) < 60_000 && !state.acks.some((a) => a.logId === l.id))
  if (!log || Date.now() - answeredAt < 8000 || !signedIn()) return
  answeredAt = Date.now()
  await db.acks.put({ id: `${log.id}/${me()}`, workoutId: log.workoutId, logId: log.id, by: me(), realmId: realmOf(log.workoutId) })
}

function timeTrips(): void {
  for (const a of state.acks) {
    const start = pressed.get(a.logId)
    if (start === undefined || a.by === me()) continue
    trips.push(performance.now() - start)
    pressed.delete(a.logId)
  }
}

async function load(): Promise<State> {
  const [workouts, lifters, logs, acks, notes, count, pending] = await Promise.all([
    db.workouts.toArray(), db.lifters.toArray(), db.logs.toArray(), db.acks.toArray(), db.notes.toArray(), waiting(db),
    db.table('$logs_mutations').toArray() as Promise<Array<{ keys?: string[] }>>,
  ])
  const mine = notes.filter((n) => n.owner === undefined || n.owner === me()).length
  return { workouts, lifters, logs, acks, notes: mine, othersNotes: notes.length - mine, waiting: count, unsent: new Set(pending.flatMap((m) => m.keys ?? [])) }
}

async function main(): Promise<void> {
  if (import.meta.env.DEV) {
    // The test turns one phone's signal off by itself.
    const tools = await import('./airplane.ts')
    Object.assign(window, { trial: { db, trips, airplane: tools.airplane }, selftest: () => import('./selftest.ts') })
    if (query.has('idle')) return void (app.textContent = 'Self-test page')
  }
  await db.open()
  if (demo) {
    if (!signedIn()) await db.cloud.login({ grant_type: 'demo', email: `${demo}@demo.local` })
  }
  if (!query.has('nofix')) stayLive(db)
  liveQuery(load).subscribe({
    next: (s) => {
      state = s
      timeTrips()
      draw()
      void answer()
      const joined = s.workouts.find((w) => w.realmId === joining)
      if (joining && joined) {
        joining = ''
        void openWorkout(joined.id)
      }
    },
    error: (e: Error) => ((error = e.message), draw()),
  })
  db.cloud.invites.subscribe((list) => ((invites = list as typeof invites), draw()))
  db.cloud.currentUser.subscribe(draw)
  db.cloud.webSocketStatus.subscribe(draw)
  for (const e of ['online', 'offline']) window.addEventListener(e, draw)
  if (openId) void navigator.wakeLock?.request('screen').catch(() => {})
  if (import.meta.env.PROD) {
    offline = await saveForOffline().then(
      () => 'opens without signal',
      (e: Error) => `won't open without signal (${e.message})`,
    )
    draw()
  }
}

async function saveForOffline(): Promise<void> {
  await navigator.serviceWorker.register('./sw.js')
  const files = performance.getEntriesByType('resource').map((r) => r.name).filter((u) => u.startsWith(location.origin + import.meta.env.BASE_URL))
  const cache = await caches.open('wigwam-trial')
  await cache.addAll([import.meta.env.BASE_URL, ...new Set(files.filter((f) => !f.endsWith('/sw.js')))])
}
void main()
