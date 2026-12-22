// Runs in the dev build only, with pretend people: several phones' worth of
// databases in one page. A held-back phone just isn't allowed to sync by itself;
// Losing signal is tested by `airplaneTest`, with a page per phone.
import { liveQuery } from 'dexie'
import { bySlot, DATABASE_URL, invite, joinWorkout, logSet, realmOf, startWorkout, TrialDb, waiting } from './db.ts'

export interface Result {
  name: string
  pass?: boolean
  detail: string
}

const run = Math.random().toString(36).slice(2, 8)
const OFFLINE = { disableEagerSync: true, disableWebSocket: true }
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const names: string[] = []

async function phone(person: string, tag = '', options = {}): Promise<TrialDb> {
  const name = `selftest-${run}-${person}${tag}`
  if (!names.includes(name)) names.push(name)
  const db = new TrialDb(name, options)
  await db.open()
  await db.cloud.login({ grant_type: 'demo', email: `${person}@demo.local` })
  return db
}

/** Resolves with the milliseconds it took for a query to come true. */
function until<T>(query: () => Promise<T>, ok: (value: T) => boolean, limit = 20_000): Promise<number> {
  const start = performance.now()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => (sub.unsubscribe(), reject(new Error(`nothing after ${limit / 1000} s`))), limit)
    const sub = liveQuery(query).subscribe({
      next: (v) => {
        if (!ok(v)) return
        clearTimeout(timer)
        queueMicrotask(() => sub.unsubscribe())
        resolve(performance.now() - start)
      },
      error: reject,
    })
  })
}

/** Counts what goes to the server, and keeps the last rate-limit answer. */
const traffic = { syncs: 0, limited: 0, limit: '', remaining: '' }
const realFetch = globalThis.fetch.bind(globalThis)
globalThis.fetch = async (input, init) => {
  const res = await realFetch(input, init)
  const url = input instanceof Request ? input.url : String(input)
  if (url.startsWith(DATABASE_URL) && url.includes('/sync')) {
    traffic.syncs++
    if (res.status === 429) traffic.limited++
    traffic.limit = res.headers.get('Ratelimit-Limit') ?? traffic.limit
    traffic.remaining = res.headers.get('Ratelimit-Remaining') ?? traffic.remaining
  }
  return res
}

