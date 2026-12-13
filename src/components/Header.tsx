import { useConversation } from '../context/ConversationContext'
import { MODES, sessionMode } from '../utils/modes'
import { sessionTitle } from './Sidebar'
import { ChevronLeftIcon, ChevronRightIcon, ForkIcon, SidebarIcon } from './icons'
import type { Thread } from '../types'

interface Props {
  showSidebarButton: boolean
  onOpenSidebar: () => void
}

/** One row: sidebar toggle, where you are (breadcrumbs), and the conversation's response type. */
export function Header({ showSidebarButton, onOpenSidebar }: Props) {
  const { state, activeThread, activeSession, getThreadPath, setActiveThread } = useConversation()
  const path = getThreadPath(state.activeThreadId)
  const parent = activeThread.parentThreadId ? state.threads[activeThread.parentThreadId] : undefined
  const started = (activeSession && state.threads[activeSession.rootThreadId]?.messages.length) || 0

  const label = (t: Thread) =>
    t.parentThreadId === null ? (activeSession ? sessionTitle(activeSession, state.threads) : 'New chat') : t.forkContext || 'Fork'

  // Long paths: first crumb, an ellipsis, then the last two
  const crumbs: (Thread | null)[] = path.length > 4 ? [path[0], null, ...path.slice(-2)] : path

  return (
    <header className="flex items-center gap-1 h-12 px-2 md:px-3 border-b border-gray-700/50 bg-gray-950/90 backdrop-blur flex-shrink-0">
      {showSidebarButton && (
        <button
          onClick={onOpenSidebar}
          aria-label="Open sidebar"
          title="Open sidebar"
          className="grid place-items-center w-9 h-9 rounded-md text-gray-500 hover:text-gray-200 hover:bg-gray-900 flex-shrink-0"
        >
          <SidebarIcon />
        </button>
      )}

      {/* Mobile: back to the parent thread + current location */}
      <div className="flex md:hidden items-center gap-1 min-w-0 flex-1">
        {parent && (
          <button
            onClick={() => setActiveThread(parent.id)}
            aria-label={`Back to ${label(parent)}`}
            className="grid place-items-center w-9 h-9 rounded-md text-gray-400 hover:text-gray-200 hover:bg-gray-900 flex-shrink-0"
          >
            <ChevronLeftIcon size={16} />
          </button>
        )}
        <span className={`truncate text-sm font-medium text-gray-200 ${parent ? 'italic' : ''}`}>{label(activeThread)}</span>
      </div>

      {/* Desktop: breadcrumbs */}
      <nav aria-label="Thread path" className="hidden md:flex items-center gap-0.5 min-w-0 flex-1">
        {crumbs.map((t, i) => {
          const isLast = i === crumbs.length - 1
          return (
            <div key={t?.id ?? 'ellipsis'} className={`flex items-center gap-0.5 ${isLast ? 'min-w-0' : 'min-w-0 flex-shrink'}`}>
              {i > 0 && <ChevronRightIcon size={10} className="flex-shrink-0 text-gray-600" />}
              {t === null ? (
                <span className="px-1.5 text-sm text-gray-500" title={path.slice(1, -2).map(label).join(' › ')}>
                  …
                </span>
              ) : isLast ? (
                <span
                  aria-current="page"
                  title={label(t)}
                  className={`flex items-center gap-1.5 truncate px-1.5 text-sm font-medium text-gray-200 ${t.parentThreadId ? 'italic' : ''}`}
                >
                  {t.parentThreadId && <ForkIcon className="flex-shrink-0 text-amber-600 not-italic" />}
                  <span className="truncate">{label(t)}</span>
                </span>
              ) : (
                <button
                  onClick={() => setActiveThread(t.id)}
                  title={label(t)}
                  className={`truncate max-w-[14rem] px-1.5 py-1 rounded-md text-sm text-gray-500 hover:text-gray-200 hover:bg-gray-900 ${t.parentThreadId ? 'italic' : ''}`}
                >
                  {label(t)}
                </button>
              )}
            </div>
          )
        })}
      </nav>

      {started > 0 && (
        <span
          className="ml-1 flex-shrink-0 px-2 py-0.5 rounded-full border border-gray-700 text-[11px] text-gray-500"
          title="Response type for this conversation"
        >
          {MODES[sessionMode(activeSession)].label}
        </span>
      )}
    </header>
  )
}
