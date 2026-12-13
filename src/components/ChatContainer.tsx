import {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  type KeyboardEvent,
} from 'react'
import { v4 as uuid } from 'uuid'
import { useConversation } from '../context/ConversationContext'
import { MessageBubble } from './MessageBubble'
import { ForkPopup } from './ForkPopup'
import { SuggestionPopup } from './SuggestionPopup'
import { ArrowDownIcon, ChevronLeftIcon, ForkIcon } from './icons'
import { streamChat, generateTitle, type StreamStatus } from '../utils/api'
import { BlockReveal } from '../utils/reveal'
import { parseSuggestions } from '../utils/suggestions'
import { recordUsage } from '../utils/db'
import { MODES, MODE_ORDER, sessionMode, rememberMode, type ModeConfig } from '../utils/modes'
import type { Message, ResponseMode } from '../types'

interface Props {
  apiKey: string
}

interface PendingFork {
  selectedText: string
  startOffset: number
  endOffset: number
  anchorX: number
  anchorY: number
  messageId: string
}

interface PendingSuggestion {
  selectedText: string
  startOffset: number
  endOffset: number
  anchorX: number
  anchorY: number
  messageId: string
}

/** Everything one streamed reply needs; kept so a failed request can be retried as-is. */
interface StreamJob {
  threadId: string
  sessionId: string
  // Thread ids from the session root down to threadId, for the Developer panel's cache estimates
  lineage: string[]
  mode: ModeConfig
  messagesForApi: Message[]
  content: string
  needsTitle: boolean
}

interface SendOptions {
  content: string
  threadId: string
  // The highlighted passage the question is about ("Ask here" and forks)
  passage?: string
  // For a just-created fork whose thread isn't in state yet
  priorMessages?: Message[]
  lineage?: string[]
  sessionId?: string
}

