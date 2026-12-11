// Incremental reader for the proxy calls log (`calls.jsonl`, task T09).
//
// The trace server tails the file given by `--calls` (no default path is
// baked in): it keeps an offset per file, appends new complete lines, and
// never loads more than the last 50 MB. The rotated `calls.jsonl.1` file
// is read the same way. A missing/unreadable log is not an error: the
// trace works exactly as before, just without proxy attributes.

import { stat } from "node:fs/promises"
import type { Stats } from "node:fs"
import { createReadStream } from "node:fs"
import { parseProxyCall } from "../core/join.ts"
import type { ProxyCall } from "../core/join.ts"

/** Hard cap on bytes kept in memory / read per load (last 50 MB). */
export const MAX_CALLS_BYTES = 50 * 1024 * 1024

interface FileState {
  size: number
  buffer: string
  calls: ProxyCall[]
}

export interface CallsReaderOptions {
  /** Main log path (`--calls`). The rotated sibling is `<path>.1`. */
  path: string
  /** Cap on bytes loaded per file. Default 50 MB. */
  maxBytes?: number
  /** Injectable stat/read hooks for tests. */
  statFn?: (path: string) => Promise<Stats>
  readSlice?: (path: string, start: number, end: number) => Promise<string>
}

async function defaultReadSlice(path: string, start: number, end: number): Promise<string> {
  if (end <= start) return ""
  return new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(path, { start, end: end - 1, encoding: "utf8" })
    let text = ""
    stream.setEncoding("utf8")
    stream.on("data", (chunk: unknown) => {
      text += typeof chunk === "string" ? chunk : String(chunk)
    })
    stream.on("end", () => resolvePromise(text))
    stream.on("error", rejectPromise)
  })
}

/**
 * Tail reader for `calls.jsonl` + `calls.jsonl.1`. `readCalls()` returns
 * every parsed entry currently known (rotated file first, then the main
 * file); entries are kept in a capped in-memory list so repeated trace
 * requests never re-read the whole log. `size` shrinks (rotation) restart
 * a file from the first byte of its new tail window.
 */
export class CallsReader {
  readonly path: string
  readonly maxBytes: number
  private readonly statFn: (path: string) => Promise<Stats>
  private readonly readSlice: (path: string, start: number, end: number) => Promise<string>
  private readonly states = new Map<string, FileState>()
  private loaded = false

  constructor(options: CallsReaderOptions) {
    this.path = options.path
    this.maxBytes = options.maxBytes ?? MAX_CALLS_BYTES
    this.statFn = options.statFn ?? stat
    this.readSlice = options.readSlice ?? defaultReadSlice
  }

  private files(): string[] {
    // Rotated first: its calls are older than the main file's.
    return [`${this.path}.1`, this.path]
  }

  private async loadFile(path: string): Promise<ProxyCall[]> {
    let info: Stats
    try {
      info = await this.statFn(path)
    } catch {
      // Missing or unreadable: no calls from this file (never throws).
      this.states.delete(path)
      return []
    }
    const size = info.size
    let state = this.states.get(path)
    if (state !== undefined && size < state.size) {
      // Rotated/truncated: the old offset is meaningless; window-only.
      state = undefined
    }
    if (state === undefined) {
      const start = Math.max(0, size - this.maxBytes)
      let text = ""
      try {
        text = await this.readSlice(path, start, size)
      } catch {
        return []
      }
      const lastNewline = text.lastIndexOf("\n")
      // Drop a partial trailing line (it may still be being written), and
      // a partial first line when the capped window cut mid-line.
      const complete = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : ""
      const body = start > 0 ? complete.slice(complete.indexOf("\n") + 1) : complete
      const calls: ProxyCall[] = []
      for (const line of body.split(/\r?\n/)) {
        const parsed = parseProxyCall(line)
        if (parsed !== undefined) calls.push(parsed)
      }
      state = { size, buffer: "", calls }
      this.states.set(path, state)
      return [...calls]
    }

    if (size > state.size) {
      let text = ""
      try {
        text = await this.readSlice(path, state.size, size)
      } catch {
        return [...state.calls]
      }
      const combined = state.buffer + text
      const lastNewline = combined.lastIndexOf("\n")
      const completePart = lastNewline >= 0 ? combined.slice(0, lastNewline + 1) : ""
      state.buffer = lastNewline >= 0 ? combined.slice(lastNewline + 1) : combined
      for (const line of completePart.split(/\r?\n/)) {
        const parsed = parseProxyCall(line)
        if (parsed !== undefined) state.calls.push(parsed)
      }
      // Cap: drop the oldest entries once the tail exceeds the byte cap.
      // Entries are small JSON lines; counting by a rough estimate keeps
      // this O(n) amortised without tracking per-entry byte sizes.
      while (state.calls.length > 0 && this.estimateBytes(state.calls) > this.maxBytes) {
        state.calls.shift()
      }
    }
    state.size = size
    return [...state.calls]
  }

  private estimateBytes(calls: ProxyCall[]): number {
    let total = 0
    for (const call of calls) {
      total += 256 + (call.session?.length ?? 0) + (call.model?.length ?? 0) + (call.callId?.length ?? 0)
      if (total > this.maxBytes) return total
    }
    return total
  }

  /**
   * All currently known calls, oldest file first. Never throws: a
   * missing/unreadable log yields `[]` (trace works as before).
   */
  async readCalls(): Promise<ProxyCall[]> {
    const result: ProxyCall[] = []
    for (const path of this.files()) {
      try {
        result.push(...(await this.loadFile(path)))
      } catch {
        // Best effort per file.
      }
    }
    this.loaded = true
    return result
  }

  /** Whether {@link readCalls} has run at least once. */
  get isLoaded(): boolean {
    return this.loaded
  }
}

/** Convenience: one-shot tail read for a path (tests / scripts). */
export async function readCallsFile(path: string, maxBytes: number = MAX_CALLS_BYTES): Promise<ProxyCall[]> {
  return new CallsReader({ path, maxBytes }).readCalls()
}
