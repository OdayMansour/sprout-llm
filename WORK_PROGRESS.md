# Work Progress

## Status: v3 — modernised + UI overhaul (2026-12-13), not yet committed

## What Sprout is
A React/TypeScript chat app for learning with Claude, built around conversation branching:
highlight any passage of a reply to ask about it in place ("Ask here") or fork a new thread
that inherits the history up to that reply. Sessions, threads and forks show in a sidebar
tree with breadcrumbs. Bring-your-own API key, stored in the browser; installable as a PWA.

## Feature set
- **Response types** (chosen on the empty chat, fixed once the conversation starts; shown in the top bar):
  - Quick-fire: `claude-haiku-5-5`, effort low, max_tokens 8000
  - Water cooler: `claude-sonnet-5-5`, effort low, max_tokens 16000
  - Deep discussion: `claude-sonnet-5-5`, effort high, max_tokens 64000
  - Each has its own system prompt (shared base + style section) in `src/utils/modes.ts`.
    Last-used type is the default for the next new conversation (localStorage `response-mode`).
    Sessions from before v3 have no mode and run as Water cooler.
- **Forks & "Ask here"**: the highlighted passage goes into the user turn as a
  `<highlighted_passage>` block (stored on the message as `passage`), never into the system
  prompt, so forks share the parent's cache. The passage quote now shows on "Ask here" messages too.
- **Prompt caching**: top-level automatic caching, `ttl: '1h'`, on every chat request.
- **Refusals**: Sonnet modes send `fallbacks: 'default'` (beta `server-side-fallback-2026-07-01`);
  a `refusal` stop reason shows a notice with the category. `max_tokens` cut-offs are flagged too.
- **Titles**: always Haiku 5.5, effort low, max_tokens 1024, reads the text block (not
  `content[0]`), cleans quotes/punctuation, falls back to the question's opening words.
- **Storage**: IndexedDB (`src/utils/db.ts`, db `sprout`, stores `sessions`, `threads`, `meta`,
  `metrics`). Saves are debounced (400 ms) and write only changed threads; flushed on
  pagehide/visibilitychange. Any old localStorage `sprout` data is merged in on load and the key
  removed. `navigator.storage.persist()` is requested only when running as an installed PWA.
  The API key and small preferences stay in localStorage.
- **Developer panel** (small "Dev" button in the top bar, `src/components/DevPanel.tsx`): every
  billed request (chat + title) is logged locally with token usage, cache read/write, pause since
  the previous request on the same conversation path, mode, stop reason. Shows spend vs no-cache
  vs an estimated 5-minute-TTL cost, by response type, pause distribution, latest requests,
  Export JSON, Clear.

## UI (overhauled 2026-12-13)
- **Sidebar** (`Sidebar.tsx`, replaces ThreadTree): brand + close, "New chat" button, search
  (titles, fork passages, questions asked), conversations grouped by last activity (Today,
  Yesterday, Previous 7/30 days, then month). One click opens a conversation at the thread you
  were last in (`Session.lastThreadId`). Fork tree only for conversations with forks (chevron
  toggles; the active one opens by default), with own-question counts. "⋯" menu per row
  (always visible on touch): Rename / Delete for conversations, Delete for forks. Deletes are
  immediate with a 6 s Undo toast (`DeletedSnapshot` + `RESTORE`). Footer: API key (click twice
  to remove) and Developer (the usage panel).
- **Empty sessions**: "New chat" reuses an untouched session; untouched non-active sessions are
  pruned on load (`PRUNE_EMPTY_SESSIONS`) and hidden from the list.
- **Header** (`Header.tsx`, replaces BreadcrumbNav + top bar): one row. Desktop: breadcrumbs
  (conversation title › fork passages, middle collapsed past 4). Mobile: back-to-parent arrow +
  current label. Response-type pill on the right.