export function ChatContainer({ apiKey }: Props) {
  const {
    state,
    activeThread,
    activeSession,
    addUserMessage,
    addAssistantMessage,
    appendStream,
    finishStream,
    removeMessage,
    createFork,
    getThreadPath,
    setActiveThread,
    setThreadTitle,
    setSessionMode,
  } = useConversation()

  const [input, setInput] = useState('')
  const [isStreaming, setIsStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retryJob, setRetryJob] = useState<{ job: StreamJob; assistantMsgId: string } | null>(null)
  const [pendingFork, setPendingFork] = useState<PendingFork | null>(null)
  const [pendingSuggestion, setPendingSuggestion] = useState<PendingSuggestion | null>(null)
  const [showInherited, setShowInherited] = useState(false)

  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const abortControllerRef = useRef<AbortController | null>(null)
  const revealRef = useRef<BlockReveal | null>(null)
  // What the in-flight reply is doing, shown in its bubble until text arrives
  const [streamStatus, setStreamStatus] = useState<StreamStatus | null>(null)

  // Follow the reply as it grows, but only while the reader is at the bottom: scrolling up
  // to reread stops following, and scrolling back down (or sending) resumes it.
  const followRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const [following, setFollowing] = useState(true)
  const setFollow = useCallback((value: boolean) => {
    followRef.current = value
    setFollowing(value)
  }, [])

  const handleScroll = useCallback(() => {
    const el = scrollContainerRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80
    // Programmatic follow-scrolls only ever move down, so moving up means the reader did it
    if (nearBottom) {
      if (!followRef.current) setFollow(true)
    } else if (el.scrollTop < lastScrollTopRef.current - 2 && followRef.current) {
      setFollow(false)
    }
    lastScrollTopRef.current = el.scrollTop
  }, [setFollow])

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    const el = scrollContainerRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior })
  }, [])

  useEffect(() => {
    if (followRef.current) scrollToBottom('smooth')
  }, [activeThread.messages, streamStatus?.phase, scrollToBottom])

  // Jump to bottom synchronously when switching threads (before paint)
  useLayoutEffect(() => {
    const el = scrollContainerRef.current
    if (el) el.scrollTop = el.scrollHeight
    setFollow(true)
  }, [state.activeThreadId, setFollow])

  // Clear transient state when thread changes
  useEffect(() => {
    setPendingFork(null)
    setPendingSuggestion(null)
    setError(null)
    setRetryJob(null)
    setShowInherited(false)
  }, [state.activeThreadId])

  // A fresh chat is ready to type into (not on touch screens, where it would pop the keyboard)
  useEffect(() => {
    if (activeThread.messages.length === 0 && window.matchMedia('(pointer: fine)').matches) {
      inputRef.current?.focus()
    }
  }, [state.activeThreadId, activeThread.messages.length])

  // Core streaming function — shared by sendMessage and retryLast
  const doStream = useCallback(
    async (job: StreamJob, assistantMsgId: string) => {
      const { threadId, sessionId, lineage, mode, messagesForApi, content, needsTitle } = job
      setError(null)
      setRetryJob(null)
      setIsStreaming(true)

      const controller = new AbortController()
      abortControllerRef.current = controller
      const startedAt = Date.now()
      setStreamStatus({ phase: 'sending', since: startedAt })
      // Text is released to the screen a line at a time, not per token
      revealRef.current?.stop()
      const reveal = new BlockReveal((piece) => appendStream(threadId, assistantMsgId, piece))
      revealRef.current = reveal

      // Reasoning summary (Deep discussion): collected here, shown at most every 150 ms
      let thought = ''
      let thinkingStartedAt = 0
      let thoughtMs = 0
      let thoughtTimer: ReturnType<typeof setTimeout> | null = null
      const showThought = () => {
        thoughtTimer = null
        setStreamStatus((prev) => (prev ? { ...prev, thought } : prev))
      }

      await streamChat(apiKey, mode, messagesForApi, {
        onPhase: (phase) => {
          const now = Date.now()
          if (phase === 'thinking' && !thinkingStartedAt) thinkingStartedAt = now
          if (phase === 'writing' && thinkingStartedAt) thoughtMs = now - thinkingStartedAt
          setStreamStatus((prev) =>
            prev?.phase === phase ? prev : { phase, since: now, thought: thought || undefined, thoughtMs: thoughtMs || undefined },
          )
        },
        onThinking: (text) => {
          thought += text
          if (!thoughtTimer) thoughtTimer = setTimeout(showThought, 150)
        },
        onChunk: (chunk) => reveal.push(chunk),
        onDone: (result) => {
          reveal.stop()
          if (thoughtTimer) clearTimeout(thoughtTimer)
          setStreamStatus(null)
          const { content: cleanContent, suggestions } = parseSuggestions(reveal.full)
          const thinking = thought.trim()
            ? { summary: thought.trim(), ms: thoughtMs || (thinkingStartedAt ? Date.now() - thinkingStartedAt : 0) }
            : undefined
          finishStream(threadId, assistantMsgId, result.usage ?? undefined, cleanContent, suggestions, thinking)
          setIsStreaming(false)
          abortControllerRef.current = null

          if (result.usage) {
            recordUsage({
              id: uuid(),
              ts: startedAt,
              purpose: 'chat',
              mode: mode.id,
              sessionId,
              threadId,
              lineage,
              usage: result.usage,
              thinkingTokens: result.thinkingTokens,
              stopReason: result.stopReason,
              aborted: result.aborted,
            })
          }

          if (result.stopReason === 'refusal') {
            const category = result.refusalCategory ? ` (${result.refusalCategory})` : ''
            setError(`Claude declined to answer this${category}. Try rephrasing the question.`)
          } else if (result.stopReason === 'max_tokens') {
            setError('This reply reached the length limit and was cut off.')
          }

          if (needsTitle) {
            const titleStartedAt = Date.now()
            generateTitle(apiKey, content).then(({ title, usage }) => {
              if (title) setThreadTitle(threadId, title)
              if (usage) {
                recordUsage({
                  id: uuid(),
                  ts: titleStartedAt,
                  purpose: 'title',
                  mode: null,
                  sessionId,
                  threadId,
                  lineage,
                  usage,
                  stopReason: null,
                })
              }
            })
          }
        },
        onError: (err) => {
          reveal.flush()
          if (thoughtTimer) clearTimeout(thoughtTimer)
          setStreamStatus(null)
          finishStream(threadId, assistantMsgId)
          setIsStreaming(false)
          abortControllerRef.current = null
          setError(err.message)
          setRetryJob({ job, assistantMsgId })
        },
      }, controller.signal)
    },
    [apiKey, appendStream, finishStream, setThreadTitle],
  )

  const sendMessage = useCallback(
    async ({ content, threadId, passage, priorMessages, lineage, sessionId }: SendOptions) => {
      if (!content.trim() || isStreaming) return

      setFollow(true)
      addUserMessage(threadId, content, passage)
      const assistantMsg = addAssistantMessage(threadId)

      const thread = state.threads[threadId]
      const contextMessages = priorMessages ?? thread?.messages ?? []
      const messagesForApi: Message[] = [
        ...contextMessages.filter((m) => !m.streaming),
        { id: 'pending', role: 'user', content, passage, forks: [], suggestions: [] },
      ]

      const resolvedSessionId = sessionId ?? thread?.sessionId ?? state.activeSessionId
      const session = state.sessions.find((s) => s.id === resolvedSessionId)

      // Is this the first user message in a root thread with no title yet?
      const isRootThread = thread?.parentThreadId === null
      const isFirstMessage = (thread?.messages.filter((m) => m.role === 'user').length ?? 0) === 0
      const needsTitle = isRootThread && isFirstMessage && !thread?.title

      await doStream(
        {
          threadId,
          sessionId: resolvedSessionId,
          lineage: lineage ?? getThreadPath(threadId).map((t) => t.id),
          mode: MODES[sessionMode(session)],
          messagesForApi,
          content,
          needsTitle,
        },
        assistantMsg.id,
      )
    },
    [isStreaming, state.threads, state.sessions, state.activeSessionId, addUserMessage, addAssistantMessage, getThreadPath, doStream, setFollow],
  )

  const retryLast = useCallback(async () => {
    if (!retryJob || isStreaming) return
    const { job, assistantMsgId } = retryJob
    // Swap out the failed (empty/partial) assistant message for a fresh placeholder
    removeMessage(job.threadId, assistantMsgId)
    const newAssistantMsg = addAssistantMessage(job.threadId)
    await doStream(job, newAssistantMsg.id)
  }, [retryJob, isStreaming, removeMessage, addAssistantMessage, doStream])

  /** Ask in a new fork: the fork inherits the history up to the selected reply. */
  function forkAndAsk(messageId: string, selectedText: string, startOffset: number, endOffset: number, question: string) {
    const { newThreadId, parentThreadId, inheritedMessages } = createFork(
      state.activeThreadId,
      messageId,
      selectedText,
      startOffset,
      endOffset,
      question, // forkQuestion must match the user message content for the quote to render
    )
    sendMessage({
      content: question,
      threadId: newThreadId,
      passage: selectedText,
      priorMessages: inheritedMessages,
      lineage: [...getThreadPath(parentThreadId).map((t) => t.id), newThreadId],
      sessionId: state.threads[parentThreadId]?.sessionId,
    })
  }

  function selectMode(mode: ResponseMode) {
    if (!activeSession) return
    rememberMode(mode)
    setSessionMode(activeSession.id, mode)
    inputRef.current?.focus()
  }

  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  function handleSend() {
    const content = input.trim()
    if (!content || isStreaming) return
    setInput('')
    sendMessage({ content, threadId: state.activeThreadId })
  }

  function handleTextSelect(
    selectedText: string,
    startOffset: number,
    endOffset: number,
    anchorX: number,
    anchorY: number,
    messageId: string,
  ) {
    // Don't show fork popup if the message is still streaming
    const message = activeThread.messages.find((m) => m.id === messageId)
    if (message?.streaming) return
    setPendingFork({ selectedText, startOffset, endOffset, anchorX, anchorY, messageId })
  }

  function handleForkAskHere(question: string) {
    if (!pendingFork) return
    const { selectedText } = pendingFork
    setPendingFork(null)
    window.getSelection()?.removeAllRanges()
    const displayQuestion = formatSuggestionQuestion(question, selectedText)
    sendMessage({ content: displayQuestion, threadId: state.activeThreadId, passage: selectedText })
  }

  function handleFork(question: string) {
    if (!pendingFork) return
    const { selectedText, messageId, startOffset, endOffset } = pendingFork
    setPendingFork(null)
    window.getSelection()?.removeAllRanges()
    forkAndAsk(messageId, selectedText, startOffset, endOffset, formatSuggestionQuestion(question, selectedText))
  }

  function formatSuggestionQuestion(question: string, selectedText: string): string {
    if (question !== 'Explain this') return question
    const truncated = selectedText.length > 80 ? selectedText.slice(0, 80) + '…' : selectedText
    return `Explain: "${truncated}"`
  }

  function handleSuggestionSelect(
    selectedText: string,
    startOffset: number,
    endOffset: number,
    anchorX: number,
    anchorY: number,
    messageId: string,
  ) {
    const message = activeThread.messages.find((m) => m.id === messageId)
    if (message?.streaming) return
    setPendingSuggestion({ selectedText, startOffset, endOffset, anchorX, anchorY, messageId })
  }

  function handleSuggestionAskHere(question: string) {
    if (!pendingSuggestion) return
    const { selectedText } = pendingSuggestion
    setPendingSuggestion(null)
    // When using the default question, label it with the passage so the user
    // can tell which suggestion they acted on.
    const displayQuestion = formatSuggestionQuestion(question, selectedText)
    sendMessage({ content: displayQuestion, threadId: state.activeThreadId, passage: selectedText })
  }

  function handleSuggestionFork(question: string) {
    if (!pendingSuggestion) return
    const { selectedText, messageId, startOffset, endOffset } = pendingSuggestion
    setPendingSuggestion(null)
    forkAndAsk(messageId, selectedText, startOffset, endOffset, formatSuggestionQuestion(question, selectedText))
  }

  const isEmpty = activeThread.messages.length === 0
  const isForkedThread = activeThread.parentThreadId !== null

  return (
    <div className="flex flex-col h-full relative">
      {/* Messages */}
      <div className="relative flex-1 min-h-0">
      <div ref={scrollContainerRef} onScroll={handleScroll} className="h-full overflow-y-auto px-4 py-4">
        <div className="max-w-2xl mx-auto w-full min-h-full flex flex-col">
        {isEmpty ? (
          <EmptyState
            isForked={isForkedThread}
            mode={sessionMode(activeSession)}
            onSelectMode={selectMode}
          />
        ) : (() => {
          // In a fork, messages before the fork question were inherited from the parent.
          // Collapsed by default to the reply the fork came from.
          const forkQuestionIdx = isForkedThread
            ? activeThread.messages.findIndex(
                (m) => m.role === 'user' && m.content === activeThread.forkQuestion,
              )
            : -1
          const inheritedCount = Math.max(0, forkQuestionIdx)
          const parentThread = activeThread.parentThreadId ? state.threads[activeThread.parentThreadId] : undefined
          const parentLabel = parentThread
            ? parentThread.parentThreadId === null
              ? 'the main thread'
              : `"${(parentThread.forkContext ?? 'fork').slice(0, 40)}"`
            : 'the parent'
          const hiddenCount = showInherited ? 0 : Math.max(0, inheritedCount - 1)

          return (
            <>
              {hiddenCount > 0 && (
                <button
                  onClick={() => setShowInherited(true)}
                  className="mx-auto mb-4 flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-gray-700 text-xs text-gray-500 hover:text-gray-200 hover:border-gray-600 transition-colors"
                >
                  Show {hiddenCount} earlier message{hiddenCount === 1 ? '' : 's'} from {parentLabel}
                </button>
              )}
              {activeThread.messages.map((message, index) => {
                if (index < hiddenCount) return null
                const isInherited = index < inheritedCount
                return (
                  <div key={message.id}>
                    {index === inheritedCount && inheritedCount > 0 && parentThread && (
                      <div className="flex items-center gap-3 my-6 text-xs text-gray-500" role="separator">
                        <span className="h-px flex-1 bg-gray-700/70" />
                        <span className="flex items-center gap-1.5">
                          <ForkIcon className="text-amber-600" /> Forked here
                        </span>
                        <span className="text-gray-700">·</span>
                        <button
                          onClick={() => setActiveThread(parentThread.id)}
                          className="flex items-center gap-1 hover:text-gray-200 transition-colors"
                        >
                          <ChevronLeftIcon size={12} /> Back to {parentLabel}
                        </button>
                        <span className="h-px flex-1 bg-gray-700/70" />
                      </div>
                    )}
                    <div className={isInherited ? 'opacity-40 pointer-events-none select-none' : undefined}>
                      <MessageBubble
                        message={message}
                        pendingSelection={
                          pendingFork?.messageId === message.id
                            ? { startOffset: pendingFork.startOffset, endOffset: pendingFork.endOffset }
                            : undefined
                        }
                        forkContext={
                          message.role !== 'user'
                            ? undefined
                            : message.passage ??
                              (isForkedThread && message.content === activeThread.forkQuestion
                                ? activeThread.forkContext ?? undefined
                                : undefined)
                        }
                        streamStatus={message.streaming ? streamStatus : null}
                        onTextSelect={handleTextSelect}
                        onSuggestionSelect={handleSuggestionSelect}
                      />
                    </div>
                  </div>
                )
              })}
            </>
          )
        })()}
        </div>
      </div>
      {!following && !isEmpty && (
        <button
          onClick={() => {
            setFollow(true)
            scrollToBottom('smooth')
          }}
          aria-label="Scroll to latest"
          className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1.5 pl-2.5 pr-3 py-1.5 rounded-full bg-[#fffdf9] border border-gray-700 shadow-md text-xs text-gray-300 hover:text-gray-100 transition-colors"
        >
          <ArrowDownIcon /> {isStreaming ? 'Follow reply' : 'Latest'}
        </button>
      )}
      </div>

      {/* Error */}
      {error && (
        <div className="mx-4 mb-2 px-3 py-2 bg-red-500/10 border border-red-500/30 rounded-lg text-xs text-red-700 flex items-center gap-2">
          <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" className="flex-shrink-0">
            <path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM8 9a.75.75 0 0 0 .75-.75V3a.75.75 0 0 0-1.5 0v5.25A.75.75 0 0 0 8 9Zm.75 2.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z" />
          </svg>
          <span className="flex-1 min-w-0 break-words">{error}</span>
          {retryJob && (
            <button
              onClick={retryLast}
              className="flex-shrink-0 flex items-center gap-1 px-2 py-1 rounded bg-red-600/80 text-white hover:bg-red-500 transition-colors font-medium"
            >
              <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
                <path d="M1.705 8.005a.75.75 0 0 1 .834.656 5.5 5.5 0 0 0 9.592 2.97l-1.204-1.204a.25.25 0 0 1 .177-.427h3.646a.25.25 0 0 1 .25.25v3.646a.25.25 0 0 1-.427.177l-1.38-1.38A7.002 7.002 0 0 1 1.05 8.84a.75.75 0 0 1 .656-.834ZM8 2.5a5.487 5.487 0 0 0-4.131 1.869l1.204 1.204A.25.25 0 0 1 4.896 6H1.25A.25.25 0 0 1 1 5.75V2.104a.25.25 0 0 1 .427-.177l1.38 1.38A7.002 7.002 0 0 1 14.95 7.16a.75.75 0 0 1-1.49.178A5.5 5.5 0 0 0 8 2.5Z" />
              </svg>
              Retry
            </button>
          )}
          <button
            onClick={() => { setError(null); setRetryJob(null) }}
            className="flex-shrink-0 text-red-600 hover:text-red-800"
          >
            ×
          </button>
        </div>
      )}

      {/* Input */}
      <div className="px-3 pb-4 md:px-4" style={{ paddingBottom: 'max(1rem, env(safe-area-inset-bottom))' }}>
        <div className="max-w-2xl mx-auto w-full">
        <div className="relative flex items-end gap-2 bg-[#fffdf9] border border-gray-700 rounded-2xl p-2 pl-3 shadow-sm focus-within:border-gray-600 focus-within:shadow-md transition-[border-color,box-shadow]">
          <textarea
            ref={inputRef}
            value={input}
            onChange={(e) => {
              setInput(e.target.value)
              e.target.style.height = 'auto'
              e.target.style.height = Math.min(e.target.scrollHeight, 160) + 'px'
            }}
            onKeyDown={handleKeyDown}
            placeholder={isStreaming ? 'Waiting for the reply…' : 'Ask anything…'}
            aria-label="Message" 
            disabled={isStreaming}
            rows={1}
            className="flex-1 bg-transparent text-base text-gray-100 placeholder-gray-500 resize-none focus:outline-none min-h-[28px] max-h-[160px] overflow-y-auto py-1.5"
          />
          {isStreaming ? (
            <button
              onClick={() => abortControllerRef.current?.abort()}
              title="Stop generating"
              aria-label="Stop generating"
              className="flex-shrink-0 grid place-items-center w-9 h-9 rounded-xl bg-gray-100 text-gray-950 hover:bg-gray-300 transition-colors"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                <rect x="3" y="3" width="10" height="10" rx="1.5" />
              </svg>
            </button>
          ) : (
            <button
              onClick={handleSend}
              disabled={!input.trim()}
              aria-label="Send"
              className="flex-shrink-0 grid place-items-center w-9 h-9 rounded-xl bg-gray-100 text-gray-950 hover:bg-gray-300 disabled:bg-gray-800 disabled:text-gray-500 disabled:cursor-not-allowed transition-colors"
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
                <path d="M.989 8 .064 2.68a1.342 1.342 0 0 1 1.85-1.462l13.402 5.744a1.13 1.13 0 0 1 0 2.076L1.913 14.782a1.343 1.343 0 0 1-1.85-1.463L.99 8Zm.603-5.288L2.38 7.25h4.87a.75.75 0 0 1 0 1.5H2.38l-.788 4.538L13.929 8Z" />
              </svg>
            </button>
          )}
        </div>
        <p className={`mt-1.5 px-1 text-center text-[11px] text-gray-500 ${isEmpty ? 'hidden' : ''}`}>
          Highlight text in a reply to ask about it or branch off
          <span className="hidden md:inline"> · Shift+Enter for a new line</span>
        </p>
        </div>
      </div>

      {/* Fork popup (manual text selection) */}
      {pendingFork && (
        <ForkPopup
          selectedText={pendingFork.selectedText}
          anchorX={pendingFork.anchorX}
          anchorY={pendingFork.anchorY}
          onAskHere={handleForkAskHere}
          onFork={handleFork}
          onDismiss={() => {
            setPendingFork(null)
            window.getSelection()?.removeAllRanges()
          }}
        />
      )}

      {/* Suggestion popup (AI-suggested fork points) */}
      {pendingSuggestion && (
        <SuggestionPopup
          selectedText={pendingSuggestion.selectedText}
          anchorX={pendingSuggestion.anchorX}
          anchorY={pendingSuggestion.anchorY}
          onAskHere={handleSuggestionAskHere}
          onFork={handleSuggestionFork}
          onDismiss={() => setPendingSuggestion(null)}
        />
      )}
    </div>
  )
}

