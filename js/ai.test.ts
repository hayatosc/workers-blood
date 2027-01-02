import { describe, expect, it, vi } from 'vitest'
import { decodeResponse, encodeResponse } from './abi.ts'
import { runAiCall } from './ai.ts'
import { Invocation, MissingBinding, json } from './invocation.ts'

function mockAi() {
  const run = vi.fn<() => Promise<unknown>>()
  const ctx = new Invocation({ MODEL: { run } })
  const call = (
    op: string,
    args: Record<string, unknown> = {},
    body: Uint8Array = json({ prompt: 'hi' }),
  ) => runAiCall(op, { binding: 'MODEL', model: 'test/model', ...args }, body, ctx)
  return { ctx, run, call }
}

describe('AI Search', () => {
  const args = { binding: 'SEARCH' }
  const named = { ...args, instance: 'docs' }
  const query = { query: 'a' }
  const messages = [{ role: 'user', content: 'question' }]
  function mockSearch() {
    const result = { search_query: 'a', chunks: [] }
    const search = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue(result)
    const instance = { search }
    const get = vi.fn<(name: string) => unknown>().mockReturnValue(instance)
    const namespace = { get }
    const ctx = new Invocation({ SEARCH: namespace })
    return {
      result,
      search,
      get,
      instance,
      namespace,
      call: (input: unknown) => runAiCall('ai.search', named, json(input), ctx),
    }
  }

  it('preserves both binding receivers and forwards conversation order', async () => {
    const { result, search, get, instance, namespace, call } = mockSearch()
    const input = {
      messages: [
        { role: 'developer', content: 'rules' },
        ...messages,
        { role: 'assistant', content: 'answer' },
        { role: 'tool', content: 'citation' },
      ],
    }
    expect(await call(input)).toEqual(json(result))
    expect(search).toHaveBeenCalledExactlyOnceWith(input)
    expect(search.mock.contexts[0]).toBe(instance)
    expect(get.mock.contexts[0]).toBe(namespace)
  })

  it.each([
    null,
    [],
    {},
    { ...query, messages },
    { query: '\u00a0' },
    { messages: [] },
    { messages: [{ role: 'assistant', content: 'alone' }] },
    { messages: [{ role: 'user', content: ' ' }] },
    { messages: [...messages, { role: 'other', content: '' }] },
    { messages: [{ role: 'user', content: [] }] },
    { ...query, ai_search_options: [] },
  ])('rejects an invalid request %j before resolving an instance', async (input) => {
    const { call, get } = mockSearch()
    await expect(call(input)).rejects.toThrow(TypeError)
    expect(get).not.toHaveBeenCalled()
  })

  it.each([
    null,
    [],
    { retrieval_type: 'invalid' },
    { keyword_match_mode: 1 },
    { fusion_method: 'sum' },
    { max_num_results: 0 },
    { max_num_results: 51 },
    { max_num_results: 2.2 },
    { context_expansion: -1 },
    { context_expansion: 4 },
    { match_threshold: 1.1 },
    { match_threshold: -0.1 },
    { filters: [] },
    { metadata_only: 'true' },
    { return_on_failure: null },
    { unknown: true },
  ])('rejects invalid retrieval options %j before dispatch', async (retrieval) => {
    const { call, get } = mockSearch()
    await expect(call({ ...query, ai_search_options: { retrieval } })).rejects.toThrow(TypeError)
    expect(get).not.toHaveBeenCalled()
  })

  it('routes multi-instance chat directly to the namespace', async () => {
    const input = { messages, ai_search_options: { instance_ids: ['docs', 'news'] } }
    const get = vi.fn<(name: string) => unknown>()
    const chatCompletions = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValue(new ReadableStream())
    const ctx = new Invocation({ SEARCH: { get, chatCompletions } })
    await expect(runAiCall('ai.searchStream', named, json(input), ctx)).rejects.toThrow(TypeError)
    expect(await runAiCall('ai.searchStream', args, json(input), ctx)).toEqual(json({ id: 1 }))
    expect(chatCompletions).toHaveBeenCalledExactlyOnceWith({ ...input, stream: true })
    expect(get).not.toHaveBeenCalled()
    await ctx.streams.run('stream.cancel', 1)
  })

  it.each([
    { instance_ids: null },
    { instance_ids: [] },
    { instance_ids: ['docs', ' '] },
    { instance_ids: ['docs', 2] },
    { instance_ids: Array.from({ length: 11 }, (_, i) => String(i)) },
  ])('rejects an invalid namespace selection %j before searching', async (ai_search_options) => {
    const search = vi.fn<(input: unknown) => Promise<unknown>>()
    const ctx = new Invocation({ SEARCH: { search } })
    const input = json({ ...query, ai_search_options })
    await expect(runAiCall('ai.search', args, input, ctx)).rejects.toThrow(TypeError)
    expect(search).not.toHaveBeenCalled()
  })

  it('leaves streamed chat unread until consumed and propagates cancellation', async () => {
    const cancel = vi.fn<() => void>()
    const data = new TextEncoder().encode('event: chunks\ndata: []\n\n')
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(data)
      },
      cancel,
    })
    const chatCompletions = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue(source)
    const ctx = new Invocation({ SEARCH: { chatCompletions } })
    expect(await runAiCall('ai.searchStream', args, json({ messages }), ctx)).toEqual(
      json({ id: 1 }),
    )
    expect(chatCompletions).toHaveBeenCalledExactlyOnceWith({ messages, stream: true })
    expect(source.locked).toBe(false)
    expect(await ctx.streams.run('stream.read', 1)).toEqual(data)
    await ctx.streams.run('stream.cancel', 1)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('cancels an unexpected stream without touching a stream owned by another reader', async () => {
    const cancel = vi.fn<() => void>()
    const held = new ReadableStream<Uint8Array>({ cancel })
    const reader = held.getReader()
    const chatCompletions = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce(new ReadableStream({ cancel }))
      .mockResolvedValueOnce(held)
      .mockResolvedValueOnce({})
    const ctx = new Invocation({ SEARCH: { chatCompletions } })
    const body = json({ messages })
    await expect(runAiCall('ai.searchChat', args, body, ctx)).rejects.toThrow(TypeError)
    await expect(runAiCall('ai.searchStream', args, body, ctx)).rejects.toThrow(TypeError)
    await expect(runAiCall('ai.searchStream', args, body, ctx)).rejects.toThrow(TypeError)
    expect(cancel).toHaveBeenCalledOnce()
    await reader.cancel()
    reader.releaseLock()
  })

  it.each([query, { messages, model: ' ' }, { messages, model: 42 }, { messages, stream: false }])(
    'rejects invalid chat input %j before calling the model',
    async (input) => {
      const chatCompletions = vi.fn<(input: unknown) => Promise<unknown>>()
      const ctx = new Invocation({ SEARCH: { chatCompletions } })
      await expect(runAiCall('ai.searchChat', args, json(input), ctx)).rejects.toThrow(TypeError)
      expect(chatCompletions).not.toHaveBeenCalled()
    },
  )

  it('reports missing or incompatible bindings and unsafe data', async () => {
    const body = json(query)
    const { call, search, instance, namespace, get } = mockSearch()
    await expect(runAiCall('ai.search', args, body, new Invocation({}))).rejects.toThrow(
      MissingBinding,
    )
    await expect(
      runAiCall('ai.search', named, body, new Invocation({ SEARCH: instance })),
    ).rejects.toThrow(TypeError)
    await expect(
      runAiCall('ai.search', args, body, new Invocation({ SEARCH: namespace })),
    ).rejects.toThrow(TypeError)
    await expect(
      runAiCall(
        'ai.search',
        { ...args, instance: '  ' },
        body,
        new Invocation({ SEARCH: namespace }),
      ),
    ).rejects.toThrow(TypeError)
    await expect(
      call({ ...query, ai_search_options: { retrieval: { filters: { id: 2 ** 53 } } } }),
    ).rejects.toThrow(TypeError)
    expect(get).not.toHaveBeenCalled()
    search.mockResolvedValueOnce({ chunks: [{ id: 2 ** 53 }] })
    await expect(call(query)).rejects.toThrow(TypeError)
    expect(search).toHaveBeenCalledTimes(1)
  })
})

