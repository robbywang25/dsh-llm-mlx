import { createServer } from 'node:http'
import { once } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  normalizeCcSwitchOpenAiChunk,
  normalizeCcSwitchSseBlock,
  sanitizeCcSwitchChatRequest,
  startCcSwitchCompatibilityProxy,
  type CcSwitchProxyHandle,
} from '../src/cc-switch-proxy.js'

let proxy: CcSwitchProxyHandle | undefined

afterEach(async () => {
  await proxy?.dispose()
  proxy = undefined
})

describe('CC Switch SSE compatibility', () => {
  it('removes only the duplicate legacy reasoning alias', () => {
    const value = {
      choices: [{ delta: { content: '81', reasoning_content: null, reasoning: null, role: 'assistant' } }],
      timings: { predicted_per_second: 9.3 },
    }
    expect(normalizeCcSwitchOpenAiChunk(value)).toEqual({
      choices: [{ delta: { content: '81', reasoning_content: null, role: 'assistant' } }],
      timings: { predicted_per_second: 9.3 },
    })
  })

  it('preserves a non-null legacy reasoning payload and malformed SSE lines', () => {
    const input = [
      'event: chunk',
      'data: {"choices":[{"delta":{"reasoning_content":null,"reasoning":"think"}}]}',
      '',
      'data: not-json',
      '',
    ].join('\n')
    expect(normalizeCcSwitchSseBlock(input)).toContain(
      'data: {"choices":[{"delta":{"reasoning_content":"think"}}]}',
    )
    expect(normalizeCcSwitchSseBlock(input)).toContain('data: not-json')
  })

  it('replaces agent instructions and removes tool routing without changing user text', () => {
    const result = sanitizeCcSwitchChatRequest({
      model: 'local',
      messages: [
        { role: 'system', content: 'agent prompt' },
        { role: 'developer', content: 'more agent prompt' },
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'working', tool_calls: [{ id: 'call-1' }] },
        { role: 'tool', content: 'private result' },
      ],
      tools: [{ type: 'function' }, { type: 'function' }],
      tool_choice: 'auto',
      parallel_tool_calls: true,
    })
    expect(result.removedTools).toBe(2)
    expect(result.replacedAgentMessages).toBe(2)
    expect(result.removedToolMessages).toBe(1)
    expect(result.value).toMatchObject({
      model: 'local',
      messages: [
        { role: 'system' },
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'working' },
      ],
    })
    expect(JSON.stringify(result.value)).not.toContain('agent prompt')
    expect(JSON.stringify(result.value)).not.toContain('tool_calls')
  })

  it('forwards a rewritten chat-only request with a valid body length', async () => {
    let received: unknown
    const upstream = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.once('end', () => {
        received = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('{"ok":true}')
      })
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const address = upstream.address()
    if (address === null || typeof address === 'string') throw new Error('test upstream did not bind')

    try {
      proxy = await startCcSwitchCompatibilityProxy(
        `http://127.0.0.1:${String(address.port)}/v1`,
        0,
        { info: vi.fn(), warn: vi.fn() },
        { chatOnly: true },
      )
      const response = await fetch(`${proxy.endpoint}/chat/completions`, {
        method: 'POST',
        body: JSON.stringify({
          model: 'local',
          messages: [{ role: 'system', content: 'agent' }, { role: 'user', content: 'hello' }],
          tools: [{ type: 'function' }],
        }),
        headers: { 'content-type': 'application/json' },
      })
      expect(response.status).toBe(200)
      expect(received).toMatchObject({
        model: 'local',
        messages: [{ role: 'system' }, { role: 'user', content: 'hello' }],
      })
      expect(JSON.stringify(received)).not.toContain('"tools"')
      expect(JSON.stringify(received)).not.toContain('agent')
    } finally {
      upstream.closeAllConnections?.()
      await new Promise<void>((resolve, reject) => upstream.close(error => error === undefined ? resolve() : reject(error)))
    }
  })

  it('proxies streaming responses on loopback and keeps content plus DONE', async () => {
    const upstream = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      response.write('data: {"choices":[{"delta":{"content":"8","reasoning_content":null,')
      response.write('"reasoning":null}}]}\n\n')
      response.end('data: [DONE]\n\n')
    })
    upstream.listen(0, '127.0.0.1')
    await once(upstream, 'listening')
    const address = upstream.address()
    if (address === null || typeof address === 'string') throw new Error('test upstream did not bind')

    try {
      proxy = await startCcSwitchCompatibilityProxy(
        `http://127.0.0.1:${String(address.port)}/v1`,
        0,
        { info: vi.fn(), warn: vi.fn() },
      )
      const response = await fetch(`${proxy.endpoint}/chat/completions`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      })
      const body = await response.text()
      expect(response.status).toBe(200)
      expect(body).toContain('"content":"8"')
      expect(body).toContain('"reasoning_content":null')
      expect(body).not.toContain('"reasoning":null')
      expect(body).toContain('data: [DONE]')
    } finally {
      upstream.closeAllConnections?.()
      await new Promise<void>((resolve, reject) => upstream.close(error => error === undefined ? resolve() : reject(error)))
    }
  })
})