export async function selftest(report: (r: Result) => void): Promise<void> {
  const step = async (name: string, body: () => Promise<{ pass?: boolean; detail: string }>) => {
    try {
      report({ name, ...(await body()) })
    } catch (e) {
      report({ name, pass: false, detail: `Error: ${(e as Error).message}` })
    }
  }
  const [alice, bob, carol] = await Promise.all([phone('alice'), phone('bob'), phone('carol')])
  let workoutId = ''
  const log = (db: TrialDb, slot: string, by: string, reps = 5, at = Date.now()) =>
    logSet(db, { workoutId, slot, weight: 100, reps, by, at })

  await step('Join: an invited person sees the workout', async () => {
    workoutId = await startWorkout(alice, 'Alice')
    await invite(alice, workoutId, 'bob@demo.local')
    const start = performance.now()
    const got = await new Promise<{ accept(): Promise<void> }>((resolve, reject) => {
      setTimeout(() => reject(new Error('no invite after 20 s')), 20_000)
      bob.cloud.invites.subscribe((list) => {
        const mine = list.find((i) => i.realmId === realmOf(workoutId) && !i.accepted)
        if (mine) resolve(mine)
      })
    })
    const invited = performance.now() - start
    await got.accept()
    await until(() => bob.workouts.get(workoutId), (w) => w !== undefined)
    await joinWorkout(bob, workoutId, 'Bob')
    await until(() => alice.lifters.where({ workoutId }).count(), (n) => n === 2)
    return { pass: true, detail: `invite after ${Math.round(invited)} ms, joined after ${Math.round(performance.now() - start)} ms` }
  })

  await step('1. A set shows on the other phone within 2 seconds', async () => {
    const before = traffic.syncs
    const times: number[] = []
    for (let i = 0; i < 8; i++) {
      const [from, to] = i % 2 ? [bob, alice] : [alice, bob]
      const seen = until(() => to.logs.where({ workoutId }).filter((l) => l.slot === `live/${i}`).count(), (n) => n === 1)
      await log(from, `live/${i}`, i % 2 ? 'Bob' : 'Alice')
      times.push(await seen)
      await pause(700)
    }
    times.sort((a, b) => a - b)
    return {
      pass: times.at(-1)! < 2000,
      detail: `middle ${Math.round(times[4]!)} ms, slowest ${Math.round(times.at(-1)!)} ms; ${traffic.syncs - before} syncs for 8 sets; limit ${traffic.limit}, ${traffic.remaining} left`,
    }
  })

  await step('3. The same set logged on both phones: one shows, neither is lost', async () => {
    const [a, b] = await Promise.all([phone('alice', '-same', OFFLINE), phone('bob', '-same', OFFLINE)])
    await Promise.all([a, b].map((p) => p.cloud.sync({ purpose: 'pull', wait: true })))
    const at = Date.now()
    await log(a, 'same/later', 'Alice', 5, at)
    await log(b, 'same/later', 'Bob', 3, at + 1000)
    await log(a, 'same/tie', 'Alice', 5, at)
    await log(b, 'same/tie', 'Bob', 3, at)
    await b.cloud.sync()
    await a.cloud.sync()
    await Promise.all([a, b].map((p) => p.cloud.sync({ purpose: 'pull', wait: true })))
    const seen = await Promise.all([a, b].map(async (p) => bySlot(await p.logs.where({ workoutId }).toArray())))
    const look = (slot: string) => seen.map((s) => `${s.get(slot)?.shown.by} (+${s.get(slot)?.others.length})`)
    const [later, tie] = [look('same/later'), look('same/tie')]
    a.close()
    b.close()
    return {
      pass: later.every((x) => x === 'Bob (+1)') && tie[0] === tie[1] && tie[0]!.endsWith('(+1)'),
      detail: `later wins: ${later.join(' / ')}; same moment: ${tie.join(' / ')}`,
    }
  })

  await step('Start Week on two phones: the same id made twice', async () => {
    const [x, y] = await Promise.all([phone('alice', '-week1', OFFLINE), phone('alice', '-week2', OFFLINE)])
    const both = async (id: string, order: TrialDb[]) => {
      await x.weeks.add({ id, type: 'deload', raise: 5, from: 'earlier' })
      await pause(50)
      await y.weeks.add({ id, type: 'normal', raise: 10, from: 'later' })
      for (const p of order) await p.cloud.sync()
      await Promise.all([x, y].map((p) => p.cloud.sync({ purpose: 'pull', wait: true })))
      return Promise.all([x.weeks.get(id), y.weeks.get(id)])
    }
    const reversed = await both(`week/${run}/27`, [x, y])
    const id = `week/${run}/28`
    const [one, two] = await both(id, [y, x])
    const same = [[one, two], reversed].every(([p, q]) => p?.from === q?.from && p?.raise === q?.raise)
    // Then each changes a different field without signal.
    await x.weeks.update(id, { type: 'tmTest' })
    await y.weeks.update(id, { raise: 15 })
    await x.cloud.sync()
    await y.cloud.sync()
    await Promise.all([x, y].map((p) => p.cloud.sync({ purpose: 'pull', wait: true })))
    const after = await Promise.all([x.weeks.get(id), y.weeks.get(id)])
    const merged = after.every((w) => w?.type === 'tmTest' && w?.raise === 15)
    x.close()
    y.close()
    return { pass: same && merged, detail: `both add, later press sent last: ${reversed.map((w) => w?.from).join(' / ')} shows; earlier press sent last: ${one?.from} / ${two?.from} shows; different fields: ${after.map((w) => `${w?.type}+${w?.raise}`).join(' / ')}` }
  })

  await step("4. Private things can't be read, even outside the app", async () => {
    const secret = `private-${run}`
    const noteId = await alice.notes.add({ text: secret })
    await alice.cloud.sync()
    const found: string[] = []
    const answers: string[] = []
    for (const [who, db] of [['bob', bob], ['carol', carol]] as const) {
      await db.cloud.sync({ purpose: 'pull', wait: true })
      if ((await db.notes.toArray()).some((n) => n.text === secret)) found.push(`${who}'s phone`)
      const headers = { Authorization: `Bearer ${db.cloud.currentUser.value.accessToken}` }
      for (const path of ['my/notes', `my/notes/${noteId}`, 'all/notes', `all/notes/${noteId}`, `all/notes?realmId=${alice.cloud.currentUserId}`, 'public/notes']) {
        const res = await realFetch(`${DATABASE_URL}/${path}`, { headers })
        const text = await res.text()
        answers.push(`${who} ${path.replace(noteId, '<id>').replace(alice.cloud.currentUserId, '<alice>')}: ${res.status}`)
        if (text.includes(secret)) found.push(`${who} via ${path}`)
      }
      // Carol wasn't invited, so the workout is private from her too.
      if (who === 'carol' && (await db.logs.where({ workoutId }).count()) > 0) found.push('carol sees the workout')
    }
    const own = await realFetch(`${DATABASE_URL}/my/notes`, { headers: { Authorization: `Bearer ${alice.cloud.currentUser.value.accessToken}` } })
    const works = (await own.text()).includes(secret)
    return { pass: found.length === 0 && works, detail: `${found.length ? `LEAKED: ${found.join(', ')}` : 'nothing leaked'}; Alice can read her own: ${works}; ${answers.join('; ')}` }
  })

  await step("4b. Nobody can change what isn't theirs", async () => {
    const mine = (await alice.logs.where({ workoutId }).filter((l) => l.by === 'Alice').first())!
    const bobToken = { Authorization: `Bearer ${bob.cloud.currentUser.value.accessToken}`, 'Content-Type': 'application/json' }
    const carolToken = { ...bobToken, Authorization: `Bearer ${carol.cloud.currentUser.value.accessToken}` }
    const post = async (table: string, body: object, headers: Record<string, string>) =>
      (await realFetch(`${DATABASE_URL}/my/${table}`, { method: 'POST', headers, body: JSON.stringify([body]) })).status
    const statuses = [
      `bob rewrites alice's set: ${await post('logs', { ...mine, reps: 99 }, bobToken)}`,
      `carol adds to the workout: ${await post('logs', { ...mine, id: `${mine.id}x`, by: 'Carol', owner: carol.cloud.currentUserId }, carolToken)}`,
      `bob joins alice's private data: ${await post('members', { realmId: alice.cloud.currentUserId, userId: bob.cloud.currentUserId, name: 'Bob' }, bobToken)}`,
      `carol joins the workout uninvited: ${await post('members', { realmId: realmOf(workoutId), userId: carol.cloud.currentUserId, name: 'Carol' }, carolToken)}`,
    ]
    // And the way an app would: change it on the phone and let it sync.
    let refused = ''
    await bob.logs.update(mine.id, { reps: 98 }).catch((e: Error) => (refused = e.name))
    await bob.cloud.sync().catch(() => {})
    await Promise.all([alice, carol].map((p) => p.cloud.sync({ purpose: 'pull', wait: true })))
    await pause(1500)
    const now = await alice.logs.get(mine.id)
    const onBob = await bob.logs.get(mine.id)
    const intruder = (await alice.logs.where({ workoutId }).toArray()).some((l) => l.by === 'Carol')
    const carolSees = await carol.logs.where({ workoutId }).count()
    return {
      pass: now?.reps === mine.reps && onBob?.reps === mine.reps && !intruder && carolSees === 0,
      detail: `alice's set still ${now?.reps} (was ${mine.reps}), bob's copy ${onBob?.reps}${refused ? `, refused with ${refused}` : ''}; carol's set got in: ${intruder}; ${statuses.join('; ')}`,
    }
  })

  await step('5. Everything can be taken out again', async () => {
    const res = await realFetch(`${DATABASE_URL}/my/logs`, { headers: { Authorization: `Bearer ${bob.cloud.currentUser.value.accessToken}` } })
    const body = (await res.json()) as unknown[]
    const here = await bob.logs.count()
    return { pass: Array.isArray(body) && body.length === here && here > 50, detail: `${body.length} sets from the server, ${here} on the phone` }
  })

  report({ name: 'Traffic', detail: `${traffic.syncs} syncs, ${traffic.limited} refused for going too fast; limit ${traffic.limit}, ${traffic.remaining} left` })
  for (const db of [alice, bob, carol]) db.close()
}

