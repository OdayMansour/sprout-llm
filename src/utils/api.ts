import Anthropic from '@anthropic-ai/sdk'
import type { Message, TokenUsage } from '../types'
import { HAIKU, type ModeConfig } from './modes'

function getClient(apiKey: string) {
  // Bring-your-own-key app: the key lives in the user's browser and is sent only to the Anthropic API
  return new Anthropic({ apiKey, dangerouslyAllowBrowser: true })
}

// One-hour cache: Sprout's pauses (reading long replies, side trips into forks) often
// exceed five minutes, and a 5-minute entry that expires costs more than no cache at all.
// Automatic caching moves the breakpoint to the end of each request, so every turn reads
// the previous turn's prefix and writes only the new messages.
const CACHE: Anthropic.CacheControlEphemeral = { type: 'ephemeral', ttl: '1h' }

/**
 * The text sent to the API for a user turn. A question about a highlighted passage
 * carries the passage in the turn itself — never in the system prompt — so the
 * system prompt, and every cached prefix behind it, stays identical across forks.
 * Must be deterministic: the same message has to produce the same bytes on every
 * later request, or the cache misses from that point on.
 */
export function userTurnText(question: string, passage?: string): string {
  if (!passage) return question
  return `<highlighted_passage>\n${passage}\n</highlighted_passage>\n\n${question}`
}

export function toApiMessages(messages: Message[]): Anthropic.Beta.BetaMessageParam[] {
  return messages
    .filter((m) => !m.streaming && m.content.trim())
    .map((m) => ({
      role: m.role,
      content: m.role === 'user' ? userTurnText(m.content, m.passage) : m.content,
    }))
}

interface RawUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number } | null
}

function toTokenUsage(model: string, u: RawUsage): TokenUsage {
  const written = u.cache_creation_input_tokens ?? 0
  return {
    model,
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheRead: u.cache_read_input_tokens ?? 0,
    // Without a TTL breakdown, attribute writes to the TTL this app requests
    cacheWrite5m: u.cache_creation ? u.cache_creation.ephemeral_5m_input_tokens : 0,
    cacheWrite1h: u.cache_creation ? u.cache_creation.ephemeral_1h_input_tokens : written,
  }
}

export interface StreamResult {
  usage: TokenUsage | null
  thinkingTokens?: number
  stopReason: string | null
  refusalCategory?: string | null
  aborted: boolean
}

/** What the model is doing right now, for the status shown before and while text arrives. */
export type StreamPhase = 'sending' | 'thinking' | 'writing'
export interface StreamStatus {
  phase: StreamPhase
  since: number
  /** Reasoning summary streamed so far (modes with thinkingSummary only) */
  thought?: string
  /** How long the model reasoned, once it has moved on to writing */
  thoughtMs?: number
}

export interface StreamCallbacks {
  onPhase?: (phase: StreamPhase) => void
  onThinking?: (text: string) => void
  onChunk: (text: string) => void
  onDone: (result: StreamResult) => void
  onError: (err: Error) => void
}

export function friendlyError(err: unknown): Error {
  if (err instanceof Anthropic.AuthenticationError) {
    return new Error('Your API key was rejected. Use "Change Key" to enter a new one.')
  }
  if (err instanceof Anthropic.PermissionDeniedError) {
    return new Error("Your API key doesn't have access to this model.")
  }
  if (err instanceof Anthropic.RateLimitError) {
    return new Error('Rate limited by the Anthropic API. Wait a moment, then retry.')
  }
  if (err instanceof Anthropic.APIConnectionError) {
    return new Error("Couldn't reach the Anthropic API. Check your connection, then retry.")
  }
  if (err instanceof Anthropic.APIError && err.status === 529) {
    return new Error('Claude is overloaded right now. Retry in a moment.')
  }
  return err instanceof Error ? err : new Error(String(err))
}

function isAbort(err: unknown): boolean {
  return err instanceof Anthropic.APIUserAbortError || (err instanceof Error && err.name === 'AbortError')
}

