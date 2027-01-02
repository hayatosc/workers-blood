import { describe, expect, it, vi } from 'vitest'
import { Streams } from '../../js/invocation.ts'
import worker from './worker.ts'

describe('AI Search on workerd with a local binding', () => {
  const url = 'https://app/ai/search'
  const item = {
    key: 'docs/茶.md',
    timestamp: 1743081600000,
    metadata: { category: 'guide', published: false },
  }
  const chunk = { id: 'found', type: 'text', score: 0.9, item }

  it('lists instances in a namespace and checks the requested page and identities', async () => {
    const docs = {
      id: 'docs',
      type: 'd1',
      source: 'guides',
      namespace: 'wiki',
      status: 'waiting',
      paused: false,
    }
    const page = {
      result: [docs],
      result_info: { page: 2, per_page: 100, count: 1, total_count: 101 },
    }
    const list = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ result: [] })
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ result: [{ id: ' ' }] })
    const request = (query = '') =>
      worker.fetch(new Request('https://app/ai/instances' + query), { TEST_SEARCH: { list } })
    expect(await (await request()).json()).toEqual({ result: [] })
    expect(list).toHaveBeenCalledExactlyOnceWith({
      page: 1,
      per_page: 20,
      order_by_direction: 'desc',
    })
    expect(await (await request('?search=doc')).json()).toEqual(page)
    expect(list).toHaveBeenLastCalledWith({
      page: 2,
      per_page: 100,
      search: 'doc',
      order_by_direction: 'asc',
    })
    expect(await (await request()).text()).toContain('BadWire')
    expect(await (await request()).text()).toContain('BadWire')
    expect(await (await request('?instance=docs')).text()).toContain('Failed')
    expect(list).toHaveBeenCalledTimes(4)
  })

  it('reads index settings and stats from named instances and direct bindings', async () => {
    const docs = {
      id: 'docs',
      paused: true,
      embedding_model: 'vector',
      index_method: { vector: true, keyword: false },
      fusion_method: 'rrf',
      score_threshold: 0,
      cache: false,
      cache_ttl: 7200,
      indexing_options: { keyword_tokenizer: 'trigram', use_ocr: true },
      retrieval_options: {
        keyword_match_mode: 'or',
        boost_by: [{ field: 'date', direction: 'desc' }],
      },
      custom_metadata: [{ field_name: 'date', data_type: 'datetime' }],
      last_activity: '2026-12-08T12:00:00Z',
    }
    const progress = {
      queued: 0,
      running: 1,
      completed: 25,
      error: 1,
      skipped: 0,
      outdated: 3,
      last_activity: docs.last_activity,
      file_embed_errors: { guide: { reason: 'empty' } },
      engine: {
        vectorize: { vectorsCount: 71, dimensions: 768 },
        r2: { payloadSizeBytes: 2 ** 34, metadataSizeBytes: 96, objectCount: 26 },
      },
    }
    const info = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ ...docs, type: null, source: null })
    const stats = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(progress)
      .mockResolvedValueOnce({ completed: 0 })
      .mockResolvedValueOnce({ queued: -1 })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ info, stats })
    const request = (method: string, id = '') =>
      worker.fetch(
        new Request('https://app/ai/instances?' + method + '=1' + (id && '&instance=' + id)),
        { TEST_SEARCH: id ? { get } : { info, stats } },
      )
    expect(await (await request('info', 'docs')).json()).toEqual(docs)
    expect(get).toHaveBeenCalledExactlyOnceWith('docs')
    expect(info).toHaveBeenCalledExactlyOnceWith()
    expect(await (await request('info')).json()).toEqual(docs)
    expect(await (await request('info', 'other')).text()).toContain('BadWire')
    expect(await (await request('stats')).json()).toEqual(progress)
    expect(stats).toHaveBeenCalledExactlyOnceWith()
    expect(await (await request('stats', 'docs')).json()).toEqual({ completed: 0 })
    expect(await (await request('stats')).text()).toContain('BadWire')
  })

  it('reindexes a specific item and checks the returned identity', async () => {
    const queued = { id: 'old', key: item.key, status: 'queued', metadata: item.metadata }
    const sync = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(queued)
      .mockResolvedValueOnce({ ...queued, id: 'another' })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ sync })
    const reindex = () =>
      worker.fetch(new Request('https://app/ai/items?sync=old', { method: 'POST' }), {
        TEST_SEARCH: { items: { get } },
      })
    expect(await (await reindex()).json()).toEqual(queued)
    expect(get).toHaveBeenCalledExactlyOnceWith('old')
    expect(sync).toHaveBeenCalledExactlyOnceWith()
    expect(await (await reindex()).text()).toContain('BadWire')
  })

  it('starts an indexing job with an optional description limited by Unicode characters', async () => {
    const description = '🍵'.repeat(255)
    const job = { id: 'now', source: 'user' }
    const create = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(job)
      .mockResolvedValueOnce({ ...job, description })
    const start = (body?: string) =>
      worker.fetch(new Request('https://app/ai/jobs', { method: 'POST', body }), {
        TEST_SEARCH: { jobs: { create } },
      })
    expect(await (await start()).json()).toEqual(job)
    expect(await (await start(description)).json()).toEqual({ ...job, description })
    expect((await start(description + 'a')).status).toBe(500)
    expect(create.mock.calls).toEqual([[], [{ description }]])
  })

  it('lists, inspects and cancels a job on a named search instance', async () => {
    const job = { id: 'scheduled', source: 'schedule', started_at: '2026-12-08T11:10:12Z' }
    const cancelled = { ...job, ended_at: '2026-12-08T12:00:00Z', end_reason: 'cancelled' }
    const list = vi.fn<() => Promise<unknown>>().mockResolvedValue({ result: [job] })
    const info = vi.fn<() => Promise<unknown>>().mockResolvedValue(job)
    const logsPage = {
      result: [{ id: 73, message: 'indexed 茶', message_type: 0, created_at: 1796729422.125 }],
      result_info: { page: 2, per_page: 500, count: 1, total_count: 501 },
    }
    const logs = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(logsPage)
      .mockResolvedValueOnce({ ...logsPage, result: [] })
    const cancel = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(cancelled)
      .mockResolvedValueOnce({ ...cancelled, id: 'different' })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ info, logs, cancel })
    const instance = vi.fn<(name: string) => unknown>().mockReturnValue({ jobs: { list, get } })
    const request = (suffix = '', method = 'GET') =>
      worker.fetch(new Request('https://app/ai/jobs?instance=docs' + suffix, { method }), {
        TEST_SEARCH: { get: instance },
      })
    const id = '&id=scheduled'
    expect(await (await request()).json()).toEqual({ result: [job] })
    expect(instance).toHaveBeenCalledExactlyOnceWith('docs')
    expect(list).toHaveBeenCalledExactlyOnceWith({ page: 1, per_page: 20 })
    expect(await (await request(id)).json()).toEqual(job)
    expect(get).toHaveBeenCalledExactlyOnceWith('scheduled')
    expect(await (await request(id + '&logs=1')).json()).toEqual(logsPage)
    expect(logs).toHaveBeenCalledExactlyOnceWith({ page: 2, per_page: 500 })
    expect(await (await request(id + '&logs=1')).text()).toContain('BadWire')
    expect(await (await request(id, 'DELETE')).json()).toEqual(cancelled)
    expect(cancel).toHaveBeenCalledExactlyOnceWith()
    expect(await (await request(id, 'DELETE')).text()).toContain('BadWire')
  })

  it('paginates document processing logs with the exact cursor from a named instance', async () => {
    const cursor = 'next=茶+/&'
    const record = {
      timestamp: '2026-11-05T10:24:00Z',
      action: 'indexed',
      message: '文書',
      fileKey: item.key,
      chunkCount: 0,
      processingTimeMs: 2.5,
      errorType: 'partial',
    }
    const first = {
      result: [record],
      result_info: { count: 1, per_page: 50, cursor, truncated: true },
    }
    const last = {
      result: [],
      result_info: { count: 0, per_page: 50, cursor: null, truncated: false },
    }
    const logs = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(first)
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ logs })
    const instance = vi.fn<(name: string) => unknown>().mockReturnValue({ items: { get } })
    const read = (suffix = '') =>
      worker.fetch(new Request('https://app/ai/items?instance=docs&id=indexed&logs=1' + suffix), {
        TEST_SEARCH: { get: instance },
      })
    expect(await (await read()).json()).toEqual(first)
    const more = '&cursor=' + encodeURIComponent(cursor)
    expect(await (await read(more)).json()).toEqual(last)
    expect(logs.mock.calls).toEqual([[{ limit: 50 }], [{ limit: 50, cursor }]])
    expect(instance.mock.calls).toEqual([['docs'], ['docs']])
    expect(get.mock.calls).toEqual([['indexed'], ['indexed']])
    expect(await (await read(more)).text()).toContain('BadWire')
  })

  it('reads typed indexed chunks by byte position and rejects reversed spans', async () => {
    const first = { id: 'a', text: '茶', start_byte: 25, end_byte: 28, item }
    const second = { id: 'b', text: '🍵', start_byte: 28, end_byte: 32 }
    const result_info = { count: 2, limit: 2, offset: 5, total: 7 }
    const page = { result: [first, second], result_info }
    const chunks = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ result: [first, { ...second, end_byte: 27 }], result_info })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ chunks })
    const read = () =>
      worker.fetch(new Request('https://app/ai/items?id=source&chunks=5'), {
        TEST_SEARCH: { items: { get } },
      })
    expect(await (await read()).json()).toEqual(page)
    expect(get).toHaveBeenCalledExactlyOnceWith('source')
    expect(chunks).toHaveBeenCalledExactlyOnceWith({ limit: 2, offset: 5 })
    expect(await (await read()).text()).toContain('BadWire')
  })

  it('waits for the document deletion and surfaces a rejection from the binding', async () => {
    const remove = vi
      .fn<(id: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('missing'))
    const request = () =>
      worker.fetch(new Request('https://app/ai/items?id=old', { method: 'DELETE' }), {
        TEST_SEARCH: { items: { delete: remove } },
      })
    expect((await request()).status).toBe(204)
    expect((await request()).status).toBe(500)
    expect(remove.mock.calls).toEqual([['old'], ['old']])
  })

  it('uploads text and hands a document stream directly to another upload', async () => {
    const receipt = { id: '1', key: 'notes.txt' }
    const bytes = new TextEncoder().encode('草稿'.repeat(4000))
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    const download = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      body,
      filename: 'source.txt',
      size: bytes.length,
      contentType: 'text/plain',
    })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ download })
    const upload = vi
      .fn<(name: string, value: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ ...receipt, status: 'queued' })
      .mockImplementationOnce(async (_name, value) => {
        expect(value).toBe(body)
        expect(await new Response(body).text()).toBe('草稿'.repeat(4000))
        return receipt
      })
    const post = (suffix: string, doc?: string) =>
      worker.fetch(new Request('https://app/ai/items' + suffix, { method: 'POST', body: doc }), {
        TEST_SEARCH: { items: { get, upload } },
      })
    expect(await (await post('', 'guide🍵')).json()).toEqual(receipt)
    expect(upload).toHaveBeenCalledExactlyOnceWith('notes.txt', 'guide🍵')
    expect(await (await post('?copy=source')).json()).toEqual(receipt)
    expect(get).toHaveBeenCalledExactlyOnceWith('source')
    expect(upload).toHaveBeenCalledTimes(2)
  })

  it('releases a transferred document when Blood rejects its new name', async () => {
    const cancel = vi.fn<() => void>()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const download = () => ({ body, filename: 'source.txt', size: 7, contentType: 'text/plain' })
    const upload = vi.fn<() => Promise<unknown>>()
    const dispose = vi.spyOn(Streams.prototype, 'dispose')
    try {
      const response = await worker.fetch(
        new Request('https://app/ai/items?copy=source&name=' + 'a'.repeat(129), { method: 'POST' }),
        { TEST_SEARCH: { items: { get: () => ({ download }), upload } } },
      )
      expect(response.status).toBe(500)
      expect(await response.text()).toContain('Failed')
      expect(upload).not.toHaveBeenCalled()
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
      expect(cancel).toHaveBeenCalledBefore(dispose)
    } finally {
      dispose.mockRestore()
    }
  })

  it('polls once through the binding and returns the actual document status', async () => {
    const data = Uint8Array.from({ length: 8193 }, (_, i) => i % 256)
    const result = { id: '2', key: '文書.pdf', status: 'running', metadata: item.metadata }
    const uploadAndPoll = vi
      .fn<(name: string, blob: Blob, options: unknown) => Promise<unknown>>()
      .mockResolvedValue(result)
    const get = vi.fn<(name: string) => unknown>().mockReturnValue({ items: { uploadAndPoll } })
    const response = await worker.fetch(
      new Request('https://app/ai/items?instance=docs&poll=1', { method: 'POST', body: data }),
      { TEST_SEARCH: { get } },
    )
    expect(await response.json()).toEqual(result)
    expect(uploadAndPoll).toHaveBeenCalledExactlyOnceWith('文書.pdf', expect.any(Blob), {
      metadata: { category: 'guide' },
      pollIntervalMs: 250,
      timeoutMs: 5000,
    })
    const [, blob] = uploadAndPoll.mock.calls[0]
    expect(blob.type).toBe('application/pdf')
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data)
  })

  it('lists indexed documents and checks individual status without dropping optional fields', async () => {
    const doc = {
      id: 'id-1',
      key: item.key,
      source_id: 'builtin',
      status: 'completed',
      chunks_count: 2,
      file_size: 16384,
      metadata: item.metadata,
      namespace: 'default',
      created_at: '2026-12-09T00:00:00Z',
    }
    const result_info = { count: 1, page: 2, per_page: 3, total_count: 4 }
    const list = vi
      .fn<(query: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ result: [doc], result_info })
      .mockResolvedValueOnce({ result: [], result_info })
    const failure = {
      id: 'id-1',
      key: item.key,
      status: 'error',
      error: 'Unsupported file',
      next_action: 'INDEX',
    }
    const info = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(failure)
      .mockResolvedValueOnce({ ...doc, id: 'other' })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ info })
    const instance = vi.fn<(name: string) => unknown>().mockReturnValue({ items: { list, get } })
    const call = (suffix = '') =>
      worker.fetch(new Request('https://app/ai/items?instance=docs' + suffix), {
        TEST_SEARCH: { get: instance },
      })
    expect(await (await call()).json()).toEqual({ result: [doc], result_info })
    expect(instance).toHaveBeenCalledExactlyOnceWith('docs')
    expect(list).toHaveBeenCalledExactlyOnceWith({
      page: 2,
      per_page: 3,
      sort_by: 'modified_at',
      status: 'completed',
      source: 'builtin',
      metadata_filter: '{"category":"guide"}',
    })
    expect(await (await call('&id=id-1')).json()).toEqual(failure)
    expect(get).toHaveBeenCalledExactlyOnceWith('id-1')
    expect(await (await call('&id=id-1')).text()).toContain('BadWire')
    expect(await (await call()).text()).toContain('BadWire')
  })

  it('forwards the original document as a stream with its byte length and media type', async () => {
    const bytes = Uint8Array.from({ length: 131073 }, (_, i) => i % 256)
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 65536))
        controller.enqueue(bytes.subarray(65536))
        controller.close()
      },
    })
    const download = vi.fn<() => Promise<unknown>>().mockResolvedValue({
      body,
      contentType: 'application/pdf',
      size: bytes.length,
      filename: '文書.pdf',
    })
    const get = vi.fn<(id: string) => unknown>().mockReturnValue({ download })
    const res = await worker.fetch(new Request('https://app/ai/items?id=one&download=1'), {
      TEST_SEARCH: { items: { get } },
    })
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('x-size')).toBe(String(bytes.length))
    expect(res.headers.get('x-filename')).toBe(encodeURIComponent('文書.pdf'))
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes)
    expect(get).toHaveBeenCalledExactlyOnceWith('one')
    expect(download).toHaveBeenCalledOnce()
  })

  it('preserves typed metadata and ranked passages through the instance binding', async () => {
    const text = '緑茶🍵'.repeat(1250)
    const scoring_details = {
      vector_score: 0.85,
      keyword_score: 0.7,
      keyword_rank: 1,
      vector_rank: 3,
      reranking_score: 0.9,
      fusion_method: 'max',
    }
    const chunks = [
      { ...chunk, text, scoring_details },
      { ...chunk, id: 'second', item: { key: 'tea' }, text: '', score: 0 },
    ]
    const search = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValue({ search_query: '緑茶', chunks, extra: 'ignored' })
    const response = await worker.fetch(new Request(url), { TEST_SEARCH: { search } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ search_query: '緑茶', chunks })
    expect(search).toHaveBeenCalledExactlyOnceWith({
      query: '雪と茶',
      ai_search_options: { retrieval: {} },
    })
  })

  it('sends conversation history and filters to one named instance and accepts metadata-only hits', async () => {
    const result = { search_query: 'tea', chunks: [chunk] }
    const search = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue(result)
    const get = vi.fn<(name: string) => unknown>().mockReturnValue({ search })
    const response = await worker.fetch(new Request(url + '?instance=docs'), {
      TEST_SEARCH: { get },
    })
    expect(await response.json()).toEqual(result)
    expect(get).toHaveBeenCalledExactlyOnceWith('docs')
    expect(search).toHaveBeenCalledExactlyOnceWith({
      messages: [
        { role: 'system', content: 'Use the guide.' },
        { role: 'user', content: 'Where is the tea?' },
      ],
      ai_search_options: {
        retrieval: {
          retrieval_type: 'hybrid',
          fusion_method: 'rrf',
          keyword_match_mode: 'or',
          max_num_results: 5,
          context_expansion: 0,
          match_threshold: 0.5,
          metadata_only: true,
          return_on_failure: false,
          filters: { category: 'guide' },
        },
      },
    })
  })

  it('keeps partial failures separate from ranked hits when searching multiple instances', async () => {
    const chunks = [{ ...chunk, instance_id: 'docs' }]
    const errors = [{ instance_id: 'archive', message: 'Unavailable' }]
    const page = { chunks, errors, search_query: '茶' }
    const search = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, chunks: [chunk] })
      .mockResolvedValueOnce({
        ...page,
        errors: [{ instance_id: 'other', message: 'Invalid source' }],
      })
    const chat = { chunks, errors, choices: [{ message: { role: 'assistant', content: null } }] }
    const chatCompletions = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce(chat)
    const get = vi.fn<(name: string) => unknown>()
    const invoke = (path: string) =>
      worker.fetch(new Request('https://app/ai/' + path + '?multi=1'), {
        TEST_SEARCH: { search, chatCompletions, get },
      })
    expect(await (await invoke('search')).json()).toEqual(page)
    expect(search).toHaveBeenCalledExactlyOnceWith({
      query: '雪と茶',
      ai_search_options: { instance_ids: ['docs', 'archive'], retrieval: {} },
    })
    expect(await (await invoke('chat')).json()).toEqual(chat)
    expect(chatCompletions.mock.calls[0]?.[0]).toMatchObject({
      ai_search_options: { instance_ids: ['docs', 'archive'], retrieval: { max_num_results: 2 } },
    })
    expect(await (await invoke('search')).text()).toContain('BadWire')
    expect(await (await invoke('search')).text()).toContain('BadWire')
    expect(get).not.toHaveBeenCalled()
  })

  it('returns chat choices, usage and typed sources together', async () => {
    const chat = {
      id: '123',
      object: 'chat.completion',
      created: 1743081600,
      model: 'test/chat',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'お茶🍵'.repeat(2000) },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 112, completion_tokens: 53, total_tokens: 165 },
      chunks: [{ ...chunk, text: 'Tea is here.' }],
    }
    const chatCompletions = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce(chat)
      .mockResolvedValueOnce({ ...chat, chunks: [{ ...chunk, score: -1 }] })
    const get = vi.fn<(name: string) => unknown>().mockReturnValue({ chatCompletions })
    const run = () =>
      worker.fetch(new Request('https://app/ai/chat?instance=docs'), { TEST_SEARCH: { get } })
    expect(await (await run()).json()).toEqual(chat)
    expect(get).toHaveBeenCalledExactlyOnceWith('docs')
    expect(chatCompletions).toHaveBeenCalledExactlyOnceWith({
      model: 'test/chat',
      stream: false,
      ai_search_options: { retrieval: { max_num_results: 2 } },
      messages: [
        { role: 'system', content: 'Use the guide.' },
        { role: 'user', content: 'Where is the tea?' },
      ],
    })
    expect(await (await run()).text()).toContain('BadWire')
  })

  it('forwards source events, split Unicode deltas and the final SSE marker', async () => {
    const events =
      'event: chunks\ndata: ' +
      JSON.stringify([chunk]) +
      '\n\ndata: {"choices":[{"delta":{"content":"茶"}}]}\n\ndata: [DONE]\n\n'
    const bytes = new TextEncoder().encode(events)
    const split = bytes.lastIndexOf(0xe8) + 1
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, split))
        controller.enqueue(bytes.slice(split))
        controller.close()
      },
    })
    const chatCompletions = vi.fn<(input: unknown) => Promise<unknown>>().mockResolvedValue(stream)
    const res = await worker.fetch(new Request('https://app/ai/chat?stream=1'), {
      TEST_SEARCH: { chatCompletions },
    })
    expect(res.headers.get('content-type')).toBe('text/event-stream')
    expect(await res.text()).toBe(events)
    expect(chatCompletions).toHaveBeenCalledExactlyOnceWith({
      stream: true,
      ai_search_options: { retrieval: {} },
      messages: [
        { role: 'system', content: 'Use the guide.' },
        { role: 'user', content: 'Where is the tea?' },
      ],
    })
  })

  it('separates an empty result from invalid hits and binding failures', async () => {
    const search = vi
      .fn<(input: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ search_query: 'x', chunks: [] })
      .mockResolvedValueOnce({ search_query: 'x', chunks: [{ ...chunk, score: 1.01 }] })
      .mockResolvedValueOnce({
        search_query: 'x',
        chunks: [{ ...chunk, item: { ...item, metadata: { category: 1 } } }],
      })
      .mockRejectedValueOnce(new Error('offline'))
    const run = () => worker.fetch(new Request(url), { TEST_SEARCH: { search } })
    expect(await (await run()).json()).toEqual({ search_query: 'x', chunks: [] })
    expect(await (await run()).text()).toContain('BadWire')
    expect(await (await run()).text()).toContain('BadWire')
    expect(await (await run()).text()).toContain('Failed')
  })
})