interface Page {
  frame: HTMLIFrameElement
  db: TrialDb
  airplane(on: boolean): void
}

/** The real app, in a page of its own, so each phone has its own signal. */
async function page(person: string, extra: string): Promise<Page> {
  const frame = document.createElement('iframe')
  frame.style.cssText = 'width:340px;height:640px;border:0;margin:4px'
  frame.src = `${location.pathname}?demo=${person}&run=${run}${extra ? 'n' : 'f'}${extra}`
  document.body.append(frame)
  return opened(frame)
}
async function opened(frame: HTMLIFrameElement): Promise<Page> {
  for (let i = 0; i < 100; i++) {
    await pause(200)
    const t = (frame.contentWindow as unknown as { trial?: Omit<Page, 'frame'> } | null)?.trial
    if (t?.db.isOpen() && t.db.cloud.currentUser.value.isLoggedIn) return { frame, ...t }
  }
  throw new Error("the app didn't open")
}
async function eventually(ok: () => Promise<boolean>, limit: number): Promise<number> {
  const start = performance.now()
  while (performance.now() - start < limit) {
    if (await ok()) return performance.now() - start
    await pause(100)
  }
  return Infinity
}
const seconds = (ms: number) => (ms === Infinity ? 'never' : `${(ms / 1000).toFixed(1)} s`)