describe('AI Search documents', () => {
  const args = { binding: 'SEARCH' }

  it('uses binding defaults when polling and preserves a leading Unicode marker', async () => {
    const uploadAndPoll = vi
      .fn<(name: string, input: string) => Promise<unknown>>()
      .mockResolvedValue({ id: 'id', key: 'notes' })
    const ctx = new Invocation({ SEARCH: { items: { uploadAndPoll } } })
    const text = '\ufeff茶'
    await runAiCall(
      'ai.upload',
      { ...args, name: 'notes', poll: {} },
      new TextEncoder().encode(text),
      ctx,
    )
    expect(uploadAndPoll).toHaveBeenCalledExactlyOnceWith('notes', text)
  })

  it.each([
    { name: ' ' },
    { name: 'x'.repeat(129) },
    { metadata: { x: 1 } },
    { metadata: { a: '', b: '', c: '', d: '', e: '', f: '' } },
    { mime_type: 'application/pdf' },
    { poll: { interval_ms: 0 } },
    { poll: { timeout_ms: 300001 } },
    { poll: { timeout_ms: 1.1 } },
  ])('cancels a transferred source on invalid upload options %j', async (options) => {
    const upload = vi.fn<() => Promise<unknown>>()
    const uploadAndPoll = vi.fn<() => Promise<unknown>>()
    const ctx = new Invocation({ SEARCH: { items: { upload, uploadAndPoll } } })
    const cancel = vi.fn<() => void>()
    const { id } = ctx.streams.add(new ReadableStream({ cancel }))
    const request = { ...args, name: 'file', stream: id, ...options }
    await expect(runAiCall('ai.upload', request, new Uint8Array(), ctx)).rejects.toThrow(TypeError)
    expect(upload).not.toHaveBeenCalled()
    expect(uploadAndPoll).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledOnce()
    expect(() => ctx.streams.take(id)).toThrow('Unknown stream')
  })

  it('keeps the upload rejection when cancelling its input also fails', async () => {
    const failure = new Error('Unavailable')
    const upload = vi.fn<() => Promise<unknown>>().mockRejectedValue(failure)
    const ctx = new Invocation({ SEARCH: { items: { upload } } })
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cancel failed'))
    const { id } = ctx.streams.add(new ReadableStream({ cancel }))
    await expect(
      runAiCall('ai.upload', { ...args, name: 'guide.md', stream: id }, new Uint8Array(), ctx),
    ).rejects.toBe(failure)
    expect(cancel).toHaveBeenCalledOnce()
    expect(upload).toHaveBeenCalledOnce()
  })
  it('filters by exact key and item ID and forwards an empty query without defaults', async () => {
    const list = vi.fn<(options: unknown) => Promise<unknown>>().mockResolvedValue({ result: [] })
    const ctx = new Invocation({ SEARCH: { items: { list } } })
    const options = {
      key: '文書.txt',
      item_id: 'abc',
      source: 'builtin',
      search: '書',
      page: 1,
      per_page: 50,
    }
    await runAiCall('ai.items', args, json(options), ctx)
    await runAiCall('ai.items', args, json({}), ctx)
    expect(list.mock.calls).toEqual([[options], [{}]])
  })

  it.each([
    null,
    [],
    { page: 0 },
    { per_page: 51 },
    { per_page: 1.1 },
    { status: 'done' },
    { sort_by: 'asc' },
    { metadata_filter: [] },
    { key: false },
    { limit: 10 },
  ])('does not list with invalid query %j', async (query) => {
    const list = vi.fn<(options: unknown) => Promise<unknown>>()
    const ctx = new Invocation({ SEARCH: { items: { list } } })
    await expect(runAiCall('ai.items', args, json(query), ctx)).rejects.toThrow(TypeError)
    expect(list).not.toHaveBeenCalled()
  })

  it.each([
    ['ai.itemLogs', { id: 'u', limit: 101 }],
    ['ai.itemLogs', { id: 'u', limit: 2, cursor: 12 }],
    ['ai.itemLogs', { id: 'u', limit: 2, offset: 0 }],
    ['ai.itemChunks', { id: 'u', limit: 0, offset: 0 }],
    ['ai.itemChunks', { id: 'u', limit: 1, offset: -1 }],
    ['ai.itemChunks', { id: 'u', limit: 1, offset: 2, cursor: 'next' }],
    ['ai.deleteItem', '  '],
    ['ai.deleteItem', { id: 'u' }],
  ] as const)(
    'rejects invalid document options for %s before calling the binding',
    async (op, input) => {
      const get = vi.fn<(id: string) => unknown>()
      const remove = vi.fn<(id: string) => Promise<void>>()
      const ctx = new Invocation({ SEARCH: { items: { get, delete: remove } } })
      await expect(runAiCall(op, args, json(input), ctx)).rejects.toThrow(TypeError)
      expect(get).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
    },
  )

  it('cancels an invalid download before registering its stream', async () => {
    const cancel = vi.fn<() => void>()
    const invalid = {
      body: new ReadableStream({ cancel }),
      filename: 'a.txt',
      contentType: 'text/plain',
      size: -1,
    }
    const download = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(invalid)
      .mockResolvedValueOnce({ ...invalid, size: 0, body: new ReadableStream({ cancel }) })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ download })
    const ctx = new Invocation({ SEARCH: { items: { get } } })
    const read = () => runAiCall('ai.download', args, json('id'), ctx)
    await expect(read()).rejects.toThrow(TypeError)
    expect(cancel).toHaveBeenCalledOnce()
    expect(await read()).toEqual(
      json({ filename: 'a.txt', mime_type: 'text/plain', size: 0, body: { id: 1 } }),
    )
    await ctx.streams.run('stream.cancel', 1)
    expect(cancel).toHaveBeenCalledTimes(2)
  })
})

