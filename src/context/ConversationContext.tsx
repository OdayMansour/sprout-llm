import { createContext, useContext, useReducer, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { v4 as uuid } from 'uuid'
import type { ConversationState, Session, Thread, Message, ForkMark, ForkSuggestion, TokenUsage, ResponseMode, DeletedSnapshot, ThinkingSummary } from '../types'
import { loadState, saveDiff, requestPersistence } from '../utils/db'
import { lastUsedMode } from '../utils/modes'

function createSessionAndRoot(): { session: Session; rootThread: Thread } {
  const sessionId = uuid()
  const rootThreadId = uuid()
  const session: Session = { id: sessionId, rootThreadId, createdAt: Date.now(), mode: lastUsedMode() }
  const rootThread: Thread = {
    id: rootThreadId,
    sessionId,
    parentThreadId: null,
    parentForkMarkId: null,
    parentMessageId: null,
    forkContext: null,
    forkQuestion: null,
    messages: [],
    createdAt: Date.now(),
  }
  return { session, rootThread }
}

function patchSession(state: ConversationState, sessionId: string, patch: Partial<Session>): Session[] {
  return state.sessions.map((s) => (s.id === sessionId ? { ...s, ...patch } : s))
}

export function lastActivity(session: Session): number {
  return session.updatedAt ?? session.createdAt
}

/** A session nobody has written in yet (the "New chat" placeholder). */
export function isEmptySession(session: Session, threads: Record<string, Thread>): boolean {
  return (threads[session.rootThreadId]?.messages.length ?? 0) === 0
}

/** BFS to collect a thread ID and all its descendant thread IDs. */
function getDescendantIds(threadId: string, threads: Record<string, Thread>): Set<string> {
  const result = new Set<string>()
  const queue = [threadId]
  while (queue.length > 0) {
    const id = queue.shift()!
    result.add(id)
    for (const t of Object.values(threads)) {
      if (t.parentThreadId === id) queue.push(t.id)
    }
  }
  return result
}

function freshState(): ConversationState {
  const { session, rootThread } = createSessionAndRoot()
  return {
    sessions: [session],
    threads: { [rootThread.id]: rootThread },
    activeSessionId: session.id,
    activeThreadId: rootThread.id,
  }
}

type Action =
  | { type: 'SET_ACTIVE_THREAD'; threadId: string }
  | { type: 'ADD_MESSAGE'; threadId: string; message: Message }
  | { type: 'APPEND_STREAM'; threadId: string; messageId: string; chunk: string }
  | {
      type: 'FINISH_STREAM'
      threadId: string
      messageId: string
      tokenUsage?: TokenUsage
      cleanContent?: string
      suggestions?: ForkSuggestion[]
      thinking?: ThinkingSummary
    }
  | { type: 'REMOVE_MESSAGE'; threadId: string; messageId: string }
  | {
      type: 'CREATE_FORK'
      parentThreadId: string
      parentMessageId: string
      forkMark: ForkMark
      newThread: Thread
    }
  | { type: 'NEW_SESSION'; session: Session; rootThread: Thread }
  | { type: 'SET_SESSION_MODE'; sessionId: string; mode: ResponseMode }
  | { type: 'SET_THREAD_TITLE'; threadId: string; title: string }
  | { type: 'DELETE_THREAD'; threadId: string }
  | { type: 'DELETE_SESSION'; sessionId: string }
  | { type: 'RESTORE'; snapshot: DeletedSnapshot }
  | { type: 'PRUNE_EMPTY_SESSIONS' }

function reducer(state: ConversationState, action: Action): ConversationState {
  switch (action.type) {
    case 'SET_ACTIVE_THREAD': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      const session = state.sessions.find((s) => s.id === thread.sessionId)
      return {
        ...state,
        activeThreadId: action.threadId,
        activeSessionId: thread.sessionId,
        sessions:
          session && session.lastThreadId !== action.threadId
            ? patchSession(state, thread.sessionId, { lastThreadId: action.threadId })
            : state.sessions,
      }
    }

    case 'ADD_MESSAGE': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      return {
        ...state,
        sessions:
          action.message.role === 'user'
            ? patchSession(state, thread.sessionId, { updatedAt: Date.now() })
            : state.sessions,
        threads: {
          ...state.threads,
          [action.threadId]: {
            ...thread,
            messages: [...thread.messages, action.message],
          },
        },
      }
    }

    case 'APPEND_STREAM': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      return {
        ...state,
        threads: {
          ...state.threads,
          [action.threadId]: {
            ...thread,
            messages: thread.messages.map((m) =>
              m.id === action.messageId
                ? { ...m, content: m.content + action.chunk }
                : m,
            ),
          },
        },
      }
    }

    case 'FINISH_STREAM': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      return {
        ...state,
        threads: {
          ...state.threads,
          [action.threadId]: {
            ...thread,
            messages: thread.messages.map((m) =>
              m.id === action.messageId
                ? {
                    ...m,
                    streaming: false,
                    ...(action.cleanContent !== undefined ? { content: action.cleanContent } : {}),
                    ...(action.suggestions !== undefined ? { suggestions: action.suggestions } : {}),
                    ...(action.tokenUsage ? { tokenUsage: action.tokenUsage } : {}),
                    ...(action.thinking ? { thinking: action.thinking } : {}),
                  }
                : m,
            ),
          },
        },
      }
    }

    case 'REMOVE_MESSAGE': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      return {
        ...state,
        threads: {
          ...state.threads,
          [action.threadId]: {
            ...thread,
            messages: thread.messages.filter((m) => m.id !== action.messageId),
          },
        },
      }
    }

    case 'CREATE_FORK': {
      // Add fork mark to the parent message
      const parentThread = state.threads[action.parentThreadId]
      if (!parentThread) return state
      const updatedParentThread: Thread = {
        ...parentThread,
        messages: parentThread.messages.map((m) =>
          m.id === action.parentMessageId
            ? { ...m, forks: [...m.forks, action.forkMark] }
            : m,
        ),
      }
      return {
        ...state,
        activeThreadId: action.newThread.id,
        activeSessionId: action.newThread.sessionId,
        sessions: patchSession(state, action.newThread.sessionId, { lastThreadId: action.newThread.id }),
        threads: {
          ...state.threads,
          [action.parentThreadId]: updatedParentThread,
          [action.newThread.id]: action.newThread,
        },
      }
    }

    case 'SET_THREAD_TITLE': {
      const thread = state.threads[action.threadId]
      if (!thread) return state
      return {
        ...state,
        threads: {
          ...state.threads,
          [action.threadId]: { ...thread, title: action.title },
        },
      }
    }

    case 'NEW_SESSION': {
      return {
        ...state,
        sessions: [...state.sessions, action.session],
        threads: {
          ...state.threads,
          [action.rootThread.id]: action.rootThread,
        },
        activeSessionId: action.session.id,
        activeThreadId: action.rootThread.id,
      }
    }

    case 'SET_SESSION_MODE': {
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === action.sessionId ? { ...s, mode: action.mode } : s,
        ),
      }
    }

    case 'RESTORE': {
      const { snapshot } = action
      const threads = { ...state.threads }
      for (const t of snapshot.threads) threads[t.id] = t
      if (snapshot.forkMark) {
        const { parentThreadId, messageId, mark } = snapshot.forkMark
        const parent = threads[parentThreadId]
        if (parent) {
          threads[parentThreadId] = {
            ...parent,
            messages: parent.messages.map((m) =>
              m.id === messageId && !m.forks.some((f) => f.id === mark.id)
                ? { ...m, forks: [...m.forks, mark] }
                : m,
            ),
          }
        }
      }
      const known = new Set(state.sessions.map((s) => s.id))
      const target = threads[snapshot.activeThreadId]
      return {
        ...state,
        sessions: [...state.sessions, ...snapshot.sessions.filter((s) => !known.has(s.id))],
        threads,
        ...(target ? { activeThreadId: target.id, activeSessionId: target.sessionId } : {}),
      }
    }

    case 'PRUNE_EMPTY_SESSIONS': {
      const empty = new Set(
        state.sessions
          .filter((s) => s.id !== state.activeSessionId && isEmptySession(s, state.threads))
          .map((s) => s.id),
      )
      if (empty.size === 0) return state
      return {
        ...state,
        sessions: state.sessions.filter((s) => !empty.has(s.id)),
        threads: Object.fromEntries(Object.entries(state.threads).filter(([, t]) => !empty.has(t.sessionId))),
      }
    }

    case 'DELETE_THREAD': {
      const thread = state.threads[action.threadId]
      // Only non-root threads can be deleted individually
      if (!thread || thread.parentThreadId === null) return state

      const toDelete = getDescendantIds(action.threadId, state.threads)

      const newThreads: Record<string, Thread> = {}
      for (const [id, t] of Object.entries(state.threads)) {
        if (toDelete.has(id)) continue
        // Strip the fork mark that pointed to the deleted thread from the parent
        if (id === thread.parentThreadId) {
          newThreads[id] = {
            ...t,
            messages: t.messages.map((m) => ({
              ...m,
              forks: m.forks.filter((f) => f.id !== thread.parentForkMarkId),
            })),
          }
        } else {
          newThreads[id] = t
        }
      }

      const wasActive = toDelete.has(state.activeThreadId)
      return {
        ...state,
        threads: newThreads,
        activeThreadId: wasActive ? thread.parentThreadId : state.activeThreadId,
        activeSessionId: wasActive ? thread.sessionId : state.activeSessionId,
      }
    }

    case 'DELETE_SESSION': {
      const newSessions = state.sessions.filter((s) => s.id !== action.sessionId)
      const newThreads = Object.fromEntries(
        Object.entries(state.threads).filter(([, t]) => t.sessionId !== action.sessionId),
      )

      // Deleting a non-active session — simple removal
      if (state.activeSessionId !== action.sessionId) {
        return { ...state, sessions: newSessions, threads: newThreads }
      }

      // Deleting the active session — switch to most recent remaining session
      if (newSessions.length > 0) {
        const next = [...newSessions].sort((a, b) => lastActivity(b) - lastActivity(a))[0]
        return {
          ...state,
          sessions: newSessions,
          threads: newThreads,
          activeSessionId: next.id,
          activeThreadId: newThreads[next.rootThreadId].id,
        }
      }

      // Last session deleted — spin up a fresh empty one
      const { session: fresh, rootThread: freshRoot } = createSessionAndRoot()
      return {
        sessions: [fresh],
        threads: { [freshRoot.id]: freshRoot },
        activeSessionId: fresh.id,
        activeThreadId: freshRoot.id,
      }
    }
  }
}

