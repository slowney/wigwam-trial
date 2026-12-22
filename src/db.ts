import Dexie, { type Table } from 'dexie'
import dexieCloud, { getTiedRealmId, type DexieCloudOptions } from 'dexie-cloud-addon'

/** Not a secret: any web app has to say where its database is. */
export const DATABASE_URL = 'https://zfzq5jbed.dexie.cloud'

interface Shared {
  realmId?: string
  owner?: string
}
export interface Workout extends Shared {
  id: string
  name: string
  startedAt: number
}
/** Someone training in a workout. The id is worked out from both, so joining twice is one row. */
export interface Lifter extends Shared {
  id: string
  workoutId: string
  userId: string
  name: string
}
/** One press of ✓. Never changed or replaced, so two phones can't overwrite each other. */
export interface Log extends Shared {
  id: string
  workoutId: string
  /** Which set this is: lifter, lift and number. */
  slot: string
  weight: number
  reps: number
  by: string
  at: number
}
/** "I've got it", from another phone, so the first one can time the trip. */
export interface Ack extends Shared {
  id: string
  workoutId: string
  logId: string
  by: string
}
/** The Start Week question: the same id made on two phones. */
export interface Week extends Shared {
  id: string
  type?: string
  raise?: number
  from?: string
}
export interface Note extends Shared {
  id: string
  text: string
}

export class TrialDb extends Dexie {
  workouts!: Table<Workout, string, Omit<Workout, 'id'>>
  lifters!: Table<Lifter, string>
  logs!: Table<Log, string, Omit<Log, 'id'>>
  acks!: Table<Ack, string>
  weeks!: Table<Week, string>
  notes!: Table<Note, string, Omit<Note, 'id'>>

  constructor(name: string, options: Partial<DexieCloudOptions> = {}) {
    super(name, { addons: [dexieCloud] })
    this.version(1).stores({
      workouts: '@id',
      lifters: 'id, workoutId',
      logs: '@id, workoutId',
      acks: 'id, workoutId, logId',
      weeks: 'id',
      notes: '@id',
      realms: '@realmId',
      members: '@id, realmId',
    })
    this.cloud.configure({ databaseUrl: DATABASE_URL, requireAuth: false, socialAuth: false, nameSuffix: false, ...options })
  }
}

/** What someone who joins may do: add their own, but not change what others logged. */
const JOINED = { add: ['lifters', 'logs', 'acks'] }

export const realmOf = (workoutId: string) => getTiedRealmId(workoutId)

export async function startWorkout(db: TrialDb, name: string): Promise<string> {
  const me = db.cloud.currentUserId
  return db.transaction('rw', [db.workouts, db.lifters, db.realms, db.members], async () => {
    const id = await db.workouts.add({ name: 'Garage workout', startedAt: Date.now() })
    const realmId = realmOf(id)
    await db.realms.put({ realmId, name: 'Garage workout', represents: 'a workout' })
    // The owner can write to it, but only sees it as a member.
    await db.members.add({ realmId, userId: me, name, invite: false, permissions: { manage: '*' } })
    await db.workouts.update(id, { realmId })
    await db.lifters.put({ id: `${id}/${me}`, workoutId: id, userId: me, name, realmId })
    return id
  })
}

export async function invite(db: TrialDb, workoutId: string, email: string): Promise<void> {
  await db.members.add({ realmId: realmOf(workoutId), email, name: email.split('@')[0]!, invite: true, permissions: JOINED })
}

export async function joinWorkout(db: TrialDb, workoutId: string, name: string): Promise<void> {
  const me = db.cloud.currentUserId
  await db.lifters.put({ id: `${workoutId}/${me}`, workoutId, userId: me, name, realmId: realmOf(workoutId) })
}

export const logSet = (db: TrialDb, log: Omit<Log, 'id' | 'realmId' | 'owner'>) =>
  db.logs.add({ ...log, realmId: realmOf(log.workoutId) })

/**
 * One result per set, with any others kept. The later press shows; a tie goes
 * to the id, so every phone picks the same one whatever order they arrived in.
 */
export function bySlot(logs: readonly Log[]): Map<string, { shown: Log; others: Log[] }> {
  const slots = new Map<string, Log[]>()
  for (const log of logs) slots.set(log.slot, [...(slots.get(log.slot) ?? []), log])
  return new Map(
    [...slots].map(([slot, list]) => {
      const [shown, ...others] = list.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
      return [slot, { shown: shown!, others }]
    }),
  )
}

/** Changes saved on this phone that the server hasn't confirmed yet. */
export async function waiting(db: TrialDb): Promise<number> {
  const names = ['workouts', 'lifters', 'logs', 'notes', 'realms', 'members'].map((t) => `$${t}_mutations`)
  const counts = await Promise.all(names.map((n) => db.table(n).toArray()))
  return counts.flat().reduce((sum: number, m: { keys?: unknown[] }) => sum + (m.keys?.length ?? 1), 0)
}
