# sprout-llm

Highlight any part of a Claude response and branch off into a new sub-conversation — without losing the thread you came from.

---

**Use it now with your own Claude API Key** (the key is stored locally and isn't sent to any servers): https://sprout.oday.site

**Add it as a Progressive Web App** (Add to Home Screen) to persist the key longer than 7 days. 

---

Most chat interfaces are a single linear thread. The moment a response sparks a follow-up question, you either interrupt the current conversation or lose context trying to start a new one. This app lets you highlight any passage in a response and fork it into its own focused thread, while the original conversation stays intact. Navigate between threads via breadcrumbs and a sidebar tree, and jump back to any point in the hierarchy at any time.

## Features

- **Three response types** — pick per conversation: *Quick-fire* (Haiku 5.5, short and fast), *Water cooler* (Sonnet 5.5, low effort, conversational), *Deep discussion* (Sonnet 5.5, high effort, rigorous), each with its own system prompt
- **Fork from any response** — select text in an assistant message to open a popup; choose to ask in the current thread or fork into a new one with a custom or default question
- **AI-suggested fork points** — Claude proactively underlines passages worth exploring; click any underline to get an "Ask here" or "New thread" popup with a pre-filled question
- **Tree navigation** — sidebar shows all sessions and their forked threads; breadcrumb bar shows where you are in the hierarchy
- **Inherited context** — forked threads carry the full parent conversation history so Claude always has context
- **Persistent sessions** — conversations saved in IndexedDB (migrated automatically from older localStorage saves); installable as a PWA to prevent eviction
- **Prompt caching** — 1-hour cache on every conversation and fork; a Developer panel (the small "Dev" button) shows local cost metrics: spend, savings vs no cache, and a 5-minute-cache estimate

## Stack

- React 19 + TypeScript + Vite
- Tailwind CSS v4
- `@anthropic-ai/sdk` 1.x (streaming, prompt caching, `claude-haiku-5-5`, `claude-sonnet-5-5`)
- `uuid`, IndexedDB

## Getting started

```bash
npm install
npm run dev
```

Enter your Anthropic API key in the UI when prompted. The key is stored in localStorage and never sent anywhere except the Anthropic API.

Add to Home Screen as a Progressive Web App to let your API key persist for longer than 7 days.

## How forking works

1. **Manual fork** — select any text in an assistant response. A popup appears with two options:
   - **✦ Ask here** — sends the question to the current thread
   - **⑂ New thread** — opens a forked thread with all previous messages as context

2. **AI suggestions** — after each response, Claude suggests 2–3 passages worth exploring (underlined in teal). Clicking one shows the same popup with a pre-filled question.

3. In both cases the question defaults to `Explain: "<selected passage>"`, or you can type a custom question before sending.
