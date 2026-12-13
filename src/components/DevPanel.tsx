import { useEffect, useMemo, useRef, useState } from 'react'
import { listUsage, clearUsage } from '../utils/db'
import { actualCost, noCacheCost, fiveMinuteCost, totalInput, fmtUsd } from '../utils/pricing'
import { MODES } from '../utils/modes'
import type { UsageRecord } from '../types'

const FIVE_MIN = 5 * 60_000
const ONE_HOUR = 60 * 60_000

interface Row {
  record: UsageRecord
  // Time since the previous request on this thread or an ancestor (null: first on its path)
  gapMs: number | null
  actual: number
  noCache: number
  fiveMin: number
}

/** Gap to the latest earlier chat request whose cached prefix this request could read. */
function withGaps(records: UsageRecord[]): Row[] {
  const lastByThread = new Map<string, number>()
  return records.map((record) => {
    let gapMs: number | null = null
    if (record.purpose === 'chat') {
      for (const id of record.lineage) {
        const last = lastByThread.get(id)
        if (last !== undefined && (gapMs === null || record.ts - last < gapMs)) gapMs = record.ts - last
      }
      lastByThread.set(record.threadId, record.ts)
    }
    const actual = actualCost(record.usage) ?? 0
    return {
      record,
      gapMs,
      actual,
      noCache: noCacheCost(record.usage) ?? 0,
      // Titles aren't cached, so they cost the same under any TTL
      fiveMin: record.purpose === 'chat' ? (fiveMinuteCost(record.usage, gapMs) ?? 0) : actual,
    }
  })
}

interface Totals {
  requests: number
  input: number
  cacheRead: number
  output: number
  actual: number
  noCache: number
  fiveMin: number
}

function sum(rows: Row[]): Totals {
  const t: Totals = { requests: 0, input: 0, cacheRead: 0, output: 0, actual: 0, noCache: 0, fiveMin: 0 }
  for (const r of rows) {
    t.requests++
    t.input += totalInput(r.record.usage)
    t.cacheRead += r.record.usage.cacheRead ?? 0
    t.output += r.record.usage.outputTokens
    t.actual += r.actual
    t.noCache += r.noCache
    t.fiveMin += r.fiveMin
  }
  return t
}

