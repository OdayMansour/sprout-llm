/**
 * Holds streamed text back and releases it in whole lines (a paragraph, list item, heading or
 * code line at a time), so the reply grows in readable blocks instead of re-laying out the page
 * for every few characters. A line that runs long is released at its last finished sentence.
 */
const MIN_INTERVAL_MS = 120 // at most ~8 renders a second
const SENTENCE_AFTER_MS = 1200 // no line break for this long: release finished sentences
const SENTENCE_END = /[.!?:;](?:["'”’)\]*_]*)\s+/g
const OPEN_TAG = '<fork-suggest>'
const CLOSE_TAG = '</fork-suggest>'

function count(haystack: string, needle: string) {
  let n = 0
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) n++
  return n
}

export class BlockReveal {
  private text = ''
  private shown = 0
  private lastRelease = Date.now()
  private timer: ReturnType<typeof setTimeout> | null = null
  private emit: (piece: string) => void

  constructor(emit: (piece: string) => void) {
    this.emit = emit
  }

  /** Everything received so far, shown or not. */
  get full() {
    return this.text
  }

  push(chunk: string) {
    this.text += chunk
    if (!this.timer) {
      const wait = Math.max(0, MIN_INTERVAL_MS - (Date.now() - this.lastRelease))
      this.timer = setTimeout(() => this.tick(), wait)
    }
  }

  /** Release whatever is held back (on error, so the partial reply isn't lost). */
  flush() {
    this.stop()
    if (this.shown < this.text.length) this.emit(this.text.slice(this.shown))
    this.shown = this.text.length
  }

  stop() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private tick() {
    this.timer = null
    const now = Date.now()
    const cut = this.findCut(now - this.lastRelease >= SENTENCE_AFTER_MS)
    if (cut > this.shown) {
      this.emit(this.text.slice(this.shown, cut))
      this.shown = cut
      this.lastRelease = now
    }
    // Text still held back: check again (sooner if we just released, to keep the pace even)
    if (this.shown < this.text.length) {
      this.timer = setTimeout(() => this.tick(), cut > 0 ? MIN_INTERVAL_MS : 200)
    }
  }

  private findCut(allowSentence: boolean): number {
    const pending = this.text.slice(this.shown)
    const lineEnd = pending.lastIndexOf('\n')
    let end = lineEnd >= 0 ? this.shown + lineEnd + 1 : -1

    if (end < 0 && allowSentence) {
      let match: RegExpExecArray | null
      SENTENCE_END.lastIndex = 0
      while ((match = SENTENCE_END.exec(pending))) end = this.shown + match.index + match[0].length
    }
    if (end <= this.shown) return this.shown

    // Never split a suggestion tag across releases
    const candidate = this.text.slice(0, end)
    if (count(candidate, OPEN_TAG) > count(candidate, CLOSE_TAG)) {
      end = candidate.lastIndexOf(OPEN_TAG)
    }
    return end > this.shown ? end : this.shown
  }
}
