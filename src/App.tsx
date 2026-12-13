import { useState, useRef, useCallback, useEffect } from 'react'
import { ConversationProvider, useConversation } from './context/ConversationContext'
import { ChatContainer } from './components/ChatContainer'
import { Sidebar } from './components/Sidebar'
import { Header } from './components/Header'
import { ApiKeyInput } from './components/ApiKeyInput'
import { DevPanel } from './components/DevPanel'
import type { DeletedSnapshot } from './types'

const DESKTOP_QUERY = '(min-width: 768px)'
const COLLAPSED_KEY = 'sidebar-collapsed'
const UNDO_MS = 6000

function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(() => window.matchMedia(DESKTOP_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia(DESKTOP_QUERY)
    const onChange = () => setIsDesktop(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return isDesktop
}

/**
 * Keeps the app frame matched to the part of the screen the user can see. When a phone
 * keyboard opens, iOS Safari (and Android Chrome without interactive-widget support) doesn't
 * shrink the page — it slides the whole page up, pushing the header off-screen. Sizing the
 * frame to the visual viewport and pinning it to the visible top means only the chat area
 * shrinks and the header and sidebar button stay reachable.
 */
function useVisualViewportFrame() {
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const root = document.documentElement.style
    let frame = 0
    const update = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        // Pinch-zoomed: let the browser pan the page normally
        if (vv.scale > 1.01) {
          root.removeProperty('--app-height')
          root.removeProperty('--app-top')
          return
        }
        root.setProperty('--app-height', `${Math.round(vv.height)}px`)
        root.setProperty('--app-top', `${Math.round(vv.offsetTop)}px`)
      })
    }
    update()
    vv.addEventListener('resize', update)
    vv.addEventListener('scroll', update)
    return () => {
      cancelAnimationFrame(frame)
      vv.removeEventListener('resize', update)
      vv.removeEventListener('scroll', update)
    }
  }, [])
}

function AppContent() {
  const [apiKey, setApiKey] = useState<string>(() => localStorage.getItem('anthropic-api-key') ?? '')
  const isDesktop = useIsDesktop()
  // Desktop: a docked sidebar the user can collapse (remembered). Mobile: a drawer, closed by default.
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem(COLLAPSED_KEY) === '1')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [devOpen, setDevOpen] = useState(false)
  const [undo, setUndo] = useState<DeletedSnapshot | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const { newSession, restore } = useConversation()
  useVisualViewportFrame()

  const sidebarVisible = isDesktop ? !collapsed : drawerOpen

  const openSidebar = useCallback(() => {
    if (window.matchMedia(DESKTOP_QUERY).matches) {
      setCollapsed(false)
      localStorage.setItem(COLLAPSED_KEY, '0')
    } else {
      // Close the keyboard first, so the drawer gets the full screen height
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      setDrawerOpen(true)
    }
  }, [])

  const closeSidebar = useCallback(() => {
    if (window.matchMedia(DESKTOP_QUERY).matches) {
      setCollapsed(true)
      localStorage.setItem(COLLAPSED_KEY, '1')
    } else {
      setDrawerOpen(false)
    }
  }, [])

  // After picking a thread on mobile, get the drawer out of the way
  const handleNavigate = useCallback(() => {
    if (!window.matchMedia(DESKTOP_QUERY).matches) setDrawerOpen(false)
  }, [])

  const closeDev = useCallback(() => setDevOpen(false), [])

  // Undo toast for deletes
  useEffect(() => {
    if (!undo) return
    const timer = setTimeout(() => setUndo(null), UNDO_MS)
    return () => clearTimeout(timer)
  }, [undo])

  // Keyboard shortcuts: ⌘/Ctrl+K search, ⌘/Ctrl+Shift+O new chat
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey)) return
      const key = e.key.toLowerCase()
      if (key === 'k' && !e.shiftKey) {
        e.preventDefault()
        openSidebar()
        requestAnimationFrame(() => searchRef.current?.focus())
      } else if (key === 'o' && e.shiftKey) {
        e.preventDefault()
        newSession()
        handleNavigate()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openSidebar, newSession, handleNavigate])

  // Escape closes the mobile drawer
  useEffect(() => {
    if (!drawerOpen) return
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setDrawerOpen(false)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawerOpen])

  function handleApiKey(key: string) {
    localStorage.setItem('anthropic-api-key', key)
    setApiKey(key)
  }

  if (!apiKey) {
    return <ApiKeyInput onApiKey={handleApiKey} />
  }

  return (
    <div
      className="fixed inset-x-0 flex bg-gray-950 text-gray-100 overflow-hidden"
      style={{ top: 'var(--app-top, 0px)', height: 'var(--app-height, 100dvh)' }}
    >
      {/* Mobile backdrop */}
      {!isDesktop && (
        <div
          onClick={() => setDrawerOpen(false)}
          aria-hidden="true"
          className={`absolute inset-0 z-30 bg-black/30 transition-opacity duration-200 ${
            drawerOpen ? 'opacity-100' : 'opacity-0 pointer-events-none'
          }`}
        />
      )}

      <aside
        inert={!sidebarVisible}
        className={
          isDesktop
            ? `flex-shrink-0 overflow-hidden transition-[width] duration-200 ease-out ${collapsed ? 'w-0' : 'w-72'}`
            : `absolute inset-y-0 left-0 z-40 w-[85vw] max-w-80 shadow-2xl transition-transform duration-200 ease-out ${
                drawerOpen ? 'translate-x-0' : '-translate-x-full'
              }`
        }
      >
        {/* Fixed inner width so content doesn't reflow while the desktop sidebar animates */}
        <div className={isDesktop ? 'w-72 h-full' : 'w-full h-full'}>
          <Sidebar
            searchRef={searchRef}
            onNavigate={handleNavigate}
            onDeleted={setUndo}
            onClose={closeSidebar}
            onOpenDev={() => setDevOpen(true)}
            onChangeKey={() => {
              localStorage.removeItem('anthropic-api-key')
              setApiKey('')
            }}
          />
        </div>
      </aside>

      <main className="flex-1 flex flex-col min-w-0">
        <Header showSidebarButton={!sidebarVisible} onOpenSidebar={openSidebar} />
        <div className="flex-1 min-h-0">
          <ChatContainer apiKey={apiKey} />
        </div>
      </main>

      {undo && (
        <div
          role="status"
          className="absolute z-50 left-1/2 -translate-x-1/2 bottom-24 flex items-center gap-3 pl-4 pr-1.5 py-1.5 rounded-full bg-gray-100 text-gray-950 text-sm shadow-xl"
        >
          {undo.label}
          <button
            onClick={() => {
              restore(undo)
              setUndo(null)
            }}
            className="px-3 py-1 rounded-full font-medium text-amber-300 hover:bg-white/10"
          >
            Undo
          </button>
        </div>
      )}

      {devOpen && <DevPanel onClose={closeDev} />}
    </div>
  )
}

export default function App() {
  return (
    <ConversationProvider>
      <AppContent />
    </ConversationProvider>
  )
}