export async function airplaneTest(report: (r: Result) => void, options: { fixes: boolean; idleMinutes?: number; people?: [string, string] }): Promise<void> {
  const [first, second] = options.people ?? ['alice', 'bob']
  const label = options.fixes ? 'with the fixes' : 'add-on as it comes'
  const extra = options.fixes ? '' : '&nofix'
  const alice = await page(first, extra)
  let bob = await page(second, extra)
  const workoutId = await startWorkout(alice.db, 'alice')
  await invite(alice.db, workoutId, `${second}@demo.local`)
  const sub = bob.db.cloud.invites.subscribe((l) => void l.find((i) => i.realmId === realmOf(workoutId) && !i.accepted)?.accept())
  await eventually(async () => (await bob.db.workouts.get(workoutId)) !== undefined, 20_000)
  sub.unsubscribe()
  await pause(2000)
  const log = (p: Page, slot: string, by: string, reps = 5) => logSet(p.db, { workoutId, slot, weight: 100, reps, by, at: Date.now() })
  const has = (p: Page, slot: string) => async () => (await p.db.logs.where({ workoutId }).filter((l) => l.slot === slot).count()) === 1

  if (options.idleMinutes) {
    await pause(options.idleMinutes * 60_000)
    const live = alice.db.cloud.webSocketStatus.value
    await log(bob, 'idle', 'bob')
    const ms = await eventually(has(alice, 'idle'), 30_000)
    report({ name: `Untouched for ${options.idleMinutes} min, ${label}`, pass: ms < 2000, detail: `connection "${live}", a set arrived in ${seconds(ms)}` })
  } else {
    // One phone loses signal, logs a whole workout, and is closed and reopened before it's back.
    bob.airplane(true)
    for (let i = 0; i < 40; i++) await log(bob, `basement/${i}`, 'bob', (i % 9) + 1)
    await log(alice, 'meanwhile', 'alice')
    const held = await waiting(bob.db)
    bob.frame.contentWindow!.sessionStorage.setItem('airplane', '1')
    bob.frame.contentWindow!.location.reload()
    await pause(1000)
    bob = await opened(bob.frame)
    await log(bob, 'basement/40', 'bob', 5)
    await pause(8000)
    const kept = await waiting(bob.db)
    const mine = () => alice.db.logs.where({ workoutId }).filter((l) => l.slot.startsWith('basement/')).toArray()
    const early = (await mine()).length
    bob.frame.contentWindow!.sessionStorage.removeItem('airplane')
    bob.airplane(false)
    const [out, back] = await Promise.all([eventually(async () => (await mine()).length === 41, 100_000), eventually(has(bob, 'meanwhile'), 100_000)])
    const rows = await mine()
    const right = rows.length === 41 && rows.every((l) => l.reps === (Number(l.slot.split('/')[1]) % 9) + 1)
    report({
      name: `2. A whole workout with no signal, ${label}`,
      pass: held === 40 && kept === 41 && early === 0 && right,
      detail: `${held} waiting, ${kept} after closing and reopening, ${early} sent early, ${rows.length} arrived ${seconds(out)} after signal; what it missed came in ${seconds(back)}`,
    })
    await pause(1000)
    await log(alice, 'after', 'alice')
    const again = await eventually(has(bob, 'after'), 100_000)
    report({ name: `Live again afterwards, ${label}`, pass: again < 2000, detail: `next set in ${again === Infinity ? 'more than 100 s' : seconds(again)}` })
  }
  alice.frame.remove()
  bob.frame.remove()
}

/** A new phone downloading years of training, and what logging costs on top of it. */
export async function bulk(report: (r: Result) => void): Promise<void> {
  const rows = 14_000
  const a = await phone('dave', '-bulk1', OFFLINE)
  await a.logs.bulkAdd(
    Array.from({ length: rows }, (_, i) => ({ workoutId: 'bulk', slot: `s/${i}`, weight: 100 + (i % 40) * 5, reps: (i % 9) + 1, by: 'Dave', at: 1.7e12 + i * 1000 })),
  )
  let start = performance.now()
  await a.cloud.sync()
  const up = performance.now() - start
  const b = await phone('dave', '-bulk2', OFFLINE)
  start = performance.now()
  await b.cloud.sync({ purpose: 'pull', wait: true })
  const down = performance.now() - start
  const count = await b.logs.where({ workoutId: 'bulk' }).count()
  report({ name: `Two years of sets (${rows.toLocaleString()})`, pass: count >= rows, detail: `up in ${(up / 1000).toFixed(1)} s, down to a new phone in ${(down / 1000).toFixed(1)} s, ${count} there` })
  a.close()
  b.close()
}

export async function cleanUp(): Promise<void> {
  for (const n of names) await indexedDB.deleteDatabase(n)
}
