import { isUtf8 } from 'node:buffer'
import { Transform, type TransformCallback } from 'node:stream'

interface Span {
  start: number
  value: number
  end: number
  before: number
  after: number
}

function skipSpaces(s: string, at: number): number {
  while (s[at] === ' ' || s[at] === '\t') at++
  return at
}

// Only walk input already validated by JSON.parse. Locate values in the
// original line so that IDs, decimals and escaped strings are never reprinted.
function endOfValue(s: string, start: number): number {
  let depth = 0
  for (let at = start; at < s.length; at++) {
    const char = s[at]
    if (char === '"') {
      while (++at < s.length && s[at] !== '"') {
        if (s[at] === '\\') at++
      }
      if (depth === 0) return at + 1
    } else if (char === '[' || char === '{') depth++
    else if (char === ']' || char === '}') {
      if (depth === 0) return at
      if (--depth === 0) return at + 1
    } else if (depth === 0 && (char === ',' || char === ' ' || char === '\t')) return at
  }
  return s.length
}

function* members(s: string, open: number): Generator<Span & { key?: string }> {
  const object = s[open] === '{'
  if (!object && s[open] !== '[') return
  let start = skipSpaces(s, open + 1)
  let before = -1
  while (start < s.length && s[start] !== '}' && s[start] !== ']') {
    let value = start
    let key: string | undefined
    if (object) {
      const keyEnd = endOfValue(s, start)
      key = JSON.parse(s.slice(start, keyEnd)) as string
      value = skipSpaces(s, skipSpaces(s, keyEnd) + 1)
    }
    const end = endOfValue(s, value)
    const comma = skipSpaces(s, end)
    const after = s[comma] === ',' ? comma : -1
    yield { key, start, value, end, before, after }
    if (after < 0) return
    before = after
    start = skipSpaces(s, after + 1)
  }
}

function field(s: string, open: number, name: string): Span | undefined {
  if (s[open] !== '{') return
  let found: Span | undefined
  for (const item of members(s, open)) {
    if (item.key !== name) continue
    if (found) return // repeated names have no unambiguous source range
    found = item
  }
  return found
}

function editData(data: string): string {
  if (!data.includes('reasoning') && !data.includes('\\u')) return data
  try {
    JSON.parse(data)
    const choices = field(data, skipSpaces(data, 0), 'choices')
    if (!choices || data[choices.value] !== '[') return data
    const parts: string[] = []
    let cursor = 0
    for (const item of members(data, choices.value)) {
      const delta = field(data, item.value, 'delta')
      if (!delta) continue
      const preferred = field(data, delta.value, 'reasoning_content')
      const legacy = field(data, delta.value, 'reasoning')
      if (!preferred || !legacy) continue
      const removeStart = legacy.after >= 0 ? legacy.start : legacy.before
      const removeEnd = legacy.after >= 0 ? legacy.after + 1 : legacy.end
      const promote = data.slice(preferred.value, preferred.end) === 'null' &&
        data.slice(legacy.value, legacy.end) !== 'null'
      const copyValue = () => {
        parts.push(data.slice(cursor, preferred.value), data.slice(legacy.value, legacy.end))
        cursor = preferred.end
      }
      if (promote && preferred.start < legacy.start) copyValue()
      parts.push(data.slice(cursor, removeStart))
      cursor = removeEnd
      if (promote && preferred.start > legacy.start) copyValue()
    }
    if (cursor === 0) return data
    parts.push(data.slice(cursor))
    return parts.join('')
  } catch {
    return data
  }
}

/** Apply at most one data-line rewrite per event. All separators stay intact. */
export function normalizeCcSwitchSseBlock(block: string): string {
  if (!block.includes('reasoning') && !block.includes('\\u')) return block
  const out: string[] = []
  let cursor = 0
  let count = 0
  let start = 0
  let end = 0
  const finish = () => {
    if (count === 1) {
      const data = block.slice(start, end)
      const edited = editData(data)
      if (edited !== data) {
        out.push(block.slice(cursor, start), edited)
        cursor = end
      }
    }
    count = 0
  }
  for (const match of block.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    const line = match[1]
    if (!line.length) finish()
    else if (line === 'data' || line.startsWith('data:')) {
      count++
      start = match.index! + Math.min(5, line.length)
      end = match.index! + line.length
    }
  }
  finish()
  if (!cursor) return block
  out.push(block.slice(cursor))
  return out.join('')
}

/** Scan each input byte only once. A CR can belong to a CRLF in the next chunk. */
export class CcSwitchSseNormalizer extends Transform {
  private bytes = Buffer.alloc(0)
  private used = 0
  private lineEmpty = true
  private pendingCr = false

  constructor(private readonly maxEventBytes: number) {
    super()
  }

  private append(byte: number): void {
    if (this.used >= this.maxEventBytes) throw new Error('local MLX upstream SSE event too large')
    if (this.used === this.bytes.length) {
      const capacity = Math.min(this.maxEventBytes, Math.max(1024, this.used * 2))
      const grown = Buffer.alloc(capacity)
      this.bytes.copy(grown)
      this.bytes = grown
    }
    this.bytes[this.used++] = byte
  }

  private finishEvent(): void {
    if (!this.used) return
    const raw = this.bytes.subarray(0, this.used)
    this.push(isUtf8(raw) ? normalizeCcSwitchSseBlock(raw.toString('utf8')) : Buffer.from(raw))
    this.used = 0
  }

  private endLine(): void {
    if (this.lineEmpty) this.finishEvent()
    this.lineEmpty = true
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    try {
      for (const byte of chunk) {
        if (this.pendingCr) {
          this.pendingCr = false
          if (byte === 10) this.append(byte)
          this.endLine()
          if (byte === 10) continue
        }
        this.append(byte)
        if (byte === 13) this.pendingCr = true
        else if (byte === 10) this.endLine()
        else this.lineEmpty = false
      }
      callback()
    } catch (error) { callback(error as Error) }
  }

  override _flush(callback: TransformCallback): void {
    try {
      if (this.pendingCr) this.endLine()
      this.finishEvent()
      callback()
    } catch (error) { callback(error as Error) }
  }
}
