import { useRef, useEffect, useMemo, useState, type MouseEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import type { Message, ForkMark, ForkSuggestion, Thread, ThinkingSummary } from '../types'
import { ChevronRightIcon } from './icons'
import type { StreamStatus } from '../utils/api'
import { useConversation } from '../context/ConversationContext'

interface Props {
  message: Message
  /** Highlighted passage that triggered this fork — shown as a quote in the first user message */
  forkContext?: string
  /** Character offsets of the currently-pending fork selection — rendered as an amber highlight */
  pendingSelection?: { startOffset: number; endOffset: number }
  /** Called when the user manually selects text — shows the fork popup */
  onTextSelect?: (
    selectedText: string,
    startOffset: number,
    endOffset: number,
    anchorX: number,
    anchorY: number,
    messageId: string,
  ) => void
  /** Set while this reply is streaming: what the model is doing right now */
  streamStatus?: StreamStatus | null
  /** Called when the user clicks an AI-suggested fork point — shows the suggestion popup */
  onSuggestionSelect?: (
    selectedText: string,
    startOffset: number,
    endOffset: number,
    anchorX: number,
    anchorY: number,
    messageId: string,
  ) => void
}

/**
 * Inject custom HTML tags into the raw markdown text at stored character offsets.
 * Handles fork marks and the pending selection highlight in one reverse-offset pass
 * so earlier insertions never shift later ones.
 */
function injectHighlights(
  content: string,
  forks: ForkMark[],
  suggestions: ForkSuggestion[],
  pendingSelection?: { startOffset: number; endOffset: number },
): string {
  type Marker = { start: number; end: number; open: string; close: string }

  const markers: Marker[] = forks.map((f) => ({
    start: f.startOffset,
    end: f.endOffset,
    open: `<fork-mark data-thread-id="${f.threadId}" data-fork-id="${f.id}">`,
    close: `</fork-mark>`,
  }))

  for (const s of suggestions) {
    markers.push({
      start: s.startOffset,
      end: s.endOffset,
      open: `<fork-suggest-mark data-suggestion-id="${s.id}">`,
      close: `</fork-suggest-mark>`,
    })
  }

  if (pendingSelection) {
    markers.push({
      start: pendingSelection.startOffset,
      end: pendingSelection.endOffset,
      open: `<pending-sel>`,
      close: `</pending-sel>`,
    })
  }

  if (markers.length === 0) return content

  markers.sort((a, b) => b.start - a.start)

  let result = content
  for (const m of markers) {
    const start = Math.max(0, Math.min(m.start, result.length))
    const end = Math.max(start, Math.min(m.end, result.length))
    if (start === end) continue
    result = result.slice(0, end) + m.close + result.slice(end)
    result = result.slice(0, start) + m.open + result.slice(start)
  }

  return result
}

/**
 * After markdown renders to DOM, walk text nodes to compute the rendered-text
 * character offset. Then find the selectedText in the raw content, using the
 * rendered fraction as a hint to disambiguate when text appears multiple times.
 *
 * Falls back to searching a markdown-stripped version of rawContent when the
 * selection spans formatting spans (e.g. bold + normal text), since
 * selection.toString() returns plain text while rawContent contains markers
 * like ** and _.
 */
function findRawOffset(
  container: HTMLElement,
  range: Range,
  rawContent: string,
  selectedText: string,
): [number, number] | null {
  // Walk DOM text nodes to get domStart, domEnd, and total rendered length
  let domStart = 0
  let domEnd = 0
  let domTotal = 0
  let startFound = false
  let endFound = false

  function walk(node: Node, offset: number): number {
    if (node.nodeType === Node.TEXT_NODE) {
      const len = node.textContent?.length ?? 0
      if (!startFound && node === range.startContainer) {
        domStart = offset + range.startOffset
        startFound = true
      }
      if (!endFound && node === range.endContainer) {
        domEnd = offset + range.endOffset
        endFound = true
      }
      return offset + len
    }
    let cur = offset
    for (const child of Array.from(node.childNodes)) {
      cur = walk(child, cur)
    }
    return cur
  }
  domTotal = walk(container, 0)
  if (!endFound) domEnd = domTotal

  const fraction = domTotal > 0 ? domStart / domTotal : 0

  // Fast path: selectedText appears verbatim in raw content
  {
    let bestStart = -1
    let bestEnd = -1
    let bestDist = Infinity
    let searchFrom = 0
    while (true) {
      const idx = rawContent.indexOf(selectedText, searchFrom)
      if (idx === -1) break
      const rawFraction = rawContent.length > 0 ? idx / rawContent.length : 0
      const dist = Math.abs(rawFraction - fraction)
      if (dist < bestDist) {
        bestDist = dist
        bestStart = idx
        bestEnd = idx + selectedText.length
      }
      searchFrom = idx + 1
    }
    if (bestStart !== -1) return [bestStart, bestEnd]
  }

  // Fallback: selection spans markdown formatting (e.g. "normal and **bold**").
  // Strip inline markers from rawContent, search there, then map back.
  const { stripped, toRaw } = buildStrippedContent(rawContent)

  let bestIdx = -1
  let bestDist = Infinity
  let searchFrom = 0
  while (true) {
    const idx = stripped.indexOf(selectedText, searchFrom)
    if (idx === -1) break
    const strippedFraction = stripped.length > 0 ? idx / stripped.length : 0
    const dist = Math.abs(strippedFraction - fraction)
    if (dist < bestDist) {
      bestDist = dist
      bestIdx = idx
    }
    searchFrom = idx + 1
  }

  if (bestIdx === -1) {
    // Last resort: use domStart/domEnd fractions as raw offsets
    const rawStart = Math.round(fraction * rawContent.length)
    const endFraction = domTotal > 0 ? domEnd / domTotal : 1
    const rawEnd = Math.round(endFraction * rawContent.length)
    return [Math.max(0, rawStart), Math.min(rawContent.length, rawEnd)]
  }

  const rawStart = toRaw[bestIdx]
  const rawEnd = toRaw[Math.min(bestIdx + selectedText.length - 1, toRaw.length - 1)] + 1
  return snapToMarkdownBoundaries(rawContent, rawStart, rawEnd)
}

/**
 * Build a version of raw markdown with inline markers (* _ `) removed,
 * plus an index array mapping each stripped character back to its raw position.
 */
function buildStrippedContent(raw: string): { stripped: string; toRaw: number[] } {
  const toRaw: number[] = []
  let stripped = ''
  let i = 0
  while (i < raw.length) {
    if (raw.startsWith('**', i) || raw.startsWith('__', i)) {
      i += 2
      continue
    }
    if (raw[i] === '*' || raw[i] === '_' || raw[i] === '`') {
      i++
      continue
    }
    toRaw.push(i)
    stripped += raw[i]
    i++
  }
  return { stripped, toRaw }
}

/**
 * Extend [start, end) outward to avoid splitting paired markdown markers
 * like ** or _ that wrap the boundary characters.
 */
function snapToMarkdownBoundaries(raw: string, start: number, end: number): [number, number] {
  let s = start
  while (s > 0) {
    if (s >= 2 && (raw.startsWith('**', s - 2) || raw.startsWith('__', s - 2))) {
      s -= 2
    } else if (raw[s - 1] === '*' || raw[s - 1] === '_' || raw[s - 1] === '`') {
      s -= 1
    } else break
  }
  let e = end
  while (e < raw.length) {
    if (raw.startsWith('**', e) || raw.startsWith('__', e)) {
      e += 2
    } else if (raw[e] === '*' || raw[e] === '_' || raw[e] === '`') {
      e += 1
    } else break
  }
  return [s, e]
}

export function MessageBubble({ message, forkContext, pendingSelection, streamStatus, onTextSelect, onSuggestionSelect }: Props) {
  const { setActiveThread, state } = useConversation()
  // Markdown is parsed only when this message's own text or fork marks change — not on every
  // state update elsewhere (such as another reply streaming in). The components read the
  // latest threads and click handler through refs so they can stay the same between renders.
  const threadsRef = useRef(state.threads)
  threadsRef.current = state.threads
  const suggestionClickRef = useRef<(id: string) => void>(() => {})
  const components = useMemo(
    () =>
      markdownComponents(
        setActiveThread,
        (id) => threadsRef.current[id],
        (id) => suggestionClickRef.current(id),
      ),
    [setActiveThread],
  )
  const containerRef = useRef<HTMLDivElement>(null)
  const lastMouseUpRef = useRef(0)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Always-current ref so the debounced handler doesn't capture a stale closure
  const processRef = useRef<() => void>(() => {})

  const isUser = message.role === 'user'

  function processSelection() {
    if (isUser || !onTextSelect) return

    const selection = window.getSelection()
    if (!selection || selection.isCollapsed || !selection.toString().trim()) return

    const selectedText = selection.toString().trim()
    const range = selection.getRangeAt(0)
    const container = containerRef.current
    if (!container) return

    // Only respond to selections within this bubble
    if (!container.contains(range.commonAncestorContainer)) return

    const result = findRawOffset(container, range, message.content, selectedText)
    if (!result) return

    const [startOffset, endOffset] = result
    const rect = range.getBoundingClientRect()
    onTextSelect(
      selectedText,
      startOffset,
      endOffset,
      rect.left + rect.width / 2,
      rect.bottom,   // pass bottom so popup appears below the selection
      message.id,
    )
  }

  // Keep the ref current on every render
  useEffect(() => {
    processRef.current = processSelection
  })

  // Mobile: selectionchange fires as the user adjusts touch selection handles.
  // Debounce so the popup appears after the user stops moving the handles.
  // Skip if a mouseup just fired to avoid double-triggering on desktop.
  useEffect(() => {
    function handleSelectionChange() {
      if (Date.now() - lastMouseUpRef.current < 200) return
      if (debounceRef.current) clearTimeout(debounceRef.current)
      debounceRef.current = setTimeout(() => processRef.current(), 800)
    }

    document.addEventListener('selectionchange', handleSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', handleSelectionChange)
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [])

  function handleMouseUp(e: MouseEvent) {
    // Don't process text selection when clicking on an AI suggestion — that's handled by handleSuggestionClick
    if ((e.target as Element)?.closest('[data-suggestion-id]')) return
    lastMouseUpRef.current = Date.now()
    processSelection()
  }

  // Suggestions that haven't been forked yet, and aren't currently the pending selection
  // (suppress overlapping suggestions to prevent double-injected/broken HTML)
  const activeSuggestions = (message.suggestions ?? []).filter(
    (s) =>
      !message.forks.some((f) => f.startOffset <= s.startOffset && f.endOffset >= s.endOffset) &&
      !(pendingSelection && pendingSelection.startOffset === s.startOffset && pendingSelection.endOffset === s.endOffset),
  )

  suggestionClickRef.current = handleSuggestionClick
  function handleSuggestionClick(suggestionId: string) {
    const suggestion = (message.suggestions ?? []).find((s) => s.id === suggestionId)
    if (!suggestion || !onSuggestionSelect) return
    const el = containerRef.current?.querySelector(`[data-suggestion-id="${suggestionId}"]`)
    const rect = el?.getBoundingClientRect()
    onSuggestionSelect(
      suggestion.selectedText,
      suggestion.startOffset,
      suggestion.endOffset,
      rect ? rect.left + rect.width / 2 : window.innerWidth / 2,
      rect ? rect.bottom : window.innerHeight / 2,
      message.id,
    )
  }

  const processedContent = isUser
    ? ''
    : injectHighlights(message.content, message.forks, activeSuggestions, pendingSelection)
  // Fork marks show how many questions each fork has; re-render when those counts change
  const forkKey = message.forks
    .map((f) => `${f.threadId}:${state.threads[f.threadId]?.messages.length ?? 0}`)
    .join(',')
  const body = useMemo(
    () => (
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeRaw]} components={components}>
        {processedContent}
      </ReactMarkdown>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [processedContent, components, forkKey],
  )

  if (isUser) {
    return (
      <div className="flex justify-end mb-5">
        <div className="bg-stone-800 text-stone-100 rounded-2xl rounded-tr-sm px-4 py-3 max-w-[75%] text-base leading-relaxed">
          {forkContext && (
            <div className="mb-2 pl-3 border-l-2 border-stone-500/60 text-stone-400 text-xs italic line-clamp-3">
              {forkContext.length > 200 ? forkContext.slice(0, 200) + '…' : forkContext}
            </div>
          )}
          <div className="whitespace-pre-wrap">{message.content}</div>
        </div>
      </div>
    )
  }

  // Deep discussion's reasoning summary: live while thinking, then a "Thought for Ns" toggle
  const live = message.streaming ? streamStatus : null
  const liveThinking = live?.phase === 'thinking' && !!live.thought
  const thought: ThinkingSummary | null =
    message.thinking ?? (live?.thought && !liveThinking ? { summary: live.thought, ms: live.thoughtMs ?? 0 } : null)

  return (
    <div className="flex justify-start mb-5">
      <div className="w-full">
        {thought && <ThoughtDisclosure thought={thought} />}
        {liveThinking && live && <LiveThought status={live} />}
        <div
          ref={containerRef}
          onMouseUp={handleMouseUp}
          className="text-base leading-relaxed text-gray-100 font-serif select-text cursor-text selection:bg-amber-400/40 selection:text-gray-900"
        >
          {body}
          {message.streaming && !liveThinking && (
            <StreamIndicator status={streamStatus ?? { phase: 'writing', since: 0 }} hasText={message.content.length > 0} />
          )}
        </div>
      </div>
    </div>
  )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function markdownComponents(
  setActiveThread: (id: string) => void,
  getThread: (id: string) => Thread | undefined,
  onSuggestionClick: (suggestionId: string) => void,
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const components: Record<string, any> = {
    // Pending selection highlight (shown while fork popup is open)
    'pending-sel': ({ children }: any) => (
      <mark className="bg-amber-400/50 text-stone-900 rounded-sm">{children}</mark>
    ),

    // AI-suggested fork point
    'fork-suggest-mark': ({ children, 'data-suggestion-id': suggestionId }: any) => (
      <span className="group relative inline" data-suggestion-id={suggestionId}>
        <mark
          className="bg-teal-300/35 text-teal-900 px-0.5 rounded cursor-pointer border-b-2 border-teal-600/50 hover:bg-teal-300/50 transition-colors"
          onClick={() => suggestionId && onSuggestionClick(suggestionId)}
        >
          {children}
        </mark>
        <button
          onClick={() => suggestionId && onSuggestionClick(suggestionId)}
          className="inline-flex items-center ml-0.5 px-1 py-0.5 rounded text-[9px] bg-teal-500/15 text-teal-400 border border-teal-500/30 align-middle opacity-60 group-hover:opacity-100 transition-opacity"
          title="AI-suggested fork point"
        >
          <SparkleIcon />
        </button>
      </span>
    ),

    // Custom fork-mark element injected before parsing
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    'fork-mark': ({ children, 'data-thread-id': threadId, 'data-fork-id': _forkId }: any) => {
      const forkedThread = threadId ? getThread(threadId) : undefined
      const msgCount = forkedThread?.messages.filter((m) => m.role === 'user').length ?? 0
      return (
        <span className="group relative inline">
          <mark
            className="bg-amber-300/40 text-amber-900 px-0.5 rounded cursor-pointer border-b-2 border-amber-600/60 hover:bg-amber-300/60 transition-colors"
            onClick={() => threadId && setActiveThread(threadId)}
          >
            {children}
          </mark>
          <button
            onClick={() => threadId && setActiveThread(threadId)}
            className="inline-flex items-center gap-1 ml-0.5 px-1.5 py-0.5 rounded text-[10px] bg-amber-500/15 text-amber-700 border border-amber-600/40 hover:bg-amber-500/30 transition-colors align-middle"
          >
            <ForkIcon />
            {msgCount > 0 && <span>{msgCount}</span>}
          </button>
        </span>
      )
    },

    // Block elements
    p: ({ children }: any) => (
      <p className="mb-3 last:mb-0 leading-relaxed">{children}</p>
    ),
    h1: ({ children }: any) => (
      <h1 className="text-xl font-bold text-gray-50 mt-5 mb-2 first:mt-0">{children}</h1>
    ),
    h2: ({ children }: any) => (
      <h2 className="text-lg font-semibold text-gray-100 mt-4 mb-2 first:mt-0">{children}</h2>
    ),
    h3: ({ children }: any) => (
      <h3 className="text-base font-semibold text-gray-100 mt-3 mb-1.5 first:mt-0">{children}</h3>
    ),
    h4: ({ children }: any) => (
      <h4 className="text-sm font-semibold text-gray-100 mt-3 mb-1 first:mt-0">{children}</h4>
    ),
    ul: ({ children }: any) => (
      <ul className="list-disc list-outside pl-5 mb-3 space-y-1">{children}</ul>
    ),
    ol: ({ children }: any) => (
      <ol className="list-decimal list-outside pl-5 mb-3 space-y-1">{children}</ol>
    ),
    li: ({ children }: any) => (
      <li className="leading-relaxed">{children}</li>
    ),
    blockquote: ({ children }: any) => (
      <blockquote className="border-l-2 border-gray-500 pl-4 my-3 text-gray-400 italic">
        {children}
      </blockquote>
    ),
    hr: () => <hr className="border-gray-700 my-4" />,

    // Inline code
    code: ({ inline, className, children }: any) => {
      if (inline) {
        return (
          <code className="bg-gray-900 text-gray-200 px-1.5 py-0.5 rounded text-[0.85em] font-mono">
            {children}
          </code>
        )
      }
      // Extract language from className like "language-python"
      const lang = className?.replace('language-', '') ?? ''
      return (
        <div className="relative my-3">
          {lang && (
            <div className="flex items-center justify-between px-3 py-1 bg-gray-700 rounded-t-lg border border-gray-600 border-b-0">
              <span className="text-[11px] text-gray-400 font-mono">{lang}</span>
            </div>
          )}
          <pre
            className={`bg-gray-800/80 border border-gray-600 p-3 overflow-x-auto text-xs font-mono text-gray-200 leading-relaxed ${lang ? 'rounded-b-lg rounded-tr-lg' : 'rounded-lg'}`}
          >
            <code>{children}</code>
          </pre>
        </div>
      )
    },
    pre: ({ children }: any) => <>{children}</>,

    // Links
    a: ({ href, children }: any) => (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-700 hover:text-blue-900 underline underline-offset-2 transition-colors"
      >
        {children}
      </a>
    ),

    // Tables (from remark-gfm)
    table: ({ children }: any) => (
      <div className="overflow-x-auto my-3">
        <table className="min-w-full border border-gray-600 rounded-lg overflow-hidden text-xs">
          {children}
        </table>
      </div>
    ),
    thead: ({ children }: any) => (
      <thead className="bg-gray-700/50">{children}</thead>
    ),
    tbody: ({ children }: any) => (
      <tbody className="divide-y divide-gray-700">{children}</tbody>
    ),
    tr: ({ children }: any) => <tr>{children}</tr>,
    th: ({ children }: any) => (
      <th className="px-3 py-2 text-left font-medium text-gray-300 border-b border-gray-600">
        {children}
      </th>
    ),
    td: ({ children }: any) => (
      <td className="px-3 py-2 text-gray-300">{children}</td>
    ),

    // Strong / em
    strong: ({ children }: any) => (
      <strong className="font-semibold text-gray-50">{children}</strong>
    ),
    em: ({ children }: any) => (
      <em className="italic text-gray-200">{children}</em>
    ),
  }

  return components
}

function ForkIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 16 16" fill="currentColor">
      <path d="M5 3.25a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0zm0 2.122a2.25 2.25 0 1 0-1.5 0v.878A2.25 2.25 0 0 0 5.75 8.5h1.5v2.128a2.251 2.251 0 1 0 1.5 0V8.5h1.5a2.25 2.25 0 0 0 2.25-2.25v-.878a2.25 2.25 0 1 0-1.5 0v.878a.75.75 0 0 1-.75.75h-4.5A.75.75 0 0 1 5 6.25v-.878zm3.75 7.378a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0zm3-8.75a.75.75 0 1 1-1.5 0 .75.75 0 0 1 1.5 0z" />
    </svg>
  )
}


function SparkleIcon() {
  return (
    <svg width="8" height="8" viewBox="0 0 16 16" fill="currentColor">
      <path d="M7.657 6.247c.11-.33.576-.33.686 0l.645 1.937a2.89 2.89 0 0 0 1.829 1.828l1.936.645c.33.11.33.576 0 .686l-1.937.645a2.89 2.89 0 0 0-1.828 1.829l-.645 1.936a.361.361 0 0 1-.686 0l-.645-1.937a2.89 2.89 0 0 0-1.828-1.828l-1.937-.645a.361.361 0 0 1 0-.686l1.937-.645a2.89 2.89 0 0 0 1.828-1.828l.645-1.937zM3.794 1.148a.217.217 0 0 1 .412 0l.387 1.162c.173.518.579.924 1.097 1.097l1.162.387a.217.217 0 0 1 0 .412l-1.162.387A1.734 1.734 0 0 0 4.593 5.69l-.387 1.162a.217.217 0 0 1-.412 0L3.407 5.69A1.734 1.734 0 0 0 2.31 4.593l-1.162-.387a.217.217 0 0 1 0-.412l1.162-.387A1.734 1.734 0 0 0 3.407 2.31l.387-1.162zM10.863.099a.145.145 0 0 1 .274 0l.258.774c.115.346.386.617.732.732l.774.258a.145.145 0 0 1 0 .274l-.774.258a1.156 1.156 0 0 0-.732.732l-.258.774a.145.145 0 0 1-.274 0l-.258-.774a1.156 1.156 0 0 0-.732-.732L9.1 2.137a.145.145 0 0 1 0-.274l.774-.258c.346-.115.617-.386.732-.732L10.863.1z" />
    </svg>
  )
}

const PHASE_LABEL = { sending: 'Sending', thinking: 'Thinking', writing: 'Writing' } as const

/**
 * Before any text: what the model is doing, with a timer once it takes a while.
 * After text has started: three dots under it, meaning more is on the way.
 */
function StreamIndicator({ status, hasText }: { status: StreamStatus; hasText: boolean }) {
  if (hasText && status.phase === 'writing') {
    return (
      <div className="flex gap-1 pt-1 pb-2" role="status" aria-label="Claude is still writing">
        <span className="typing-dot" />
        <span className="typing-dot [animation-delay:150ms]" />
        <span className="typing-dot [animation-delay:300ms]" />
      </div>
    )
  }
  return (
    <div className="flex items-center gap-2 py-1 font-sans text-sm" role="status">
      <span className="thinking-pulse" aria-hidden="true" />
      <span className="text-shimmer font-medium">{PHASE_LABEL[status.phase]}</span>
      {status.since > 0 && <Elapsed since={status.since} />}
    </div>
  )
}

/** Seconds since `since`, shown after the first few so quick replies don't flash a counter. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = Math.floor((now - since) / 1000)
  if (seconds < 3) return null
  return <span className="text-xs text-gray-500 tabular-nums">{seconds}s</span>
}

/** Last paragraph of a streaming reasoning summary, without markdown emphasis. */
function latestParagraph(summary: string) {
  const paragraphs = summary.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
  return (paragraphs[paragraphs.length - 1] ?? '').replace(/\*\*|__/g, '')
}

/** While Deep discussion reasons: the status line plus the newest part of its reasoning summary. */
function LiveThought({ status }: { status: StreamStatus }) {
  return (
    <div className="py-1 font-sans" role="status">
      <div className="flex items-center gap-2 text-sm">
        <span className="thinking-pulse" aria-hidden="true" />
        <span className="text-shimmer font-medium">Thinking</span>
        <Elapsed since={status.since} />
      </div>
      <p className="mt-1.5 ml-[1.1rem] text-sm text-gray-500 leading-snug line-clamp-3">
        {latestParagraph(status.thought ?? '')}
      </p>
    </div>
  )
}

const thoughtComponents = {
  p: ({ children }: { children?: React.ReactNode }) => <p className="mb-2 last:mb-0">{children}</p>,
  strong: ({ children }: { children?: React.ReactNode }) => (
    <strong className="font-medium text-gray-400">{children}</strong>
  ),
}

/** After the reply has started: the full reasoning summary, folded away by default. */
function ThoughtDisclosure({ thought }: { thought: ThinkingSummary }) {
  const [open, setOpen] = useState(false)
  const seconds = Math.round(thought.ms / 1000)
  return (
    <div className="mb-3 font-sans">
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1 text-sm text-gray-500 hover:text-gray-300 transition-colors"
      >
        {seconds > 0 ? `Thought for ${seconds}s` : 'How Claude reasoned'}
        <ChevronRightIcon className={`transition-transform ${open ? 'rotate-90' : ''}`} />
      </button>
      {open && (
        <div className="mt-2 pl-3 border-l-2 border-gray-800 text-sm text-gray-500 leading-relaxed">
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={thoughtComponents}>
            {thought.summary}
          </ReactMarkdown>
        </div>
      )}
    </div>
  )
}