describe('AI Search indexing jobs', () => {
  const args = { binding: 'SEARCH' }

  it.each([
    ['ai.jobs', { page: 1, per_page: '50' }],
    ['ai.jobs', { page: 1.2, per_page: 50 }],
    ['ai.jobLogs', { id: 1, page: 1, per_page: 0 }],
    ['ai.jobInfo', null],
    ['ai.cancelJob', {}],
    ['ai.createJob', []],
  ] as const)('rejects invalid %s input before calling the jobs binding', async (op, input) => {
    const invoke = vi.fn<() => void>()
    const ctx = new Invocation({ SEARCH: { jobs: { get: invoke, list: invoke, create: invoke } } })
    await expect(runAiCall(op, args, json(input), ctx)).rejects.toThrow(TypeError)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('preserves zero page size and the full range of Unicode job descriptions', async () => {
    const create = vi.fn<() => Promise<unknown>>().mockResolvedValue({ id: 'job' })
    const list = vi.fn<() => Promise<unknown>>().mockResolvedValue({ result: [] })
    const ctx = new Invocation({ SEARCH: { jobs: { create, list } } })
    const description = '🪴'.repeat(255)
    await runAiCall('ai.createJob', args, json(description), ctx)
    await runAiCall('ai.jobs', args, json({ page: 10000, per_page: 0 }), ctx)
    expect(create).toHaveBeenCalledExactlyOnceWith({ description })
    expect(list).toHaveBeenCalledExactlyOnceWith({ page: 10000, per_page: 0 })
  })
})

describe('Workers AI model catalog', () => {
  const args = { binding: 'MODEL' }
  function catalog() {
    const models = vi.fn<(query: unknown) => Promise<unknown>>().mockResolvedValue([])
    const ctx = new Invocation({ MODEL: { models } })
    const list = (query: unknown) => runAiCall('ai.models', args, json(query), ctx)
    return { models, list }
  }

  it('forwards one typed query without requiring an inference binding', async () => {
    const { models, list } = catalog()
    const filters = {
      author: '',
      search: 'tea & cake',
      task: 'Text Generation',
      hide_experimental: false,
      page: 1,
      per_page: 200,
      source: 0,
    }
    expect(await list(filters)).toEqual(json([]))
    expect(models).toHaveBeenCalledExactlyOnceWith(filters)
  })

  it.each([
    null,
    [],
    { page: 0 },
    { page: 1.5 },
    { per_page: 0 },
    { source: -1 },
    { source: 2 ** 32 },
    { search: false },
    { task: [] },
    { hide_experimental: 0 },
    { format: 'other' },
  ])('rejects an invalid filter set %j before querying', async (query) => {
    const { models, list } = catalog()
    await expect(list(query)).rejects.toThrow(TypeError)
    expect(models).not.toHaveBeenCalled()
  })

  it('requires an array of JSON values and leaves service errors intact', async () => {
    const { models, list } = catalog()
    const error = new Error('no catalog')
    models
      .mockResolvedValueOnce({ result: [] })
      .mockResolvedValueOnce([{ source: Number.MAX_SAFE_INTEGER + 1 }])
      .mockRejectedValueOnce(error)
    await expect(list({})).rejects.toThrow(TypeError)
    await expect(list({})).rejects.toThrow(TypeError)
    await expect(list({})).rejects.toBe(error)
    await expect(runAiCall('ai.models', args, json({}), new Invocation({}))).rejects.toThrow(
      MissingBinding,
    )
    await expect(
      runAiCall('ai.models', args, json({}), new Invocation({ MODEL: {} })),
    ).rejects.toThrow(TypeError)
  })
})

describe('Workers AI document conversion', () => {
  const name = 'index.html'
  const media = 'text/html'
  const metadata = { id: 'file-1', name, mimeType: media }
  const result = { ...metadata, format: 'markdown', data: '# Hello', tokens: 2 }
  function fixture() {
    const toMarkdown =
      vi.fn<(file: { name: string; blob: Blob }, options?: unknown) => Promise<unknown>>()
    const ctx = new Invocation({ MODEL: { toMarkdown } })
    const convert = (options: unknown = {}) =>
      runAiCall(
        'ai.toMarkdown',
        { binding: 'MODEL', name, mime_type: media, options },
        Uint8Array.of(0, 0xff, 0, 1).subarray(1, 3),
        ctx,
      )
    return { convert, toMarkdown }
  }

  it.each([-1, 1.5, 3, 5, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an inconsistent document length %s before starting a conversion',
    async (size) => {
      const toMarkdown = vi.fn<() => Promise<unknown>>()
      const ctx = new Invocation({ MODEL: { toMarkdown } })
      const documents = [{ name, mime_type: media, size }]
      await expect(
        runAiCall('ai.toMarkdownBatch', { binding: 'MODEL', documents }, new Uint8Array(4), ctx),
      ).rejects.toThrow(TypeError)
      expect(toMarkdown).not.toHaveBeenCalled()
    },
  )

  it.each([
    { response: [result] },
    { response: [result, result, result] },
    { response: [{ ...result, name: 'other' }, result] },
    { response: [result, { ...result, name: 'other', data: false }] },
  ])('rejects a missing, extra, reordered or malformed batch result %j', async ({ response }) => {
    const toMarkdown = vi.fn<() => Promise<unknown>>().mockResolvedValue(response)
    const ctx = new Invocation({ MODEL: { toMarkdown } })
    const documents = [name, 'other'].map((file) => ({ name: file, mime_type: media, size: 2 }))
    await expect(
      runAiCall('ai.toMarkdownBatch', { binding: 'MODEL', documents }, new Uint8Array(4), ctx),
    ).rejects.toThrow(TypeError)
    expect(toMarkdown).toHaveBeenCalledOnce()
  })

  it('sends exactly the document byte range and omits default options', async () => {
    const { convert, toMarkdown } = fixture()
    toMarkdown.mockResolvedValue(result)
    expect(await convert()).toEqual(
      json({
        id: 'file-1',
        name,
        mime_type: media,
        format: 'markdown',
        tokens: 2,
        data: '# Hello',
      }),
    )
    expect(toMarkdown).toHaveBeenCalledOnce()
    const [file] = toMarkdown.mock.calls[0]
    expect(toMarkdown.mock.calls[0]).toHaveLength(1)
    expect(file.name).toBe(name)
    const { blob } = file
    expect(blob).toBeInstanceOf(Blob)
    expect(blob.type).toBe(media)
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(Uint8Array.of(255, 0))
  })

  it('combines conversion settings with gateway options and preserves empty output', async () => {
    const { convert, toMarkdown } = fixture()
    toMarkdown.mockResolvedValue({
      id: 'file',
      name,
      mimetype: media,
      format: 'text',
      tokens: 0,
      data: '',
    })
    const base = 'https://example.com/docs/page'
    const value = await convert({
      format: 'text',
      html_base_url: base,
      html_css_selector: 'main',
      image_language: 'fr',
      pdf_metadata: false,
      gateway: { id: 'proxy', cache_ttl: 0 },
    })
    expect(value).toEqual(
      json({ id: 'file', name, mime_type: media, format: 'text', tokens: 0, data: '' }),
    )
    expect(toMarkdown.mock.calls[0][1]).toEqual({
      gateway: { id: 'proxy', cacheTtl: 0 },
      conversionOptions: {
        output: { format: 'text' },
        html: { hostname: base, cssSelector: 'main' },
        image: { descriptionLanguage: 'fr' },
        pdf: { metadata: false },
      },
    })
  })

  it.each([
    { format: 'json' },
    { html_base_url: '/relative' },
    { image_language: 'unknown' },
    { pdf_metadata: 'false' },
    { html_css_selector: 123 },
    { gateway: { id: '' } },
  ])('rejects invalid conversion options %j before submitting the file', async (options) => {
    const { convert, toMarkdown } = fixture()
    await expect(convert(options)).rejects.toThrow(TypeError)
    expect(toMarkdown).not.toHaveBeenCalled()
  })

  it.each([
    { ...result, name: 'other' },
    { ...result, format: 'error', error: 'bad' },
    { ...result, error: 'bad' },
    { ...result, tokens: -1 },
    { ...result, tokens: 1.5 },
    { ...result, tokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...result, data: false },
    { ...metadata, format: 'error' },
  ])('rejects malformed conversion output %j', async (value) => {
    const { convert, toMarkdown } = fixture()
    toMarkdown.mockResolvedValue(value)
    await expect(convert()).rejects.toThrow(TypeError)
    expect(toMarkdown).toHaveBeenCalledOnce()
  })
})

describe('Workers AI binding', () => {
  it('passes model-specific JSON directly and only sets requested gateway options', async () => {
    const { run, call } = mockAi()
    const input = { messages: [{ role: 'user', content: 'こんにちは' }], max_tokens: 32 }
    const output = { response: 'hello', usage: { total_tokens: 12 } }
    run.mockResolvedValueOnce(output).mockResolvedValueOnce([0.5, -0.5])
    expect(await call('ai.run', { options: {} }, json(input))).toEqual(json(output))
    expect(run).toHaveBeenCalledWith('test/model', input)
    const gateway = {
      id: 'test',
      skip_cache: false,
      cache_ttl: 0,
      collect_log: false,
      cache_key: 'key',
      metadata: { tag: 'sample' },
    }
    expect(await call('ai.run', { options: { gateway } })).toEqual(json([0.5, -0.5]))
    expect(run).toHaveBeenLastCalledWith(
      'test/model',
      { prompt: 'hi' },
      {
        gateway: {
          id: 'test',
          skipCache: false,
          cacheTtl: 0,
          collectLog: false,
          cacheKey: 'key',
          metadata: { tag: 'sample' },
        },
      },
    )
  })

  it('adds stream:true to the input and registers a cancellable stream without consuming it', async () => {
    const { run, call, ctx } = mockAi()
    const cancel = vi.fn<() => void>()
    const chunk = new TextEncoder().encode('data: first\n\n')
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk)
      },
      cancel,
    })
    run.mockResolvedValueOnce(source)
    expect(await call('ai.stream', { options: { gateway: { id: 'test' } } })).toEqual(
      json({ id: 1 }),
    )
    expect(run).toHaveBeenCalledWith(
      'test/model',
      { prompt: 'hi', stream: true },
      { gateway: { id: 'test' } },
    )
    expect(source.locked).toBe(false)
    expect(await ctx.streams.run('stream.read', 1)).toEqual(chunk)
    await ctx.streams.run('stream.cancel', 1)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('exposes binary model output without adding a text streaming flag', async () => {
    const { run, call, ctx } = mockAi()
    const bytes = Uint8Array.of(0, 255, 1)
    const source = new ReadableStream<Uint8Array>()
    run
      .mockResolvedValueOnce(source)
      .mockResolvedValueOnce(bytes.buffer)
      .mockResolvedValueOnce(bytes.subarray(1, 2))
    expect(await call('ai.binary')).toEqual(json({ id: 1 }))
    expect(run).toHaveBeenCalledWith('test/model', { prompt: 'hi' })
    expect(ctx.streams.take(1)).toBe(source)
    expect(await call('ai.binary')).toEqual(json({ id: 2 }))
    expect(await ctx.streams.run('stream.read', 2)).toEqual(bytes)
    expect(await ctx.streams.run('stream.read', 2)).toHaveLength(0)
    expect(await call('ai.binary')).toEqual(json({ id: 3 }))
    expect(await ctx.streams.run('stream.read', 3)).toEqual(Uint8Array.of(255))
  })

  it('returns raw errors with their headers and a cancellable body handle', async () => {
    const { ctx, run, call } = mockAi()
    const cancel = vi.fn<() => void>()
    const response = new Response(new ReadableStream({ cancel }), {
      status: 429,
      statusText: 'Limit',
      headers: { 'retry-after': '30', 'cf-aig-log-id': 'job' },
    })
    run.mockResolvedValueOnce(response)
    const input = { prompt: 'tea', stream: true }
    const options = { gateway: { id: 'test', collect_log: false } }
    const bytes = await call('ai.raw', { options }, json(input))
    expect(run).toHaveBeenCalledWith('test/model', input, {
      gateway: { id: 'test', collectLog: false },
      returnRawResponse: true,
    })
    const head = decodeResponse(bytes)
    expect(head.status).toBe(429)
    expect(head.statusText).toBe('Limit')
    expect(head.headers.get('retry-after')).toBe('30')
    expect(head.headers.get('cf-aig-log-id')).toBe('job')
    expect(await head.text()).toBe('1')
    expect(response.bodyUsed).toBe(false)
    await ctx.streams.run('stream.cancel', 1)
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('returns a zero handle for empty responses and preserves binary bytes', async () => {
    const { ctx, run, call } = mockAi()
    const empty = new Response(null, { status: 204 })
    const data = Uint8Array.of(255, 0, 127)
    run.mockResolvedValueOnce(empty).mockResolvedValueOnce(new Response(data))
    expect(await call('ai.raw', { options: {} })).toStrictEqual(await encodeResponse(empty, 0))
    const head = decodeResponse(await call('ai.raw'))
    expect(await head.text()).toBe('1')
    expect(await ctx.streams.run('stream.read', 1)).toStrictEqual(data)
    expect(run).toHaveBeenCalledWith('test/model', { prompt: 'hi' }, { returnRawResponse: true })
  })

  it('checks raw stream flags and releases stream results without a response head', async () => {
    const { run, call } = mockAi()
    await expect(call('ai.raw', {}, json({ stream: 'true' }))).rejects.toThrow('stream flag')
    expect(run).not.toHaveBeenCalled()
    const cancel = vi.fn<() => void>()
    run
      .mockResolvedValueOnce(new ReadableStream({ cancel }))
      .mockResolvedValueOnce({ response: 'text' })
    await expect(call('ai.raw')).rejects.toThrow('Unexpected AI stream')
    expect(cancel).toHaveBeenCalledOnce()
    await expect(call('ai.raw')).rejects.toThrow('Invalid AI result')
  })

  it('rejects invalid calls before invoking a model', async () => {
    const { run, call } = mockAi()
    await expect(call('ai.other')).rejects.toThrow('Unknown AI operation')
    await expect(call('ai.run', { binding: 'missing' })).rejects.toThrow(MissingBinding)
    await expect(call('ai.run', { binding: 'toString' })).rejects.toThrow(MissingBinding)
    await expect(call('ai.run', { model: '' })).rejects.toThrow('model')
    await expect(call('ai.run', {}, json(null))).rejects.toThrow('input')
    await expect(call('ai.run', {}, json([]))).rejects.toThrow('input')
    await expect(call('ai.run', {}, json({ stream: true }))).rejects.toThrow('stream flag')
    await expect(call('ai.run', {}, Uint8Array.of(255))).rejects.toThrow(TypeError)
    await expect(call('ai.run', {}, Uint8Array.of(123))).rejects.toThrow(SyntaxError)
    const withGateway = (gateway: unknown) => call('ai.stream', { options: { gateway } })
    await expect(withGateway({})).rejects.toThrow('gateway')
    await expect(withGateway({ id: 'x', cache_ttl: -1 })).rejects.toThrow('gateway')
    await expect(withGateway({ id: 'x', skip_cache: 'true' })).rejects.toThrow('gateway')
    await expect(withGateway({ id: 'x', metadata: [] })).rejects.toThrow('gateway')
    expect(run).not.toHaveBeenCalled()
  })

  it.each(['ai.run', 'ai.stream', 'ai.binary', 'ai.raw'])(
    'checks numeric inputs before %s',
    async (op) => {
      const { run, call } = mockAi()
      await Promise.all(
        ['9007199254740993', '-9007199254740992', '1e400'].map(async (number) => {
          const payload = new TextEncoder().encode(`{"messages":[{"id":${number}}]}`)
          await expect(call(op, {}, payload)).rejects.toThrow('Invalid JSON number')
        }),
      )
      expect(run).not.toHaveBeenCalled()
    },
  )

  it('keeps safe integers, decimal model outputs and large string IDs intact', async () => {
    const { run, call } = mockAi()
    const input = { seed: Number.MAX_SAFE_INTEGER, id: '9007199254740993' }
    const output = { response: '雪', embedding: [-0.25, 1e-16], tokens: Number.MAX_SAFE_INTEGER }
    run.mockResolvedValueOnce(output)
    expect(await call('ai.run', {}, json(input))).toStrictEqual(json(output))
    expect(run).toHaveBeenCalledWith('test/model', input)
  })

  it('rejects outputs that would change when converted to JSON without reading getters', async () => {
    const get = vi.fn<() => string>(() => 'hidden')
    const accessor = Object.defineProperty({}, 'text', { enumerable: true, get })
    const invalid = [Infinity, 2 ** 53, undefined, new Date(), Array<number>(1), accessor]
    await Promise.all(
      invalid.map(async (item) => {
        const { run, call } = mockAi()
        run.mockResolvedValueOnce({ result: item })
        await expect(call('ai.run')).rejects.toThrow(TypeError)
      }),
    )
    expect(get).not.toHaveBeenCalled()
  })

  it.each(['ai.run', 'ai.stream', 'ai.binary'])(
    'releases unexpected Response bodies on %s',
    async (op) => {
      const { run, call } = mockAi()
      const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
      run.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      await expect(call(op)).rejects.toThrow('Invalid AI result')
      expect(cancel).toHaveBeenCalledTimes(1)
    },
  )

  it('propagates failures and rejects responses of the wrong kind', async () => {
    const { run, call } = mockAi()
    const cancel = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('cleanup failed'))
    run
      .mockRejectedValueOnce(new Error('inference failed'))
      .mockResolvedValueOnce(new ReadableStream({ cancel }))
      .mockResolvedValueOnce(Uint8Array.of(255))
      .mockResolvedValue({ response: 'not a stream' })
    await expect(call('ai.run')).rejects.toThrow('inference failed')
    await expect(call('ai.run')).rejects.toThrow('Unexpected AI stream')
    expect(cancel).toHaveBeenCalledTimes(1)
    await expect(call('ai.run')).rejects.toThrow('Unexpected AI bytes')
    await expect(call('ai.stream')).rejects.toThrow('Invalid AI result')
    await expect(call('ai.binary')).rejects.toThrow('Invalid AI result')
  })
})
