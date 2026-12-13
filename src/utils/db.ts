import type { ConversationState, Session, Thread, UsageRecord } from '../types'

// IndexedDB storage. Sessions and threads are stored one record each, so a change
// writes only the threads it touched instead of re-serialising everything.
// The API key and small UI preferences stay in localStorage.

const DB_NAME = 'sprout'
const DB_VERSION = 1
const LEGACY_KEY = 'sprout'

type StoreName = 'sessions' | 'threads' | 'meta' | 'metrics'

interface ActiveMeta {
  key: 'active'
  activeSessionId: string
  activeThreadId: string
}

let dbPromise: Promise<IDBDatabase> | null = null

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        db.createObjectStore('sessions', { keyPath: 'id' })
        db.createObjectStore('threads', { keyPath: 'id' })
        db.createObjectStore('meta', { keyPath: 'key' })
        db.createObjectStore('metrics', { keyPath: 'id' })
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
      req.onblocked = () => reject(new Error('Sprout is open in another tab with an older version. Close it and reload.'))
    })
  }
  return dbPromise
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

function getAll<T>(tx: IDBTransaction, store: StoreName): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const req = tx.objectStore(store).getAll()
    req.onsuccess = () => resolve(req.result as T[])
    req.onerror = () => reject(req.error)
  })
}

/** Old single-session localStorage format (before sessions existed). */
function migrateLegacyShape(parsed: Record<string, unknown>): ConversationState {
  if (parsed.sessions) return parsed as unknown as ConversationState
  const sessionId = 'session-legacy'
  const threads = Object.fromEntries(
    Object.entries(parsed.threads as Record<string, Thread>).map(([id, t]) => [id, { ...t, sessionId }]),
  )
  return {
    sessions: [{ id: sessionId, rootThreadId: parsed.rootThreadId as string, createdAt: Date.now() }],
    threads,
    activeSessionId: sessionId,
    activeThreadId: parsed.activeThreadId as string,
  }
}

/** Messages left mid-stream by a closed tab: keep partial text, drop empty placeholders. */
function sanitize(state: ConversationState): ConversationState {
  const threads: Record<string, Thread> = {}
  for (const [id, t] of Object.entries(state.threads)) {
    const needsFix = t.messages.some((m) => m.streaming)
    threads[id] = needsFix
      ? {
          ...t,
          messages: t.messages
            .filter((m) => !(m.streaming && !m.content.trim()))
            .map((m) => (m.streaming ? { ...m, streaming: false } : m)),
        }
      : t
  }
  const activeThreadId = threads[state.activeThreadId]
    ? state.activeThreadId
    : (state.sessions[0] && threads[state.sessions[0].rootThreadId]?.id) ?? state.activeThreadId
  return { ...state, threads, activeThreadId }
}

async function writeAll(state: ConversationState) {
  const db = await openDb()
  const tx = db.transaction(['sessions', 'threads', 'meta'], 'readwrite')
  for (const s of state.sessions) tx.objectStore('sessions').put(s)
  for (const t of Object.values(state.threads)) tx.objectStore('threads').put(t)
  tx.objectStore('meta').put({
    key: 'active',
    activeSessionId: state.activeSessionId,
    activeThreadId: state.activeThreadId,
  } satisfies ActiveMeta)
  await done(tx)
}

/**
 * Load saved conversations. On first run after the upgrade, moves data out of
 * localStorage (removing it only once IndexedDB has committed it).
 * Returns null when there is nothing saved yet.
 */
export async function loadState(): Promise<ConversationState | null> {
  // Pre-IndexedDB data still in localStorage means it hasn't been moved yet: merge it in
  // (ids are UUIDs, so it can't collide with anything already in IndexedDB)
  const legacy = localStorage.getItem(LEGACY_KEY)
  if (legacy) {
    try {
      await writeAll(sanitize(migrateLegacyShape(JSON.parse(legacy))))
      localStorage.removeItem(LEGACY_KEY)
    } catch (err) {
      console.error('Could not migrate conversations from localStorage', err)
    }
  }

  const db = await openDb()
  const tx = db.transaction(['sessions', 'threads', 'meta'], 'readonly')
  const [sessions, threads, metas] = await Promise.all([
    getAll<Session>(tx, 'sessions'),
    getAll<Thread>(tx, 'threads'),
    getAll<ActiveMeta>(tx, 'meta'),
  ])

  if (sessions.length > 0) {
    const meta = metas.find((m) => m.key === 'active')
    const byId = Object.fromEntries(threads.map((t) => [t.id, t]))
    const newest = [...sessions].sort((a, b) => b.createdAt - a.createdAt)[0]
    return sanitize({
      sessions: [...sessions].sort((a, b) => a.createdAt - b.createdAt),
      threads: byId,
      activeSessionId: meta?.activeSessionId ?? newest.id,
      activeThreadId: meta?.activeThreadId ?? newest.rootThreadId,
    })
  }
  return null
}

/** Write only what changed between two states. Relies on the reducer keeping unchanged threads by reference. */
export async function saveDiff(prev: ConversationState | null, next: ConversationState) {
  if (!prev) return writeAll(next)
  const db = await openDb()
  const tx = db.transaction(['sessions', 'threads', 'meta'], 'readwrite')

  if (prev.sessions !== next.sessions) {
    const prevSessions = new Map(prev.sessions.map((s) => [s.id, s]))
    for (const s of next.sessions) if (prevSessions.get(s.id) !== s) tx.objectStore('sessions').put(s)
    const nextIds = new Set(next.sessions.map((s) => s.id))
    for (const id of prevSessions.keys()) if (!nextIds.has(id)) tx.objectStore('sessions').delete(id)
  }

  if (prev.threads !== next.threads) {
    for (const [id, t] of Object.entries(next.threads)) {
      if (prev.threads[id] !== t) tx.objectStore('threads').put(t)
    }
    for (const id of Object.keys(prev.threads)) {
      if (!next.threads[id]) tx.objectStore('threads').delete(id)
    }
  }

  if (prev.activeSessionId !== next.activeSessionId || prev.activeThreadId !== next.activeThreadId) {
    tx.objectStore('meta').put({
      key: 'active',
      activeSessionId: next.activeSessionId,
      activeThreadId: next.activeThreadId,
    } satisfies ActiveMeta)
  }
  await done(tx)
}

/**
 * Ask the browser not to evict Sprout's data under storage pressure. Only in the
 * installed app: there browsers grant it silently, while in a Firefox tab it
 * would show a permission prompt.
 */
export async function requestPersistence() {
  const standalone =
    window.matchMedia?.('(display-mode: standalone)').matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  if (!standalone || !navigator.storage?.persist) return
  if (await navigator.storage.persisted()) return
  await navigator.storage.persist()
}

// ── Usage metrics (Developer panel) ─────────────────────────────────────────

export async function recordUsage(record: UsageRecord) {
  try {
    const db = await openDb()
    const tx = db.transaction('metrics', 'readwrite')
    tx.objectStore('metrics').put(record)
    await done(tx)
  } catch (err) {
    console.warn('Could not record usage', err)
  }
}

export async function listUsage(): Promise<UsageRecord[]> {
  const db = await openDb()
  const records = await getAll<UsageRecord>(db.transaction('metrics', 'readonly'), 'metrics')
  return records.sort((a, b) => a.ts - b.ts)
}

export async function clearUsage() {
  const db = await openDb()
  const tx = db.transaction('metrics', 'readwrite')
  tx.objectStore('metrics').clear()
  await done(tx)
}