interface ConversationContextValue {
  state: ConversationState
  activeThread: Thread
  setActiveThread: (threadId: string) => void
  activeSession: Session | undefined
  addUserMessage: (threadId: string, content: string, passage?: string) => Message
  addAssistantMessage: (threadId: string) => Message
  appendStream: (threadId: string, messageId: string, chunk: string) => void
  finishStream: (threadId: string, messageId: string, tokenUsage?: TokenUsage, cleanContent?: string, suggestions?: ForkSuggestion[], thinking?: ThinkingSummary) => void
  removeMessage: (threadId: string, messageId: string) => void
  createFork: (
    parentThreadId: string,
    parentMessageId: string,
    selectedText: string,
    startOffset: number,
    endOffset: number,
    question: string,
  ) => { forkMarkId: string; newThreadId: string; parentThreadId: string; inheritedMessages: Message[] }
  getThreadPath: (threadId: string) => Thread[]
  setThreadTitle: (threadId: string, title: string) => void
  newSession: () => void
  openSession: (sessionId: string) => void
  renameSession: (sessionId: string, title: string) => void
  restore: (snapshot: DeletedSnapshot) => void
  setSessionMode: (sessionId: string, mode: ResponseMode) => void
  deleteThread: (threadId: string) => DeletedSnapshot | null
  deleteSession: (sessionId: string) => DeletedSnapshot | null
}

