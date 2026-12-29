import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { CcSwitchSseNormalizer, normalizeCcSwitchSseBlock } from '../src/sse.js'
import { normalizeCcSwitchOpenAiChunk } from '../src/cc-switch-proxy.js'

async function normalize(parts: Buffer[], cap = 1024 * 1024): Promise<Buffer> {
  const reader = new CcSwitchSseNormalizer(cap)
  const chunks: Buffer[] = []
  reader.on('data', (data: Buffer) => chunks.push(data))
  const ended = once(reader, 'end')
  for (const part of parts) reader.write(part)
  reader.end()
  await ended
  return Buffer.concat(chunks)
}

const data = 'data: {"choices":[{"delta":{"content":"中文 😌","reasoning":null,"reasoning_content":"keep"}}]}'
const expected = data.replace('"reasoning":null,', '')

describe('SSE byte framing', () => {
  it('is independent of every split position, even inside UTF-8 and CRLF', async () => {
    const input = Buffer.from(': ok\r\n' + data + '\r\n\r\ndata: [DONE]\n\n')
    const output = Buffer.from(': ok\r\n' + expected + '\r\n\r\ndata: [DONE]\n\n')
    for (let i = 0; i <= input.length; i++) {
      expect(await normalize([input.subarray(0, i), input.subarray(i)])).toEqual(output)
    }
    expect(await normalize([...input].map(b => Buffer.of(b)))).toEqual(output)
  })

  it.each(['\r\r', '\n\n', '\n\r', '\n\r\n', '\r\n\r', '\r\n\n', '\r\n\r\n'])(
    'counts separator bytes once for %j including at EOF', async ending => {
      const event = Buffer.from(data + ending)
      const parts = [event, event, event].flatMap(block => [...block].map(b => Buffer.of(b)))
      expect(await normalize(parts, event.length)).toEqual(Buffer.from((expected + ending).repeat(3)))
      await expect(normalize([event], event.length - 1)).rejects.toThrow(/too large/)
    },
  )

  it('does not charge an incomplete UTF-8 prefix to a future event', async () => {
    const incomplete = Buffer.concat([Buffer.from('data: '), Buffer.of(0xc2)])
    expect(await normalize([incomplete], incomplete.length)).toEqual(incomplete)
    await expect(normalize([incomplete], incomplete.length - 1)).rejects.toThrow(/too large/)
    const text = Buffer.from(data)
    expect(await normalize([text], text.length)).toEqual(Buffer.from(expected))
  })

  it('preserves a large event split over many writes and resets the per-event cap', async () => {
    const event = Buffer.from('data: ' + 'x'.repeat(256 * 1024 - 8) + '\r\r')
    const parts = Array.from({ length: event.length / 64 }, (_, i) => event.subarray(i * 64, i * 64 + 64))
    expect((await normalize([...parts, ...parts], event.length)).equals(Buffer.concat([event, event]))).toBe(true)
  })

  it('agrees with the object API for alias positions and nested payloads', () => {
    const samples = [null, '', 'one "quote" and a \\ slash', true, 0, 12.125, { k: ['x]', { a: null }] }]
    for (const legacy of samples) for (const preferred of samples) {
      const side = { detail: [']', 'text', { reasoning: 'keep' }] }
      const alias = { reasoning: legacy }
      const main = { reasoning_content: preferred }
      const fields = [
        { ...alias, ...main, ...side }, { ...alias, ...side, ...main }, { ...main, ...alias, ...side },
        { ...main, ...side, ...alias }, { ...side, ...alias, ...main }, { ...side, ...main, ...alias },
      ]
      for (const delta of fields) {
        const sample = { choices: [{ delta }, { delta: { ...main } }], usage: side }
        const line = 'data:  ' + JSON.stringify(sample) + '\t'
        const result = normalizeCcSwitchSseBlock(line)
        expect(JSON.parse(result.slice(5))).toEqual(normalizeCcSwitchOpenAiChunk(structuredClone(sample)))
        expect(normalizeCcSwitchSseBlock(result)).toBe(result)
      }
    }
  })

  it('keeps all text outside an edit and treats ambiguous duplicate keys conservatively', () => {
    const ambiguous = 'data: {"choices":[{"delta":{"reasoning":1,"reasoning":2,"reasoning_content":null}}]}'
    expect(normalizeCcSwitchSseBlock(ambiguous)).toBe(ambiguous)
    const escaped = 'data: {"choices":[{"delta":{"reasoning_content":null, "reason\\u0069ng":"a\\u0041"}}]}'
    expect(normalizeCcSwitchSseBlock(escaped)).toBe(
      'data: {"choices":[{"delta":{"reasoning_content":"a\\u0041"}}]}',
    )
  })
})
