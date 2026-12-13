import type { TokenUsage } from '../types'

// USD per million tokens. Cache writes: 1.25x input (5-minute TTL), 2x input (1-hour TTL).
// Cache reads are model-specific (0.05x on Sonnet 5.5, 0.1x on Haiku 5.5).
// Check https://platform.claude.com/docs/en/about-claude/pricing when models change.
interface Price {
  input: number
  output: number
  cacheRead: number
}

const PRICES: Record<string, Price> = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 }, // prompts up to 100K tokens
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2 }, // refusal fallback target
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5 },
}

// Haiku 5.5 bills prompts above 100K tokens at a higher rate ($0.50 / $2.50)
const HAIKU_LONG_PROMPT_MULTIPLIER = 5

export function priceFor(model: string, totalInputTokens = 0): Price | null {
  const p = PRICES[model]
  if (!p) return null
  if (model === 'claude-haiku-5-5' && totalInputTokens > 100_000) {
    return {
      input: p.input * HAIKU_LONG_PROMPT_MULTIPLIER,
      output: p.output * HAIKU_LONG_PROMPT_MULTIPLIER,
      cacheRead: p.cacheRead * HAIKU_LONG_PROMPT_MULTIPLIER,
    }
  }
  return p
}

export function totalInput(u: TokenUsage): number {
  return u.inputTokens + (u.cacheWrite5m ?? 0) + (u.cacheWrite1h ?? 0) + (u.cacheRead ?? 0)
}

/** What this request actually cost. */
export function actualCost(u: TokenUsage): number | null {
  const p = priceFor(u.model, totalInput(u))
  if (!p) return null
  return (
    (u.inputTokens * p.input +
      (u.cacheWrite5m ?? 0) * p.input * 1.25 +
      (u.cacheWrite1h ?? 0) * p.input * 2 +
      (u.cacheRead ?? 0) * p.cacheRead +
      u.outputTokens * p.output) /
    1_000_000
  )
}

/** What the same request would have cost with caching off. */
export function noCacheCost(u: TokenUsage): number | null {
  const p = priceFor(u.model, totalInput(u))
  if (!p) return null
  return (totalInput(u) * p.input + u.outputTokens * p.output) / 1_000_000
}

/**
 * Estimate of the same request under a 5-minute TTL. If the previous request on
 * this prefix started within 5 minutes, it would have read the same tokens and
 * written the new part at 1.25x; otherwise the whole cached prefix is re-written.
 */
export function fiveMinuteCost(u: TokenUsage, gapMs: number | null): number | null {
  const p = priceFor(u.model, totalInput(u))
  if (!p) return null
  const written = (u.cacheWrite5m ?? 0) + (u.cacheWrite1h ?? 0)
  const read = u.cacheRead ?? 0
  const warm = gapMs !== null && gapMs <= 5 * 60_000
  const inputCost = warm
    ? read * p.cacheRead + written * p.input * 1.25
    : (read + written) * p.input * 1.25
  return (inputCost + u.inputTokens * p.input + u.outputTokens * p.output) / 1_000_000
}

export function fmtUsd(usd: number): string {
  if (usd === 0) return '$0'
  if (Math.abs(usd) < 0.001) return `${usd < 0 ? '-' : ''}< $0.001`
  if (Math.abs(usd) < 0.01) return `$${usd.toFixed(4)}`
  if (Math.abs(usd) < 10) return `$${usd.toFixed(3)}`
  return `$${usd.toFixed(2)}`
}