function EmptyState({
  isForked,
  mode,
  onSelectMode,
}: {
  isForked: boolean
  mode: ResponseMode
  onSelectMode: (mode: ResponseMode) => void
}) {
  if (isForked) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-4 text-center px-8">
        <h3 className="text-sm font-medium text-gray-300">Forked thread</h3>
        <p className="text-xs text-gray-500 max-w-xs">
          This is a fork — your question has been sent. Continue exploring this
          direction, then navigate back to the main thread when you&apos;re done.
        </p>
      </div>
    )
  }

  // Phones: one compact row of three, with the chosen style's description underneath, so the
  // picker still fits above the keyboard. Wider screens: three cards with descriptions.
  return (
    <div className="flex-1 flex flex-col items-center justify-center gap-5 sm:gap-6 text-center py-2">
      <div>
        <h3 className="text-base font-medium text-gray-300">What kind of conversation?</h3>
        <p className="mt-1 text-xs text-gray-500 max-w-sm mx-auto [@media(max-height:560px)]:hidden">
          Pick a response style, then ask anything. Highlight any part of a reply to branch off
          and explore it — like a Wikipedia rabbit hole.
        </p>
      </div>
      <div className="w-full max-w-xl">
        <div className="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Response style">
          {MODE_ORDER.map((id) => {
            const m = MODES[id]
            const selected = id === mode
            return (
              <button
                key={id}
                role="radio"
                aria-checked={selected}
                aria-description={m.tagline}
                onClick={() => onSelectMode(id)}
                className={`rounded-xl border px-2 py-2.5 text-center sm:text-left sm:px-3.5 sm:py-3 transition-colors ${
                  selected
                    ? 'border-amber-600 bg-amber-500/10'
                    : 'border-gray-700 hover:border-gray-500 hover:bg-gray-900'
                }`}
              >
                <span
                  className={`block text-sm font-semibold leading-tight ${selected ? 'text-amber-800' : 'text-gray-300'}`}
                >
                  {m.label}
                </span>
                <span className="hidden sm:block mt-1 text-xs text-gray-500 leading-snug">{m.tagline}</span>
              </button>
            )
          })}
        </div>
        <p className="sm:hidden mt-2.5 text-xs text-gray-500" aria-hidden="true">
          {MODES[mode].tagline}
        </p>
      </div>
    </div>
  )
}