function fmtTokens(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`
  return String(n)
}

function fmtGap(ms: number | null) {
  if (ms === null) return 'first'
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  if (ms < ONE_HOUR) return `${Math.round(ms / 60_000)}m`
  return `${(ms / ONE_HOUR).toFixed(1)}h`
}

function pct(part: number, whole: number) {
  return whole > 0 ? `${Math.round((part / whole) * 100)}%` : '—'
}

function signedUsd(n: number) {
  return `${n >= 0 ? '' : '−'}${fmtUsd(Math.abs(n))}`
}

export function DevPanel({ onClose }: { onClose: () => void }) {
  const [records, setRecords] = useState<UsageRecord[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const confirmTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    listUsage().then(setRecords).catch((e) => setError(String(e)))
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const rows = useMemo(() => (records ? withGaps(records) : []), [records])

  const groups = useMemo(() => {
    const chat = rows.filter((r) => r.record.purpose === 'chat')
    return [
      { label: 'All requests', totals: sum(rows) },
      ...(['quick', 'cooler', 'deep'] as const).map((m) => ({
        label: MODES[m].label,
        totals: sum(chat.filter((r) => r.record.mode === m)),
      })),
      { label: 'Titles', totals: sum(rows.filter((r) => r.record.purpose === 'title')) },
    ]
  }, [rows])

  const gaps = useMemo(() => {
    const chat = rows.filter((r) => r.record.purpose === 'chat')
    return {
      first: chat.filter((r) => r.gapMs === null).length,
      under5: chat.filter((r) => r.gapMs !== null && r.gapMs <= FIVE_MIN).length,
      under60: chat.filter((r) => r.gapMs !== null && r.gapMs > FIVE_MIN && r.gapMs <= ONE_HOUR).length,
      over60: chat.filter((r) => r.gapMs !== null && r.gapMs > ONE_HOUR).length,
      total: chat.length,
    }
  }, [rows])

  function exportJson() {
    const blob = new Blob([JSON.stringify(records ?? [], null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `sprout-usage-${new Date().toISOString().slice(0, 10)}.json`
    a.click()
    URL.revokeObjectURL(url)
  }

  function handleClear() {
    if (!confirmClear) {
      setConfirmClear(true)
      confirmTimer.current = setTimeout(() => setConfirmClear(false), 3000)
      return
    }
    if (confirmTimer.current) clearTimeout(confirmTimer.current)
    setConfirmClear(false)
    clearUsage().then(() => setRecords([]))
  }

  const all = groups[0].totals
  const th = 'px-2 py-1.5 text-left font-medium text-gray-500 whitespace-nowrap'
  const td = 'px-2 py-1.5 whitespace-nowrap tabular-nums'

  return (
    <div className="fixed inset-0 z-50 flex items-start md:items-center justify-center bg-black/40 p-2 md:p-6" onClick={onClose}>
      <div
        role="dialog"
        aria-label="Developer: API usage"
        className="w-full max-w-4xl max-h-full overflow-y-auto rounded-xl border border-gray-700 bg-gray-950 shadow-2xl text-gray-200"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sticky top-0 flex items-center gap-2 px-4 py-3 border-b border-gray-700/60 bg-gray-950">
          <h2 className="text-sm font-semibold text-gray-300">Developer · API usage &amp; caching</h2>
          <div className="ml-auto flex items-center gap-1.5 text-[11px]">
            <button onClick={exportJson} disabled={!records?.length} className="px-2 py-1 rounded border border-gray-700 text-gray-400 hover:text-gray-200 disabled:opacity-40">
              Export JSON
            </button>
            <button onClick={handleClear} disabled={!records?.length} className={`px-2 py-1 rounded border border-gray-700 disabled:opacity-40 ${confirmClear ? 'text-red-500 border-red-400' : 'text-gray-400 hover:text-gray-200'}`}>
              {confirmClear ? 'Click again to clear' : 'Clear'}
            </button>
            <button onClick={onClose} aria-label="Close" className="px-2 py-1 text-gray-500 hover:text-gray-200 text-base leading-none">×</button>
          </div>
        </div>

        <div className="p-4 space-y-5 text-xs">
          {error && <p className="text-red-600">{error}</p>}
          {records && records.length === 0 && (
            <p className="text-gray-500">No requests recorded yet. Every chat reply and title request is logged here, on this device only.</p>
          )}

          {records && records.length > 0 && (
            <>
              <section>
                <p className="text-gray-400 leading-relaxed">
                  {all.requests} requests since {new Date(records[0].ts).toLocaleDateString()}. Spent{' '}
                  <strong className="text-gray-200">{fmtUsd(all.actual)}</strong>; without caching it would have been{' '}
                  {fmtUsd(all.noCache)} ({signedUsd(all.noCache - all.actual)} saved,{' '}
                  {pct(all.noCache - all.actual, all.noCache)}). With a 5-minute cache instead of 1-hour, an estimated{' '}
                  {fmtUsd(all.fiveMin)} ({all.fiveMin >= all.actual ? '1-hour is ahead by ' : '5-minute would be ahead by '}
                  {fmtUsd(Math.abs(all.fiveMin - all.actual))}).
                </p>
              </section>

              <section>
                <h3 className="mb-1.5 font-semibold text-gray-400">By response type</h3>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="border-b border-gray-700/60">
                      <tr>
                        <th className={th}></th>
                        <th className={th}>Requests</th>
                        <th className={th}>Input</th>
                        <th className={th}>From cache</th>
                        <th className={th}>Output</th>
                        <th className={th}>Spent (1h)</th>
                        <th className={th}>No cache</th>
                        <th className={th}>Saved</th>
                        <th className={th}>Est. 5-min</th>
                      </tr>
                    </thead>
                    <tbody>
                      {groups.map(({ label, totals: t }) => (
                        <tr key={label} className="border-b border-gray-800/60">
                          <td className={`${td} text-gray-400`}>{label}</td>
                          <td className={td}>{t.requests}</td>
                          <td className={td}>{fmtTokens(t.input)}</td>
                          <td className={td}>{pct(t.cacheRead, t.input)}</td>
                          <td className={td}>{fmtTokens(t.output)}</td>
                          <td className={td}>{fmtUsd(t.actual)}</td>
                          <td className={td}>{fmtUsd(t.noCache)}</td>
                          <td className={td}>{t.requests ? pct(t.noCache - t.actual, t.noCache) : '—'}</td>
                          <td className={td}>{fmtUsd(t.fiveMin)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section>
                <h3 className="mb-1.5 font-semibold text-gray-400">Pauses between requests on the same conversation path</h3>
                <p className="text-gray-400">
                  Within 5 min: {gaps.under5} ({pct(gaps.under5, gaps.total)}) · 5–60 min: {gaps.under60} (
                  {pct(gaps.under60, gaps.total)}) · over 1 hour: {gaps.over60} ({pct(gaps.over60, gaps.total)}) · first
                  on path: {gaps.first}
                </p>
                <p className="mt-1 text-gray-500">
                  The 5–60 min share is what the 1-hour cache buys: those turns would have re-written the whole history
                  under a 5-minute cache. Break-even is roughly 7–14% of pauses.
                </p>
              </section>

              <section>
                <h3 className="mb-1.5 font-semibold text-gray-400">Latest requests</h3>
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead className="border-b border-gray-700/60">
                      <tr>
                        <th className={th}>When</th>
                        <th className={th}>Type</th>
                        <th className={th}>Pause</th>
                        <th className={th}>Cache read</th>
                        <th className={th}>Cache write</th>
                        <th className={th}>Uncached</th>
                        <th className={th}>Output</th>
                        <th className={th}>Cost</th>
                        <th className={th}>Est. 5-min</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.slice(-40).reverse().map(({ record: r, gapMs, actual, fiveMin }) => (
                        <tr key={r.id} className="border-b border-gray-800/60">
                          <td className={`${td} text-gray-500`}>
                            {new Date(r.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                          </td>
                          <td className={td}>
                            {r.purpose === 'title' ? 'Title' : r.mode ? MODES[r.mode].label : '—'}
                            {r.aborted ? ' (stopped)' : ''}
                            {r.stopReason === 'refusal' ? ' (declined)' : ''}
                          </td>
                          <td className={td}>{r.purpose === 'chat' ? fmtGap(gapMs) : ''}</td>
                          <td className={td}>{fmtTokens(r.usage.cacheRead ?? 0)}</td>
                          <td className={td}>{fmtTokens((r.usage.cacheWrite1h ?? 0) + (r.usage.cacheWrite5m ?? 0))}</td>
                          <td className={td}>{fmtTokens(r.usage.inputTokens)}</td>
                          <td className={td}>{fmtTokens(r.usage.outputTokens)}</td>
                          <td className={td}>{fmtUsd(actual)}</td>
                          <td className={`${td} ${fiveMin > actual ? 'text-gray-500' : 'text-amber-800'}`}>{fmtUsd(fiveMin)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <p className="text-gray-500 leading-relaxed">
                "No cache" and "Est. 5-min" are estimates from the same token counts. The 5-minute estimate assumes a
                request re-writes its whole cached history when the previous request on its conversation path started
                more than 5 minutes earlier. Thinking tokens are billed as output.
              </p>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