- **Chat**: in forks, inherited history collapses to the reply the fork came from ("Show N
  earlier messages"), then a "Forked here · Back to …" divider. Removed the fork banner and
  the per-bubble "Return from fork" button. Lighter input card with dark send button.
- **Layout**: desktop sidebar collapsible (remembered in localStorage `sidebar-collapsed`,
  animated width, `inert` when hidden); mobile drawer closes after navigation, on backdrop tap
  or Escape. `h-dvh`, safe-area padding, `pointer-coarse:` larger touch targets.
- **Mobile keyboard**: the app frame is `position: fixed`, sized and offset to
  `window.visualViewport` (`--app-height` / `--app-top`, set in `useVisualViewportFrame` in
  App.tsx), so when the keyboard opens only the chat area shrinks and the header stays on screen.
  The drawer, backdrop and undo toast are `absolute` inside that frame. The viewport meta also has
  `interactive-widget=resizes-content` (Android Chrome). Opening the drawer blurs the input first.
  Verified by simulating the viewport values in the dev browser, not yet on a real phone.
- **New-chat picker**: three cards with descriptions from `sm` up; on phones a compact row of
  three with the chosen style's description underneath, centered in the space above the input,
  so it fits above the keyboard. The "Highlight text…" hint is hidden on empty chats.
- **Streaming** (2026-12-13): tokens go into `BlockReveal` (`utils/reveal.ts`), which releases
  text to state a whole line at a time (paragraph, list item, heading, code line; a long line
  at its last finished sentence after 1.2 s; at most ~8 releases/s; never splitting a
  `<fork-suggest>` tag). MessageBubble memoizes its parsed markdown, so finished messages don't
  re-render while another streams. `streamChat` reports phases from stream events
  (`onPhase`: sending → thinking on a thinking block start → writing on a text block start);
  the bubble shows "Sending" / "Thinking · Ns" (counter after 3 s) before text, then three
  dots under the text while more is coming. Auto-scroll follows the reply only while the
  reader is at the bottom; scrolling up stops it and shows a "Follow reply" / "Latest" button.
  Tested with a fake SSE stream in the dev browser (thinking 4 s then 1 KB in 4-char chunks:
  8 screen updates instead of ~260), not yet against the real API.
- **Reasoning summaries (Deep discussion only)**: `thinkingSummary` in modes.ts sends
  `thinking: {type: 'adaptive', display: 'summarized'}` (no extra cost; only reply text is sent
  back, so caching is unaffected). `thinking_delta` text goes to `onThinking`; while thinking, the
  bubble shows the newest summary paragraph under "Thinking · Ns" (updated at most every
  150 ms). Once the reply starts it folds into a "Thought for Ns" toggle above the reply, and is
  saved as `Message.thinking {summary, ms}`. Tested with a fake stream, not the real API: the
  real summaries' format and length may need styling tweaks.
- **Shortcuts**: ⌘/Ctrl+K search, ⌘/Ctrl+Shift+O new chat (focuses the input on desktop).
- Icons are a small inline set in `components/icons.tsx` (no icon library).

## Caching decision (2026-12-13)
Modelled in `cache_math.py` (session scratchpad, not in repo). Caching saves ~20–50% of the
total bill on 10–20 turn chats, little on 4-turn chats (output dominates). A 5-minute entry that
expires re-writes the whole history at 1.25× (worse than no cache); a 1-hour entry costs 2× on the
new part only. Break-even: if more than ~7–14% of pauses exceed 5 min, 1-hour wins. Forking
makes long pauses on the parent thread common → **chose 1-hour TTL**. The user wants to review the
Developer panel after a few days of real use and revisit the TTL then.

## Project structure
```
src/
  types/index.ts                — Session (+mode), Thread, Message (+passage), TokenUsage (+cache fields), UsageRecord
  context/ConversationContext.tsx — async IndexedDB load, reducer, debounced diff saves, SET_SESSION_MODE
  utils/api.ts                  — streamChat (beta stream, caching, effort, fallbacks, usage capture incl. aborts), generateTitle, friendlyError
  utils/modes.ts                — the three response types and their system prompts
  utils/pricing.ts              — per-model prices; actual / no-cache / 5-minute-estimate cost
  utils/db.ts                   — IndexedDB wrapper, legacy migration, usage metrics
  utils/suggestions.ts          — <fork-suggest> tag parsing
  components/
    App.tsx (src/App.tsx)       — layout, sidebar/drawer state, shortcuts, undo toast, API key gate
    Sidebar.tsx                 — conversation list, search, fork tree, row menus
    Header.tsx                  — breadcrumbs / mobile back, response-type pill
    icons.tsx                   — inline SVG icons
    ChatContainer.tsx           — send/stream/retry, forks, inherited-history collapse, mode picker, metrics
    DevPanel.tsx                — Developer usage/caching panel
    MessageBubble.tsx, ForkPopup.tsx, SuggestionPopup.tsx, ApiKeyInput.tsx
public/ manifest.json, sw.js (passthrough service worker)
```

## Dependencies (bumped 2026-12-13)
@anthropic-ai/sdk 1.20 (API version 2026-10-21), React 19.3, Vite 8, @vitejs/plugin-react 6,
Tailwind 4.3, TypeScript 7 (needed `src/vite-env.d.ts`), uuid 14 (ships its own types;
@types/uuid removed). `npm run build` passes; Vite warns the main chunk is ~1.07 MB (283 KB gzip).

## Verification done
Browser preview with a stubbed `fetch` (fake API that simulates prefix caching): migration from
localStorage, mode picker, request shapes per mode, title cleanup, follow-up reads full prior
prefix, "Ask here" re-sent byte-identically, fork from an older reply reads the parent's cached
prefix, Dev panel numbers, persistence across reload, 401 message + Retry, refusal notice.
**Not verified against the real API** (no key in the dev browser): first real use should confirm
`cache_read_input_tokens` > 0 on turn 2 in the Dev panel.

## Dev server
```bash
npm run dev   # :5173
```

## Possible next steps
- Review Dev panel after a few days; revisit TTL (or per-mode TTL) based on the 5–60 min pause share
- Per-thread streaming state (one global flag still blocks all threads)
- Web search tool + citations for grounded answers
- Fork suggestions via structured output instead of inline tags
- Code-split the bundle (react-markdown / SDK) to clear the Vite chunk-size warning
- Inherited messages in a fork are copied without their fork marks, so passages forked from
  the parent show as plain suggestions there
- Text selection popups (ForkPopup / SuggestionPopup) weren't part of the UI overhaul