describe('Workers AI with a local binding on workerd', () => {
  it('lists models with optional filters and returns typed nested metadata in catalog order', async () => {
    const task = { id: 'task-1', name: 'Text Generation', description: 'Generates text' }
    const first = {
      id: 'model-1',
      name: 'example/word',
      description: '茶🍵'.repeat(1000),
      source: 0,
      task,
      tags: ['text', 'public'],
      properties: [{ property_id: 'context', value: '8192' }],
    }
    const second = {
      ...first,
      id: 'model-2',
      name: 'example/short',
      description: '',
      tags: [],
      properties: [],
    }
    const models = vi
      .fn<(query: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce([{ ...first, extra: 'ignored' }, second])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...first, task: { id: 'missing-name' } }])
      .mockRejectedValueOnce(new Error('catalog unavailable'))
    const list = (query = '') =>
      worker.fetch(new Request('https://app/ai/models' + query), { TEST_AI: { models } })
    const page = await list('?q=tea+%E9%9B%AA')
    expect(page.status).toBe(200)
    expect(await page.json()).toEqual([first, second])
    expect(models).toHaveBeenNthCalledWith(1, {
      author: 'example',
      hide_experimental: false,
      page: 2,
      per_page: 10,
      search: 'tea 雪',
      source: 0,
      task: 'Text Generation',
    })
    expect(await (await list()).json()).toEqual([])
    expect(models).toHaveBeenNthCalledWith(2, {})
    expect((await list()).status).toBe(500)
    expect((await list()).status).toBe(500)
    expect(models).toHaveBeenCalledTimes(4)
  })

  const prompt = 'こんにちは "Blood"'
  const request = (path = '/ai') =>
    new Request(`https://example.com${path}`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
    })

  it('converts binary documents once and exposes per-document failures separately', async () => {
    const url = 'https://app/ai/convert'
    const bytes = Uint8Array.from({ length: 8192 }, (_, i) => i % 256)
    const data = '茶🍵'.repeat(1200)
    const info = { id: 'file', name: '文書.pdf', mimeType: 'application/pdf' }
    const toMarkdown = vi
      .fn<(file: { name: string; blob: Blob }, options: unknown) => Promise<unknown>>()
      .mockResolvedValueOnce({ ...info, format: 'text', data, tokens: 1200 })
      .mockResolvedValueOnce({ ...info, format: 'error', error: 'unsupported document' })
      .mockRejectedValueOnce(new Error('binding unavailable'))
    const convert = () =>
      worker.fetch(new Request(url, { method: 'POST', body: bytes }), { TEST_AI: { toMarkdown } })
    const success = await convert()
    expect(await success.text()).toBe(data)
    expect(success.headers.get('x-tokens')).toBe('1200')
    expect(toMarkdown).toHaveBeenCalledOnce()
    const [file, options] = toMarkdown.mock.calls[0]
    expect(file.name).toBe(info.name)
    expect(file.blob.type).toBe(info.mimeType)
    expect(new Uint8Array(await file.blob.arrayBuffer())).toEqual(bytes)
    expect(options).toEqual({
      conversionOptions: { output: { format: 'text' }, pdf: { metadata: false } },
    })
    const failed = await convert()
    expect(failed.status).toBe(422)
    expect(await failed.text()).toBe('unsupported document')
    expect((await convert()).status).toBe(500)
    expect(toMarkdown).toHaveBeenCalledTimes(3)
  })

  it('keeps mixed conversion outcomes in order across repeated names and empty files', async () => {
    const url = 'https://app/ai/convert?batch'
    const pdf = { name: '文書.pdf', mimeType: 'application/pdf' }
    const files = [
      { ...pdf, id: '0', format: 'markdown', tokens: 1024, data: '茶'.repeat(2048) },
      { ...pdf, id: '1', format: 'error', error: 'empty file' },
      {
        id: '2',
        name: 'cover.html',
        mimeType: 'text/html',
        format: 'markdown',
        tokens: 2,
        data: '# 茶',
      },
    ]
    const toMarkdown = vi
      .fn<(docs: { name: string; blob: Blob }[], options: unknown) => Promise<unknown>>()
      .mockResolvedValue(files)
    const bytes = Uint8Array.of(0, 254, 1)
    const response = await worker.fetch(new Request(url, { method: 'POST', body: bytes }), {
      TEST_AI: { toMarkdown },
    })
    expect(await response.json()).toEqual(
      files.map(({ mimeType, ...rest }) => ({ ...rest, mime_type: mimeType })),
    )
    expect(toMarkdown).toHaveBeenCalledOnce()
    const [docs, options] = toMarkdown.mock.calls[0]
    expect(options).toStrictEqual({
      gateway: { id: 'test', cacheTtl: 0, collectLog: false },
      conversionOptions: {
        html: { hostname: 'https://docs.example/guide/', cssSelector: 'main' },
        image: { descriptionLanguage: 'fr' },
      },
    })
    expect(docs.map(({ name }) => name)).toEqual(files.map(({ name }) => name))
    expect(docs.map(({ blob }) => blob.type)).toEqual(['application/pdf', '', 'text/html'])
    expect(new Uint8Array(await docs[0].blob.arrayBuffer())).toEqual(bytes)
    expect(docs[1].blob.size).toBe(0)
    expect(await docs[2].blob.text()).toBe('<h1>茶</h1>')
    const empty = await worker.fetch(new Request(url, { method: 'POST' }), {})
    expect(await empty.json()).toEqual([])
  })

  it('lists the supported formats supplied by the conversion binding', async () => {
    const formats = [{ extension: 'html', mimeType: 'text/html' }]
    const result = await worker.fetch(new Request('https://app/ai/convert'), {
      TEST_AI: { toMarkdown: () => ({ supported: () => Promise.resolve(formats) }) },
    })
    expect(await result.json()).toEqual(formats)
  })

  it('forwards Web Search results and gateway errors without repeating a query', async () => {
    const query = '茶の産地 🍵'
    const items = [
      { title: '茶', url: 'https://example.org/tea', description: '緑茶'.repeat(1200) },
    ]
    const result = { items, metadata: { query, requestId: 'found', latencyMs: 63 } }
    const websearch = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json(result))
      .mockResolvedValueOnce(
        new Response('busy', { status: 429, headers: { 'Retry-After': '25' } }),
      )
    const invoke = (body: string) =>
      worker.fetch(new Request('https://app/ai/websearch', { method: 'POST', body }), {
        TEST_AI: { websearch },
      })
    const rejected = await invoke('🍵'.repeat(1025))
    expect(rejected.status).toBe(500)
    expect(await rejected.text()).toBe('search failed: CallError.Failed')
    expect(websearch).not.toHaveBeenCalled()
    const found = await invoke(query)
    expect(found.status).toBe(200)
    expect(await found.json()).toEqual(result)
    expect(websearch).toHaveBeenCalledExactlyOnceWith({
      gatewayId: 'main',
      query,
      provider: 'exa',
      limit: 3,
      byokAlias: 'news',
    })
    const limited = await invoke(query)
    expect(limited.status).toBe(429)
    expect(limited.headers.get('retry-after')).toBe('25')
    expect(await limited.text()).toBe('busy')
    expect(websearch).toHaveBeenCalledTimes(2)
  })

  it('submits one inference batch and reuses its receipt across Workers invocations', async () => {
    const inputs = [{ prompt }, { prompt: 'second' }]
    const model = 'test/text'
    const request_id = 'batch-1'
    const usage = { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 }
    const first = {
      id: 0,
      success: true,
      result: { response: '答え'.repeat(1500) },
      external_reference: 'ref',
    }
    const second = { id: 1, success: false, error: { message: 'busy' } }
    const run = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ request_id, model, status: 'queued' })
      .mockResolvedValueOnce({ request_id, status: 'running' })
      .mockResolvedValueOnce({ responses: [second, first], usage })
    const call = (path: string, input: unknown) =>
      worker.fetch(
        new Request('https://app/ai/batch' + path, { method: 'POST', body: JSON.stringify(input) }),
        { TEST_AI: { run } },
      )
    const queued = await call('', inputs)
    expect(queued.status).toBe(202)
    const receipt: unknown = await queued.json()
    expect(receipt).toEqual({ model, request_id, count: 2 })
    expect(run).toHaveBeenNthCalledWith(1, model, { requests: inputs }, { queueRequest: true })
    expect(await (await call('/status', receipt)).json()).toEqual({ status: 'running' })
    const completed = await call('/status', receipt)
    expect(await completed.json()).toEqual({
      status: 'completed',
      responses: [first, second],
      usage,
    })
    expect(run).toHaveBeenNthCalledWith(2, model, { request_id })
    expect(run).toHaveBeenNthCalledWith(3, model, { request_id })
    expect(run).toHaveBeenCalledTimes(3)
  })

  it('uses the Blood output type as a JSON schema and retains usage without repeating inference', async () => {
    const response = { shopName: '緑茶', products: ['茶葉'.repeat(1200), '煎茶'] }
    const usage = { prompt_tokens: 24, completion_tokens: 256, total_tokens: 280 }
    const run = vi.fn<() => Promise<unknown>>().mockResolvedValue({ response, usage })
    const result = await worker.fetch(request('/ai/json'), { TEST_AI: { run } })
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ response, usage })
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'test/text',
      {
        messages: [
          { role: 'system', content: 'Extract products' },
          { role: 'user', content: prompt },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            type: 'object',
            properties: {
              shopName: { type: 'string' },
              products: { type: 'array', items: { type: 'string' } },
            },
            required: ['shopName', 'products'],
          },
        },
      },
      { tags: ['extract'] },
    )
  })

  it('rejects a model response that fails the requested JSON schema', async () => {
    const run = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ response: { shopName: '緑茶', products: [42] } })
    const result = await worker.fetch(request('/ai/json'), { TEST_AI: { run } })
    expect(result.status).toBe(500)
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('round-trips a typed result larger than the host buffer without repeating inference', async () => {
    const response = '答え'.repeat(1500)
    const run = vi.fn<() => Promise<unknown>>().mockResolvedValue({ response })
    const result = await worker.fetch(request(), { TEST_AI: { run } })
    expect(result.status).toBe(200)
    expect(await result.text()).toBe(response)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(
      'test/text',
      { prompt },
      { gateway: { id: 'test', skipCache: false, cacheTtl: 60 }, tags: ['team:docs', 'v1.2'] },
    )
  })

  it('forwards SSE and binary responses via invocation streams', async () => {
    const sse = 'data: one\n\ndata: [DONE]\n\n'
    const bytes = Uint8Array.of(255, 0, 128)
    const run = vi
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(new Response(sse).body)
      .mockResolvedValueOnce(bytes)
    const bindings = { TEST_AI: { run } }
    const text = await worker.fetch(request('/ai/stream'), bindings)
    expect(text.headers.get('content-type')).toBe('text/event-stream')
    expect(await text.text()).toBe(sse)
    expect(run).toHaveBeenCalledWith('test/text', { prompt, stream: true })
    const binary = await worker.fetch(request('/ai/binary'), bindings)
    expect(binary.headers.get('content-type')).toBe('application/octet-stream')
    expect(new Uint8Array(await binary.arrayBuffer())).toEqual(bytes)
    expect(run).toHaveBeenCalledWith('test/image', { prompt })
  })

  it('forwards a raw 429, a bodyless 204 and a large binary response without repeating inference', async () => {
    const data = Uint8Array.from({ length: 1024 * 1024 + 3 }, (_, i) => i * 37 + 13)
    const run = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response('slow down', {
          status: 429,
          statusText: 'Limit',
          headers: { 'retry-after': '45', 'cf-aig-log-id': 'job' },
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(data))
    const invoke = () => worker.fetch(request('/ai/raw'), { TEST_AI: { run } })
    const limited = await invoke()
    expect(limited.status).toBe(429)
    expect(limited.statusText).toBe('Limit')
    expect(limited.headers.get('retry-after')).toBe('45')
    expect(limited.headers.get('cf-aig-log-id')).toBe('job')
    expect(await limited.text()).toBe('slow down')
    const empty = await invoke()
    expect(empty.status).toBe(204)
    expect(empty.body).toBeNull()
    expect(await (await invoke()).arrayBuffer()).toStrictEqual(data.buffer)
    expect(run).toHaveBeenCalledTimes(3)
    expect(run).toHaveBeenCalledWith(
      'test/text',
      { prompt },
      {
        returnRawResponse: true,
        gateway: { id: 'test', skipCache: false, cacheTtl: 60 },
      },
    )
  })

  it('keeps raw log IDs and bodies paired across overlapping requests to one binding', async () => {
    const prompts = ['a', 'b', 'c', 'd', 'e', 'f']
    const allStarted = Promise.withResolvers<void>()
    let started = 0
    const ai = {
      aiGatewayLogId: 'shared',
      async run(_model: string, input: { prompt: string }) {
        if (++started === prompts.length) allStarted.resolve()
        await allStarted.promise
        return new Response(input.prompt, { headers: { 'cf-aig-log-id': 'id-' + input.prompt } })
      },
    }
    await Promise.all(
      prompts.map(async (text) => {
        const req = new Request('https://example.com/ai/raw', {
          method: 'POST',
          body: JSON.stringify({ prompt: text }),
        })
        const response = await worker.fetch(req, { TEST_AI: ai })
        expect(response.headers.get('cf-aig-log-id')).toBe('id-' + text)
        expect(await response.text()).toBe(text)
      }),
    )
  })

  it('distinguishes missing bindings, failed inference, and malformed typed output', async () => {
    const missing = await worker.fetch(request(), {})
    expect(missing.status).toBe(500)
    expect(await missing.text()).toContain('MissingBinding')
    const failed = await worker.fetch(request(), {
      TEST_AI: { run: vi.fn<() => Promise<never>>().mockRejectedValue(new Error('unavailable')) },
    })
    expect(failed.status).toBe(500)
    expect(await failed.text()).toContain('Failed')
    const invalid = await worker.fetch(request(), { TEST_AI: { run: () => ({ response: 42 }) } })
    expect(invalid.status).toBe(500)
    expect(await invalid.text()).toContain('BadWire')
  })
})