export async function streamChat(
  apiKey: string,
  mode: ModeConfig,
  messages: Message[],
  callbacks: StreamCallbacks,
  abortSignal?: AbortSignal,
) {
  const apiMessages = toApiMessages(messages)
  if (apiMessages.length === 0) {
    callbacks.onError(new Error('No messages to send'))
    return
  }

  // Usage seen so far, so an aborted stream still records what was billed
  let model = mode.model
  let started: RawUsage | null = null
  let latestOutput = 0

  try {
    const stream = getClient(apiKey).beta.messages.stream(
      {
        model: mode.model,
        max_tokens: mode.maxTokens,
        system: mode.system,
        messages: apiMessages,
        output_config: { effort: mode.effort },
        // Summaries come back as thinking text; replies sent back to the API carry only their
        // text, so this doesn't change what gets cached
        ...(mode.thinkingSummary ? { thinking: { type: 'adaptive' as const, display: 'summarized' as const } } : {}),
        cache_control: CACHE,
        // If Sonnet 5.5's safety classifiers decline, the API re-runs the request on a fallback model
        ...(mode.refusalFallback
          ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
          : {}),
      },
      { signal: abortSignal },
    )

    for await (const event of stream) {
      if (event.type === 'message_start') {
        model = event.message.model
        started = event.message.usage
      } else if (event.type === 'content_block_start') {
        // Thinking blocks arrive with their text omitted, but their start tells us the model is reasoning
        if (event.content_block.type === 'thinking' || event.content_block.type === 'redacted_thinking') {
          callbacks.onPhase?.('thinking')
        } else if (event.content_block.type === 'text') {
          callbacks.onPhase?.('writing')
        }
      } else if (event.type === 'message_delta') {
        latestOutput = event.usage.output_tokens
      } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
        callbacks.onChunk(event.delta.text)
      } else if (event.type === 'content_block_delta' && event.delta.type === 'thinking_delta' && event.delta.thinking) {
        callbacks.onThinking?.(event.delta.thinking)
      }
    }

    const final = await stream.finalMessage()
    callbacks.onDone({
      usage: toTokenUsage(final.model, final.usage),
      thinkingTokens: final.usage.output_tokens_details?.thinking_tokens,
      stopReason: final.stop_reason,
      refusalCategory: final.stop_reason === 'refusal' ? (final.stop_details?.category ?? null) : undefined,
      aborted: false,
    })
  } catch (err) {
    if (isAbort(err)) {
      // User pressed stop: keep the partial reply; input was billed if the stream had started
      callbacks.onDone({
        usage: started ? toTokenUsage(model, { ...started, output_tokens: latestOutput }) : null,
        stopReason: null,
        aborted: true,
      })
      return
    }
    callbacks.onError(friendlyError(err))
  }
}

/** Fallback label from the question itself: first few words, cut at a word boundary. */
function titleFromQuestion(question: string): string {
  const words = question.replace(/\s+/g, ' ').trim().split(' ')
  let title = ''
  for (const w of words) {
    if ((title + ' ' + w).trim().length > 40) break
    title = (title + ' ' + w).trim()
  }
  return title || question.slice(0, 40)
}

function cleanTitle(raw: string): string {
  const line = raw.trim().split('\n')[0] ?? ''
  return line
    .replace(/^(title|topic|label)\s*:\s*/i, '')
    .replace(/^["'“”‘’*#\s]+|["'“”‘’*.!?:\s]+$/g, '')
    .slice(0, 60)
}

/**
 * Short topic label for a new conversation. Always on Haiku at low effort: it is
 * cosmetic, so it should be fast and nearly free whatever mode the chat is in.
 * Never throws; falls back to the opening words of the question.
 */
export async function generateTitle(
  apiKey: string,
  question: string,
): Promise<{ title: string; usage: TokenUsage | null }> {
  try {
    const response = await getClient(apiKey).messages.create({
      model: HAIKU,
      // Generous: Haiku 5.5 thinks by default, and thinking counts against max_tokens
      max_tokens: 1024,
      output_config: { effort: 'low' },
      messages: [
        {
          role: 'user',
          content: `Write a 2–5 word topic label for a conversation that opens with the question below. Reply with the label only: no quotes, no trailing punctuation.\n\n<question>\n${question}\n</question>`,
        },
      ],
    })
    const usage = toTokenUsage(response.model, response.usage)
    const text = response.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? ''
    const title = cleanTitle(text)
    return { title: title || titleFromQuestion(question), usage }
  } catch {
    return { title: titleFromQuestion(question), usage: null }
  }
}
