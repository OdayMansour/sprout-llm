export type ResponseMode = 'quick' | 'cooler' | 'deep'

export interface TokenUsage {
  model: string
  // Uncached input tokens (with caching on, only the tail after the last cache breakpoint)
  inputTokens: number
  outputTokens: number
  // Prompt-cache accounting (absent on messages recorded before caching was added)
  cacheWrite5m?: number
  cacheWrite1h?: number
  cacheRead?: number
}

/** One billed API request, kept locally for the Developer panel. */
export interface UsageRecord {
  id: string
  // Request start time (ms) — cache lifetimes are measured start-to-start
  ts: number
  purpose: 'chat' | 'title'
  mode: ResponseMode | null
  sessionId: string
  threadId: string
  // Thread ids from the session root down to `threadId`; a request can read
  // cache entries written by any thread on this path
  lineage: string[]
  usage: TokenUsage
  thinkingTokens?: number
  stopReason: string | null
  aborted?: boolean
}

export interface ForkSuggestion {
  id: string
  // The suggested text (as it appears in the clean, tag-stripped content)
  selectedText: string
  // Character offsets into the clean message content
  startOffset: number
  endOffset: number
}

export interface ForkMark {
  id: string
  // The ID of the thread that was forked from this passage
  threadId: string
  // The highlighted text that triggered the fork
  selectedText: string
  // Character offsets within the message content
  startOffset: number
  endOffset: number
}

export interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
  // Fork marks embedded in this message (only on assistant messages)
  forks: ForkMark[]
  // AI-suggested fork points, populated after streaming finishes
  suggestions: ForkSuggestion[]
  // User messages only: the highlighted passage this question is about ("Ask here" or a fork question).
  // Sent to the API inside the user turn, so the system prompt never changes.
  passage?: string
  // Whether this message is still being streamed
  streaming?: boolean
  // Token usage recorded when this message finished streaming (assistant messages only)
  tokenUsage?: TokenUsage
  // Summary of the model's reasoning before this reply (Deep discussion), and how long it took
  thinking?: ThinkingSummary
}

export interface ThinkingSummary {
  summary: string
  ms: number
}

export interface Thread {
  id: string
  // Which session this thread belongs to
  sessionId: string
  // Auto-generated topic label (set after first reply in a root thread)
  title?: string
  // Root thread has no parent
  parentThreadId: string | null
  // Which fork mark in the parent thread created this thread
  parentForkMarkId: string | null
  // The message in the parent thread that was forked from
  parentMessageId: string | null
  // Snippet of the selected text that created this fork (for display)
  forkContext: string | null
  // The user's question that started this fork
  forkQuestion: string | null
  messages: Message[]
  createdAt: number
}

export interface Session {
  id: string
  rootThreadId: string
  // Response type, chosen before the first message; absent on older sessions (treated as 'cooler')
  mode?: ResponseMode
  // Last time a message was added (for sorting and date groups); absent on older sessions
  updatedAt?: number
  // Thread to reopen when the session is selected
  lastThreadId?: string
  createdAt: number
}

export interface ConversationState {
  sessions: Session[]
  threads: Record<string, Thread>
  activeSessionId: string
  activeThreadId: string
}

/** What a delete removed, so it can be undone. */
export interface DeletedSnapshot {
  label: string
  sessions: Session[]
  threads: Thread[]
  // For a deleted fork: the mark to put back on the parent's message
  forkMark?: { parentThreadId: string; messageId: string; mark: ForkMark }
  activeThreadId: string
}
