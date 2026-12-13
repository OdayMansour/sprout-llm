import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { useConversation, isEmptySession, lastActivity } from '../context/ConversationContext'
import { MODES, sessionMode } from '../utils/modes'
import type { DeletedSnapshot, Session, Thread } from '../types'
import {
  ChevronRightIcon,
  CloseIcon,
  ComposeIcon,
  DotsIcon,
  ForkIcon,
  GaugeIcon,
  KeyIcon,
  PencilIcon,
  SearchIcon,
  SidebarIcon,
  TrashIcon,
} from './icons'

interface SidebarProps {
  searchRef: RefObject<HTMLInputElement | null>
  // Called after the user opens a thread (closes the drawer on mobile)
  onNavigate: () => void
  onDeleted: (snapshot: DeletedSnapshot) => void
  onClose: () => void
  onOpenDev: () => void
  onChangeKey: () => void
}

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
export const MOD_KEY = isMac ? '⌘' : 'Ctrl+'

// ── Helpers ─────────────────────────────────────────────────────────────────

function dateGroup(ts: number, now: Date): string {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const day = 86_400_000
  if (ts >= startOfToday) return 'Today'
  if (ts >= startOfToday - day) return 'Yesterday'
  if (ts >= startOfToday - 6 * day) return 'Previous 7 days'
  if (ts >= startOfToday - 29 * day) return 'Previous 30 days'
  return new Date(ts).toLocaleDateString([], { month: 'long', year: 'numeric' })
}

export function sessionTitle(session: Session, threads: Record<string, Thread>): string {
  return threads[session.rootThreadId]?.title || 'New chat'
}

function threadLabel(thread: Thread): string {
  if (thread.parentThreadId === null) return 'Main thread'
  return thread.forkContext || thread.forkQuestion || 'Fork'
}

/** Questions asked in this thread itself (not inherited from the parent). */
function ownQuestionCount(thread: Thread, threads: Record<string, Thread>): number {
  const parent = thread.parentThreadId ? threads[thread.parentThreadId] : undefined
  const inherited = new Set(parent?.messages.map((m) => m.id))
  return thread.messages.filter((m) => m.role === 'user' && !inherited.has(m.id)).length
}

function childrenOf(threadId: string, threads: Thread[]): Thread[] {
  return threads.filter((t) => t.parentThreadId === threadId).sort((a, b) => a.createdAt - b.createdAt)
}

// ── Row menu ────────────────────────────────────────────────────────────────

interface MenuItem {
  label: string
  icon: ReactNode
  danger?: boolean
  onSelect: () => void
}