const ConversationContext = createContext<ConversationContextValue | null>(null)

/** Loads saved conversations from IndexedDB before rendering the app. */
export function ConversationProvider({ children }: { children: ReactNode }) {
  const [loaded, setLoaded] = useState<{ state: ConversationState; fromDisk: boolean } | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  useEffect(() => {
    loadState()
      .then((saved) => setLoaded(saved ? { state: saved, fromDisk: true } : { state: freshState(), fromDisk: false }))
      .catch((err) => setLoadError(err instanceof Error ? err.message : String(err)))
    requestPersistence().catch(() => {})
  }, [])

  if (loadError) {
    return (
      <div className="h-screen flex items-center justify-center p-8 text-sm text-gray-500 bg-gray-950">
        Couldn't open saved conversations: {loadError}
      </div>
    )
  }
  if (!loaded) return <div className="h-screen bg-gray-950" />
  return (
    <LoadedConversationProvider initial={loaded.state} fromDisk={loaded.fromDisk}>
      {children}
    </LoadedConversationProvider>
  )
}

const SAVE_DEBOUNCE_MS = 400

function LoadedConversationProvider({
  initial,
  fromDisk,
  children,
}: {
  initial: ConversationState
  fromDisk: boolean
  children: ReactNode
}) {
  const [state, dispatch] = useReducer(reducer, initial)

  // Empty "New chat" sessions left behind in earlier visits
  useEffect(() => {
    dispatch({ type: 'PRUNE_EMPTY_SESSIONS' })
  }, [])

  // ── Persistence: debounced, writes only changed records, one save at a time ──
  const latest = useRef(state)
  const saved = useRef<ConversationState | null>(fromDisk ? initial : null)
  const queue = useRef<Promise<void>>(Promise.resolve())
  latest.current = state

  const flush = useCallback(() => {
    const next = latest.current
    if (saved.current === next) return
    const prev = saved.current
    saved.current = next
    queue.current = queue.current
      .then(() => saveDiff(prev, next))
      .catch((err) => {
        console.error('Could not save conversations', err)
        saved.current = null // next save rewrites everything
      })
  }, [])

  useEffect(() => {
    const timer = setTimeout(flush, SAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [state, flush])

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush()
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
    }
  }, [flush])

  const activeThread = state.threads[state.activeThreadId]!
  const activeSession = state.sessions.find((s) => s.id === state.activeSessionId)

  const setActiveThread = useCallback((threadId: string) => {
    dispatch({ type: 'SET_ACTIVE_THREAD', threadId })
  }, [])

  const addUserMessage = useCallback((threadId: string, content: string, passage?: string): Message => {
    const message: Message = {
      id: uuid(),
      role: 'user',
      content,
      ...(passage ? { passage } : {}),
      forks: [],
      suggestions: [],
    }
    dispatch({ type: 'ADD_MESSAGE', threadId, message })
    return message
  }, [])

  const addAssistantMessage = useCallback((threadId: string): Message => {
    const message: Message = {
      id: uuid(),
      role: 'assistant',
      content: '',
      forks: [],
      suggestions: [],
      streaming: true,
    }
    dispatch({ type: 'ADD_MESSAGE', threadId, message })
    return message
  }, [])

  const appendStream = useCallback(
    (threadId: string, messageId: string, chunk: string) => {
      dispatch({ type: 'APPEND_STREAM', threadId, messageId, chunk })
    },
    [],
  )

  const finishStream = useCallback(
    (
      threadId: string,
      messageId: string,
      tokenUsage?: TokenUsage,
      cleanContent?: string,
      suggestions?: ForkSuggestion[],
      thinking?: ThinkingSummary,
    ) => {
      dispatch({ type: 'FINISH_STREAM', threadId, messageId, tokenUsage, cleanContent, suggestions, thinking })
    },
    [],
  )

  const removeMessage = useCallback((threadId: string, messageId: string) => {
    dispatch({ type: 'REMOVE_MESSAGE', threadId, messageId })
  }, [])

  const createFork = useCallback(
    (
      parentThreadId: string,
      parentMessageId: string,
      selectedText: string,
      startOffset: number,
      endOffset: number,
      question: string,
    ) => {
      const forkMarkId = uuid()
      const newThreadId = uuid()

      const forkMark: ForkMark = {
        id: forkMarkId,
        threadId: newThreadId,
        selectedText,
        startOffset,
        endOffset,
      }

      // Find the true origin thread: the highest ancestor that contains this message ID.
      // Inherited messages keep their original IDs, so if the selected message was copied
      // from a grandparent, the fork belongs there — not in the current thread.
      let trueParentThreadId = parentThreadId
      let cursor = state.threads[parentThreadId]
      while (cursor?.parentThreadId) {
        const ancestor = state.threads[cursor.parentThreadId]
        if (ancestor?.messages.some((m) => m.id === parentMessageId)) {
          trueParentThreadId = cursor.parentThreadId
          cursor = ancestor
        } else {
          break
        }
      }

      const parentThread = state.threads[trueParentThreadId]!
      const parentMessage = parentThread.messages.find((m) => m.id === parentMessageId)!

      // Build context for the new thread: all messages up to and including the forked message
      const contextMessages = parentThread.messages.slice(
        0,
        parentThread.messages.indexOf(parentMessage) + 1,
      )

      const inheritedMessages = contextMessages.map((m) => ({
        ...m,
        forks: [],
        streaming: false,
      }))

      const newThread: Thread = {
        id: newThreadId,
        sessionId: parentThread.sessionId,
        parentThreadId: trueParentThreadId,
        parentForkMarkId: forkMarkId,
        parentMessageId,
        forkContext: selectedText,
        forkQuestion: question,
        // Inherit the parent conversation context
        messages: inheritedMessages,
        createdAt: Date.now(),
      }

      dispatch({
        type: 'CREATE_FORK',
        parentThreadId: trueParentThreadId,
        parentMessageId,
        forkMark,
        newThread,
      })

      // Return inherited messages so the caller can use them immediately
      // (before state re-render makes the new thread available via state.threads)
      return { forkMarkId, newThreadId, parentThreadId: trueParentThreadId, inheritedMessages }
    },
    [state.threads],
  )

  const getThreadPath = useCallback(
    (threadId: string): Thread[] => {
      const path: Thread[] = []
      let current: Thread | undefined = state.threads[threadId]
      while (current) {
        path.unshift(current)
        current = current.parentThreadId ? state.threads[current.parentThreadId] : undefined
      }
      return path
    },
    [state.threads],
  )

  const setThreadTitle = useCallback((threadId: string, title: string) => {
    dispatch({ type: 'SET_THREAD_TITLE', threadId, title })
  }, [])

  const newSession = useCallback(() => {
    // Reuse an untouched session rather than stacking up empty ones
    const empty = state.sessions.find((s) => isEmptySession(s, state.threads))
    if (empty) {
      dispatch({ type: 'SET_ACTIVE_THREAD', threadId: empty.rootThreadId })
      return
    }
    const { session, rootThread } = createSessionAndRoot()
    dispatch({ type: 'NEW_SESSION', session, rootThread })
  }, [state.sessions, state.threads])

  const openSession = useCallback(
    (sessionId: string) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return
      const target =
        session.lastThreadId && state.threads[session.lastThreadId] ? session.lastThreadId : session.rootThreadId
      dispatch({ type: 'SET_ACTIVE_THREAD', threadId: target })
    },
    [state.sessions, state.threads],
  )

  const renameSession = useCallback(
    (sessionId: string, title: string) => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (session && title.trim()) dispatch({ type: 'SET_THREAD_TITLE', threadId: session.rootThreadId, title: title.trim() })
    },
    [state.sessions],
  )

  const setSessionMode = useCallback((sessionId: string, mode: ResponseMode) => {
    dispatch({ type: 'SET_SESSION_MODE', sessionId, mode })
  }, [])

  const restore = useCallback((snapshot: DeletedSnapshot) => {
    dispatch({ type: 'RESTORE', snapshot })
  }, [])

  const deleteThread = useCallback(
    (threadId: string): DeletedSnapshot | null => {
      const thread = state.threads[threadId]
      if (!thread || thread.parentThreadId === null) return null
      const ids = getDescendantIds(threadId, state.threads)
      const parent = state.threads[thread.parentThreadId]
      const parentMessage = parent?.messages.find((m) => m.id === thread.parentMessageId)
      const mark = parentMessage?.forks.find((f) => f.id === thread.parentForkMarkId)
      dispatch({ type: 'DELETE_THREAD', threadId })
      return {
        label: 'Fork deleted',
        sessions: [],
        threads: [...ids].map((id) => state.threads[id]).filter(Boolean),
        forkMark: mark && parentMessage ? { parentThreadId: parent.id, messageId: parentMessage.id, mark } : undefined,
        activeThreadId: state.activeThreadId,
      }
    },
    [state.threads, state.activeThreadId],
  )

  const deleteSession = useCallback(
    (sessionId: string): DeletedSnapshot | null => {
      const session = state.sessions.find((s) => s.id === sessionId)
      if (!session) return null
      dispatch({ type: 'DELETE_SESSION', sessionId })
      return {
        label: 'Conversation deleted',
        sessions: [session],
        threads: Object.values(state.threads).filter((t) => t.sessionId === sessionId),
        activeThreadId: state.activeThreadId,
      }
    },
    [state.sessions, state.threads, state.activeThreadId],
  )

  return (
    <ConversationContext.Provider
      value={{
        state,
        activeThread,
        activeSession,
        setActiveThread,
        addUserMessage,
        addAssistantMessage,
        appendStream,
        finishStream,
        removeMessage,
        createFork,
        getThreadPath,
        setThreadTitle,
        newSession,
        openSession,
        renameSession,
        restore,
        setSessionMode,
        deleteThread,
        deleteSession,
      }}
    >
      {children}
    </ConversationContext.Provider>
  )
}

export function useConversation() {
  const ctx = useContext(ConversationContext)
  if (!ctx) throw new Error('useConversation must be used within ConversationProvider')
  return ctx
}