describe('selective SSE edits', () => {
  it('keeps non-target bytes, numeric identifiers, comments, mixed newlines and unterminated data', () => {
    const source = ': local\r\nid: 42\ndata:  { "id" : 9007199254740993, "choices" : [] }\r\n\n' +
      'data: {"choices":[{"delta":{"content":"reasoning_content and reasoning"}}]}\r\r' +
      'event: end\rdata: [DONE]'
    expect(normalizeCcSwitchSseBlock(source)).toBe(source)
  })

  it('only edits the two conflicting aliases, with no numeric re-encoding even on a matching line', () => {
    const pre = 'id: 1\r\ndata: {"id":9007199254740993, "score":1.000000000000000001e-03,"choices":[{"delta":'
    const post = ',"finish_reason":null}],"meta":{"reasoning":true,"reasoning_content":null}}\r\n\n'
    const delta = '{"reasoning":9007199254740999,"reasoning_content":null,"content":"中文 🌿"}'
    expect(normalizeCcSwitchSseBlock(pre + delta + post)).toBe(
      pre + '{"reasoning_content":9007199254740999,"content":"中文 🌿"}' + post,
    )
  })

  it('preserves escaped text, unrelated nested aliases and each choice separately', () => {
    const before = 'data: {"choices":[{"delta":{"reasoning_content":"ok","reasoning":"old"}},'
    const last = '{"delta":{"content":"comma, brace }, quote \\" ","reasoning":"new","reasoning_content":null}}]}'
    const event = before + '{"nested":{"delta":{"reasoning":"old","reasoning_content":null}}},' + last
    expect(normalizeCcSwitchSseBlock(event)).toBe(event.replace(',"reasoning":"old"', '')
      .replace('"reasoning":"new","reasoning_content":null', '"reasoning_content":"new"'))
  })

  it('leaves an ambiguous multi-line data event, malformed input and adjacent comments untouched', () => {
    const source = 'data: {"choices":[{"delta":{"reasoning":1,"reasoning_content":null}}]}\n' +
      'data: continuation\n\n: next\r\ndata: {\r\n\r\ndata: [DONE]\r\n\r\n'
    expect(normalizeCcSwitchSseBlock(source)).toBe(source)
  })
})

describe('message boundaries after removing old tool results', () => {
  const plain = (content: string) => ({ role: 'assistant', content })
  const tool = { role: 'tool', content: 'synthetic result' }
  const strip = (...messages: unknown[]) => {
    const input = { messages }
    sanitizeCcSwitchChatRequest(input)
    return input.messages.slice(1)
  }
  it('joins text belonging to the same tool-assisted answer with one blank line', () => {
    const first = { ...plain('First.'), tool_calls: [{ type: 'function' }] }
    const last = plain('Last.')
    expect(strip(first, tool, last)).toEqual([plain('First.\n\nLast.')])
    expect(strip(first, { role: 'function', content: 'old' }, last)).toEqual([plain('First.\n\nLast.')])
    expect(first.content).toBe('First.')
  })

  it('preserves ordinary adjacent messages, named authors and mixed content boundaries', () => {
    const first = plain('First.')
    const last = plain('Last.')
    const named = { ...first, name: 'writer' }
    const mixed = { role: 'assistant', content: [{ type: 'text', text: 'mixed' }] }
    const annotated = { ...last, annotations: [] }
    expect(strip(first, last)).toEqual([first, last])
    expect(strip(named, tool, last)).toEqual([named, last])
    expect(strip(first, tool, mixed)).toEqual([first, mixed])
    expect(strip(first, tool, annotated)).toEqual([first, annotated])
    expect(strip(first, { role: 'system', content: 'system' }, last)).toEqual([first, last])
    expect(strip(first, tool, { role: 'user', content: 'next' })).toEqual([first, { role: 'user', content: 'next' }])
  })
})