function RowMenu({ items, label, visible }: { items: MenuItem[]; label: string; visible: boolean }) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!pos) return
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      if (e.target instanceof Node && (menuRef.current?.contains(e.target) || buttonRef.current?.contains(e.target))) return
      setPos(null)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('touchstart', close)
    document.addEventListener('keydown', close)
    window.addEventListener('resize', close)
    document.addEventListener('scroll', close, true)
    menuRef.current?.querySelector('button')?.focus()
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('touchstart', close)
      document.removeEventListener('keydown', close)
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', close, true)
    }
  }, [pos])

  function toggle(e: React.MouseEvent) {
    e.stopPropagation()
    if (pos) return setPos(null)
    const r = buttonRef.current!.getBoundingClientRect()
    const width = 168
    const height = items.length * 36 + 8
    setPos({
      left: Math.min(r.right - width, window.innerWidth - width - 8),
      top: r.bottom + 4 + height > window.innerHeight ? r.top - height - 4 : r.bottom + 4,
    })
  }

  return (
    <>
      <button
        ref={buttonRef}
        onClick={toggle}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!pos}
        className={`flex-shrink-0 grid place-items-center w-7 h-7 rounded-md text-gray-500 hover:text-gray-200 hover:bg-gray-700/60 transition-opacity focus-visible:opacity-100 pointer-coarse:opacity-100 ${
          visible || pos ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
        }`}
      >
        <DotsIcon />
      </button>
      {pos && (
        <div
          ref={menuRef}
          role="menu"
          className="fixed z-50 w-[168px] p-1 rounded-lg border border-gray-700 bg-gray-950 shadow-xl"
          style={{ top: pos.top, left: pos.left }}
        >
          {items.map((item) => (
            <button
              key={item.label}
              role="menuitem"
              onClick={(e) => {
                e.stopPropagation()
                setPos(null)
                item.onSelect()
              }}
              className={`w-full flex items-center gap-2.5 px-2.5 h-9 rounded-md text-sm text-left hover:bg-gray-900 focus:bg-gray-900 focus:outline-none ${
                item.danger ? 'text-red-700' : 'text-gray-200'
              }`}
            >
              {item.icon}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </>
  )
}

// ── Fork tree ───────────────────────────────────────────────────────────────

interface ThreadNodeProps {
  thread: Thread
  depth: number
  sessionThreads: Thread[]
  onOpen: (threadId: string) => void
  onDelete: (threadId: string) => void
}

function ThreadNode({ thread, depth, sessionThreads, onOpen, onDelete }: ThreadNodeProps) {
  const { state } = useConversation()
  const isActive = state.activeThreadId === thread.id
  const isRoot = thread.parentThreadId === null
  const kids = childrenOf(thread.id, sessionThreads)
  const count = ownQuestionCount(thread, state.threads)
  const label = threadLabel(thread)

  return (
    <li>
      <div
        className={`group relative flex items-center gap-1 rounded-md pr-0.5 transition-colors ${
          isActive ? 'bg-gray-950 text-gray-100 shadow-sm' : 'text-gray-400 hover:text-gray-200 hover:bg-gray-800/70'
        }`}
        style={{ paddingLeft: 8 + depth * 14 }}
      >
        <button
          onClick={() => onOpen(thread.id)}
          aria-current={isActive ? 'page' : undefined}
          title={label}
          className="flex-1 min-w-0 flex items-center gap-2 h-8 pointer-coarse:h-10 text-left text-[13px]"
        >
          {isRoot ? (
            <span className="w-3 h-3 flex-shrink-0 rounded-full border-2 border-current opacity-50" />
          ) : (
            <ForkIcon className="flex-shrink-0 text-amber-600" />
          )}
          <span className={`truncate ${isRoot ? '' : 'italic'}`}>{label}</span>
          {count > 0 && <span className="ml-auto pl-1 text-[11px] tabular-nums text-gray-500">{count}</span>}
        </button>
        {!isRoot && (
          <RowMenu
            label={`Actions for fork "${label}"`}
            visible={isActive}
            items={[{ label: 'Delete fork', icon: <TrashIcon />, danger: true, onSelect: () => onDelete(thread.id) }]}
          />
        )}
      </div>
      {kids.length > 0 && (
        <ul className="relative">
          <span
            className="absolute top-0 bottom-2 w-px bg-gray-700"
            style={{ left: 13 + depth * 14 }}
            aria-hidden="true"
          />
          {kids.map((child) => (
            <ThreadNode
              key={child.id}
              thread={child}
              depth={depth + 1}
              sessionThreads={sessionThreads}
              onOpen={onOpen}
              onDelete={onDelete}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

// ── Session row ─────────────────────────────────────────────────────────────

interface SessionRowProps {
  session: Session
  sessionThreads: Thread[]
  expanded: boolean
  onToggle: () => void
  onOpenSession: () => void
  onOpenThread: (threadId: string) => void
  onDeleteSession: () => void
  onDeleteThread: (threadId: string) => void
}

function SessionRow({
  session,
  sessionThreads,
  expanded,
  onToggle,
  onOpenSession,
  onOpenThread,
  onDeleteSession,
  onDeleteThread,
}: SessionRowProps) {
  const { state, renameSession } = useConversation()
  const [renaming, setRenaming] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const isActive = state.activeSessionId === session.id
  const title = sessionTitle(session, state.threads)
  const forkCount = sessionThreads.length - 1
  const root = state.threads[session.rootThreadId]

  useEffect(() => {
    if (renaming) inputRef.current?.select()
  }, [renaming])

  function commitRename(value: string) {
    renameSession(session.id, value)
    setRenaming(false)
  }

  const meta = [MODES[sessionMode(session)].label, forkCount > 0 ? `${forkCount} fork${forkCount === 1 ? '' : 's'}` : null]
    .filter(Boolean)
    .join(' · ')

  return (
    <li>
      <div
        className={`group flex items-center gap-0.5 rounded-lg pr-1 transition-colors ${
          // With its fork tree open, the active thread row carries the highlight instead
          isActive && !(expanded && forkCount > 0) ? 'bg-gray-950 shadow-sm' : 'hover:bg-gray-800/70'
        }`}
      >
        {forkCount > 0 ? (
          <button
            onClick={onToggle}
            aria-label={expanded ? 'Hide forks' : 'Show forks'}
            aria-expanded={expanded}
            className="flex-shrink-0 grid place-items-center w-6 h-10 text-gray-500 hover:text-gray-200"
          >
            <ChevronRightIcon className={`transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`} />
          </button>
        ) : (
          <span className="w-6 flex-shrink-0" />
        )}

        {renaming ? (
          <input
            ref={inputRef}
            defaultValue={root?.title ?? ''}
            placeholder="Conversation name"
            aria-label="Rename conversation"
            onBlur={(e) => commitRename(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') commitRename(e.currentTarget.value)
              if (e.key === 'Escape') setRenaming(false)
            }}
            className="flex-1 min-w-0 my-1.5 px-2 py-1 rounded-md border border-amber-600 bg-gray-950 text-sm text-gray-100 focus:outline-none"
          />
        ) : (
          <button
            onClick={onOpenSession}
            aria-current={isActive ? 'true' : undefined}
            className="flex-1 min-w-0 text-left py-1.5 pointer-coarse:py-2.5"
          >
            <div className={`truncate text-sm ${isActive ? 'text-gray-100 font-medium' : 'text-gray-300'}`}>{title}</div>
            <div className="truncate text-[11px] text-gray-500">{meta}</div>
          </button>
        )}

        {!renaming && (
          <RowMenu
            label={`Actions for "${title}"`}
            visible={isActive}
            items={[
              { label: 'Rename', icon: <PencilIcon />, onSelect: () => setRenaming(true) },
              { label: 'Delete', icon: <TrashIcon />, danger: true, onSelect: onDeleteSession },
            ]}
          />
        )}
      </div>

      {expanded && forkCount > 0 && root && (
        <ul className="mt-0.5 mb-1.5 ml-3">
          <ThreadNode
            thread={root}
            depth={0}
            sessionThreads={sessionThreads}
            onOpen={onOpenThread}
            onDelete={onDeleteThread}
          />
        </ul>
      )}
    </li>
  )
}

// ── Sidebar ─────────────────────────────────────────────────────────────────

export function Sidebar({ searchRef, onNavigate, onDeleted, onClose, onOpenDev, onChangeKey }: SidebarProps) {
  const { state, newSession, openSession, setActiveThread, deleteSession, deleteThread } = useConversation()
  const [query, setQuery] = useState('')
  // Explicit expand/collapse choices; the active session follows `expandedDefault`
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const [confirmKey, setConfirmKey] = useState(false)
  const confirmKeyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (confirmKeyTimer.current) clearTimeout(confirmKeyTimer.current) }, [])

  const threadsBySession = useMemo(() => {
    const map = new Map<string, Thread[]>()
    for (const t of Object.values(state.threads)) {
      const list = map.get(t.sessionId)
      if (list) list.push(t)
      else map.set(t.sessionId, [t])
    }
    return map
  }, [state.threads])

  // Lower-cased searchable text per session: title, fork passages, questions asked
  const searchText = useMemo(() => {
    const map = new Map<string, string>()
    for (const s of state.sessions) {
      const parts = [sessionTitle(s, state.threads)]
      for (const t of threadsBySession.get(s.id) ?? []) {
        if (t.forkContext) parts.push(t.forkContext)
        for (const m of t.messages) if (m.role === 'user') parts.push(m.content)
      }
      map.set(s.id, parts.join('\n').toLowerCase())
    }
    return map
  }, [state.sessions, state.threads, threadsBySession])

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    const visible = state.sessions
      // The empty "New chat" placeholder only shows while it's open
      .filter((s) => s.id === state.activeSessionId || !isEmptySession(s, state.threads))
      .filter((s) => !q || searchText.get(s.id)?.includes(q))
      .sort((a, b) => lastActivity(b) - lastActivity(a))
    const now = new Date()
    const out: { label: string; sessions: Session[] }[] = []
    for (const s of visible) {
      const label = dateGroup(lastActivity(s), now)
      const last = out[out.length - 1]
      if (last?.label === label) last.sessions.push(s)
      else out.push({ label, sessions: [s] })
    }
    return out
  }, [state.sessions, state.threads, state.activeSessionId, query, searchText])

  function isExpanded(sessionId: string) {
    if (query.trim()) return false
    return toggled[sessionId] ?? sessionId === state.activeSessionId
  }

  function handleNew() {
    newSession()
    setQuery('')
    onNavigate()
  }

  function handleChangeKey() {
    if (!confirmKey) {
      setConfirmKey(true)
      confirmKeyTimer.current = setTimeout(() => setConfirmKey(false), 3000)
      return
    }
    if (confirmKeyTimer.current) clearTimeout(confirmKeyTimer.current)
    onChangeKey()
  }

  const total = groups.reduce((n, g) => n + g.sessions.length, 0)

  return (
    <nav aria-label="Conversations" className="flex flex-col h-full w-full bg-gray-900 border-r border-gray-700/60">
      {/* Brand + close */}
      <div className="flex items-center justify-between h-12 pl-4 pr-2 flex-shrink-0">
        <span className="font-serif text-[17px] font-semibold text-gray-200 tracking-tight">Sprout</span>
        <button
          onClick={onClose}
          aria-label="Close sidebar"
          title="Close sidebar"
          className="grid place-items-center w-8 h-8 rounded-md text-gray-500 hover:text-gray-200 hover:bg-gray-800"
        >
          <span className="md:hidden"><CloseIcon size={16} /></span>
          <span className="hidden md:inline"><SidebarIcon /></span>
        </button>
      </div>

      {/* New chat + search */}
      <div className="px-2.5 pb-2 space-y-2 flex-shrink-0">
        <button
          onClick={handleNew}
          className="w-full flex items-center gap-2.5 h-9 pointer-coarse:h-11 px-3 rounded-lg bg-gray-950 border border-gray-700/70 text-sm font-medium text-gray-200 shadow-sm hover:border-gray-600 transition-colors"
        >
          <ComposeIcon size={14} className="text-amber-700" />
          New chat
          <kbd className="ml-auto hidden md:inline text-[10px] font-sans text-gray-500">{MOD_KEY}⇧O</kbd>
        </button>
        <label className="flex items-center gap-2 h-9 pointer-coarse:h-11 px-3 rounded-lg bg-gray-800/60 text-gray-500 focus-within:bg-gray-950 focus-within:ring-1 focus-within:ring-gray-600 transition-colors">
          <SearchIcon />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setQuery('')
                e.currentTarget.blur()
              }
            }}
            placeholder="Search"
            aria-label="Search conversations"
            className="flex-1 min-w-0 bg-transparent text-sm text-gray-200 placeholder-gray-500 focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {query ? (
            <button onClick={() => setQuery('')} aria-label="Clear search" className="text-gray-500 hover:text-gray-200">
              <CloseIcon size={12} />
            </button>
          ) : (
            <kbd className="hidden md:inline text-[10px] font-sans">{MOD_KEY}K</kbd>
          )}
        </label>
      </div>

      {/* Conversation list */}
      <div className="flex-1 overflow-y-auto overscroll-contain px-2 pb-3">
        {total === 0 && (
          <p className="px-3 py-6 text-center text-xs text-gray-500">
            {query ? 'No conversations match.' : 'No conversations yet.'}
          </p>
        )}
        {groups.map((group) => (
          <section key={group.label} className="mt-3 first:mt-1">
            <h3 className="px-2.5 pb-1 text-[11px] font-medium text-gray-500">{group.label}</h3>
            <ul className="space-y-0.5">
              {group.sessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  sessionThreads={threadsBySession.get(session.id) ?? []}
                  expanded={isExpanded(session.id)}
                  onToggle={() => setToggled((t) => ({ ...t, [session.id]: !isExpanded(session.id) }))}
                  onOpenSession={() => {
                    openSession(session.id)
                    onNavigate()
                  }}
                  onOpenThread={(threadId) => {
                    setActiveThread(threadId)
                    onNavigate()
                  }}
                  onDeleteSession={() => {
                    const snapshot = deleteSession(session.id)
                    if (snapshot) onDeleted(snapshot)
                  }}
                  onDeleteThread={(threadId) => {
                    const snapshot = deleteThread(threadId)
                    if (snapshot) onDeleted(snapshot)
                  }}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>

      {/* Footer */}
      <div
        className="flex items-center gap-1 px-2 py-2 border-t border-gray-700/60 flex-shrink-0"
        style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))' }}
      >
        <button
          onClick={handleChangeKey}
          title={confirmKey ? 'Click again: your saved key will be removed from this browser' : 'Change API key'}
          className={`flex items-center gap-1.5 h-8 px-2 rounded-md text-xs transition-colors ${
            confirmKey ? 'text-red-700 bg-red-500/10' : 'text-gray-500 hover:text-gray-200 hover:bg-gray-800'
          }`}
        >
          <KeyIcon />
          {confirmKey ? 'Remove key?' : 'API key'}
        </button>
        <button
          onClick={onOpenDev}
          title="Developer: API usage and caching"
          className="ml-auto flex items-center gap-1.5 h-8 px-2 rounded-md text-xs text-gray-500 hover:text-gray-200 hover:bg-gray-800 transition-colors"
        >
          <GaugeIcon />
          Developer
        </button>
      </div>
    </nav>
  )
}
