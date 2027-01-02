import { bodyBytes, decodeWireText } from './abi.ts'
import {
  binding,
  cancelUnused,
  decodePlainJson,
  encodePlainJson,
  hasMethod,
  isBodyStream,
  isRecord,
  json,
  plainJson,
  type Invocation,
} from './invocation.ts'

interface AiBinding {
  run(model: string, input: Record<string, unknown>, options?: AiOptions): Promise<unknown>
}

function isAi(value: unknown): value is AiBinding {
  return isRecord(value) && typeof value.run === 'function'
}

function searchInstance(ctx: Invocation, args: Record<string, unknown>) {
  const source = binding(ctx.env, args.binding)
  if (args.instance === undefined) return source
  if (typeof args.instance !== 'string' || !args.instance.trim() || !hasMethod(source, 'get'))
    throw new TypeError('Invalid AI Search namespace')
  return source.get(args.instance)
}

function validMessages(messages: unknown) {
  if (!Array.isArray(messages)) return false
  let user = false
  for (const message of messages) {
    if (
      !isRecord(message) ||
      typeof message.role !== 'string' ||
      !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role) ||
      typeof message.content !== 'string'
    )
      return false
    if (message.role === 'user' && message.content.trim()) user = true
  }
  return user
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

function retrievalField([key, value]: [string, unknown]) {
  switch (key) {
    case 'retrieval_type':
      return value === 'hybrid' || value === 'vector' || value === 'keyword'
    case 'fusion_method':
      return value === 'max' || value === 'rrf'
    case 'keyword_match_mode':
      return value === 'and' || value === 'or'
    case 'max_num_results':
      return integerInRange(value, 1, 50)
    case 'context_expansion':
      return integerInRange(value, 0, 3)
    case 'match_threshold':
      return typeof value === 'number' && value >= 0 && value <= 1
    case 'metadata_only':
    case 'return_on_failure':
      return typeof value === 'boolean'
    case 'filters':
      return isRecord(value) && !Array.isArray(value)
    default:
      return false
  }
}

function searchInput(body: Uint8Array, chat: boolean, named: boolean) {
  const input = decodePlainJson(body)
  if (!isRecord(input) || Array.isArray(input)) throw new TypeError('Invalid AI Search input')
  const { query, messages, model, ai_search_options: options } = input
  const valid =
    query === undefined
      ? validMessages(messages)
      : !chat && typeof query === 'string' && query.trim() && messages === undefined
  if (!valid) throw new TypeError('Invalid AI Search query')
  if (
    input.stream !== undefined ||
    (model !== undefined && (!chat || typeof model !== 'string' || !model.trim()))
  )
    throw new TypeError('Invalid AI Search chat options')
  if (options !== undefined) {
    if (!isRecord(options) || Array.isArray(options))
      throw new TypeError('Invalid AI Search options')
    const { retrieval, instance_ids: ids } = options
    if (
      ids !== undefined &&
      (named ||
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 10 ||
        ids.some((id) => typeof id !== 'string' || !id.trim()))
    )
      throw new TypeError('Invalid AI Search instances')
    if (
      retrieval !== undefined &&
      (!isRecord(retrieval) ||
        Array.isArray(retrieval) ||
        !Object.entries(retrieval).every(retrievalField))
    )
      throw new TypeError('Invalid AI Search retrieval')
  }
  return input
}

async function runSearch(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const input = searchInput(body, op !== 'ai.search', args.instance !== undefined)
  const index = searchInstance(ctx, args)
  if (op === 'ai.search') {
    if (!hasMethod(index, 'search')) throw new TypeError('Invalid AI Search instance')
    return encodePlainJson(await index.search(input))
  }
  if (!hasMethod(index, 'chatCompletions')) throw new TypeError('Invalid AI Search chat binding')
  const stream = op === 'ai.searchStream'
  const result = await index.chatCompletions({ ...input, stream })
  if (isBodyStream(result)) return registerAiStream(result, stream, ctx)
  if (stream) throw new TypeError('Expected AI Search stream')
  return encodePlainJson(result)
}

function searchItemFilter([key, value]: [string, unknown]) {
  switch (key) {
    case 'search':
    case 'source':
    case 'key':
    case 'item_id':
      return typeof value === 'string'
    case 'page':
      return integerInRange(value, 1, 0xffffffff)
    case 'per_page':
      return integerInRange(value, 1, 50)
    case 'metadata_filter':
      return isRecord(value) && !Array.isArray(value)
    case 'sort_by':
      return value === 'modified_at' || value === 'status'
    case 'status':
      return (
        typeof value === 'string' &&
        ['queued', 'running', 'completed', 'error', 'skipped', 'outdated'].includes(value)
      )
    default:
      return false
  }
}

function searchItems(ctx: Invocation, args: Record<string, unknown>) {
  const index = searchInstance(ctx, args)
  if (!isRecord(index)) throw new TypeError('Invalid AI Search instance')
  return index.items
}

async function searchItemPage(items: unknown, input: unknown, logs: boolean) {
  if (!hasMethod(items, 'get') || !isRecord(input) || Array.isArray(input))
    throw new TypeError('Invalid AI Search item page')
  const { id, limit, cursor, offset } = input
  if (typeof id !== 'string' || !id.trim() || !integerInRange(limit, 1, 100))
    throw new TypeError('Invalid AI Search item page')
  if (logs) {
    if (offset !== undefined || (cursor !== undefined && typeof cursor !== 'string'))
      throw new TypeError('Invalid AI Search log cursor')
    const item = items.get(id)
    if (!hasMethod(item, 'logs')) throw new TypeError('Invalid AI Search log binding')
    return encodePlainJson(await item.logs(cursor === undefined ? { limit } : { limit, cursor }))
  }
  if (cursor !== undefined || !integerInRange(offset, 0, 0xffffffff))
    throw new TypeError('Invalid AI Search chunk offset')
  const item = items.get(id)
  if (!hasMethod(item, 'chunks')) throw new TypeError('Invalid AI Search chunk binding')
  return encodePlainJson(await item.chunks({ limit, offset }))
}

async function runSearchItems(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const input = decodePlainJson(body)
  const items = searchItems(ctx, args)
  if (op === 'ai.items') {
    if (
      !hasMethod(items, 'list') ||
      !isRecord(input) ||
      Array.isArray(input) ||
      !Object.entries(input).every(searchItemFilter)
    )
      throw new TypeError('Invalid AI Search item query')
    if (input.metadata_filter !== undefined)
      input.metadata_filter = JSON.stringify(input.metadata_filter)
    return encodePlainJson(await items.list(input))
  }
  if (op === 'ai.itemLogs' || op === 'ai.itemChunks')
    return searchItemPage(items, input, op === 'ai.itemLogs')
  if (typeof input !== 'string' || !input.trim()) throw new TypeError('Invalid AI Search item')
  if (op === 'ai.deleteItem') {
    if (!hasMethod(items, 'delete')) throw new TypeError('Invalid AI Search delete binding')
    await items.delete(input)
    return new Uint8Array()
  }
  if (!hasMethod(items, 'get')) throw new TypeError('Invalid AI Search item')
  const item = items.get(input)
  if (op === 'ai.itemInfo' || op === 'ai.syncItem') {
    const method = op === 'ai.syncItem' ? 'sync' : 'info'
    if (!hasMethod(item, method)) throw new TypeError('Invalid AI Search item')
    return encodePlainJson(await item[method]())
  }
  if (!hasMethod(item, 'download')) throw new TypeError('Invalid AI Search download')
  const result = await item.download()
  if (!isRecord(result)) throw new TypeError('Invalid AI Search document')
  const { body: stream, filename, contentType, size } = result
  if (!isBodyStream(stream)) throw new TypeError('Invalid AI Search document stream')
  if (
    typeof filename !== 'string' ||
    typeof contentType !== 'string' ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size < 0
  ) {
    void cancelUnused(stream)
    throw new TypeError('Invalid AI Search document metadata')
  }
  return json({ filename, mime_type: contentType, size, body: ctx.streams.add(stream) })
}

async function runSearchJobs(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const index = searchInstance(ctx, args)
  if (!isRecord(index)) throw new TypeError('Invalid AI Search instance')
  const jobs = index.jobs
  const input = decodePlainJson(body)
  if (op === 'ai.createJob') {
    if (!hasMethod(jobs, 'create')) throw new TypeError('Invalid AI Search jobs binding')
    if (input === null) return encodePlainJson(await jobs.create())
    if (typeof input !== 'string') throw new TypeError('Invalid AI Search job description')
    return encodePlainJson(await jobs.create({ description: input }))
  }
  if (op === 'ai.jobs' || op === 'ai.jobLogs') {
    if (!isRecord(input) || Array.isArray(input)) throw new TypeError('Invalid AI Search job query')
    const { id, page, per_page } = input
    if (!Number.isSafeInteger(page) || !Number.isSafeInteger(per_page))
      throw new TypeError('Invalid AI Search job pagination')
    if (op === 'ai.jobs') {
      if (id !== undefined || !hasMethod(jobs, 'list'))
        throw new TypeError('Invalid AI Search job list')
      return encodePlainJson(await jobs.list({ page, per_page }))
    }
    if (!hasMethod(jobs, 'get') || typeof id !== 'string')
      throw new TypeError('Invalid AI Search job ID')
    const job = jobs.get(id)
    if (!hasMethod(job, 'logs')) throw new TypeError('Invalid AI Search job logs')
    return encodePlainJson(await job.logs({ page, per_page }))
  }
  if (!hasMethod(jobs, 'get') || typeof input !== 'string')
    throw new TypeError('Invalid AI Search job ID')
  const job = jobs.get(input)
  const method = op === 'ai.cancelJob' ? 'cancel' : 'info'
  if (!hasMethod(job, method)) throw new TypeError('Invalid AI Search job binding')
  return encodePlainJson(await job[method]())
}

function uploadOptions(metadata: unknown, poll: unknown) {
  if (
    metadata !== undefined &&
    (!isRecord(metadata) ||
      Array.isArray(metadata) ||
      Object.keys(metadata).length > 5 ||
      Object.values(metadata).some((value) => typeof value !== 'string'))
  )
    throw new TypeError('Invalid AI Search metadata')
  const options = metadata === undefined ? {} : { metadata }
  if (poll === undefined) return options
  if (!isRecord(poll) || Array.isArray(poll))
    throw new TypeError('Invalid AI Search polling options')
  const { interval_ms, timeout_ms } = poll
  if (
    (interval_ms !== undefined && !integerInRange(interval_ms, 1, 0xffffffff)) ||
    (timeout_ms !== undefined && !integerInRange(timeout_ms, 1, 300000))
  )
    throw new TypeError('Invalid AI Search polling time')
  return {
    ...options,
    ...(interval_ms !== undefined && { pollIntervalMs: interval_ms }),
    ...(timeout_ms !== undefined && { timeoutMs: timeout_ms }),
  }
}

async function uploadSearchItem(args: Record<string, unknown>, body: Uint8Array, ctx: Invocation) {
  const { name, mime_type, metadata, poll, stream } = args
  if (stream !== undefined && !integerInRange(stream, 1, 0xffffffff))
    throw new TypeError('Invalid AI Search stream')
  const source = stream === undefined ? undefined : ctx.streams.take(stream)
  try {
    if (
      typeof name !== 'string' ||
      !name.trim() ||
      Array.from(name).length > 128 ||
      body.byteLength > 10 * 1024 * 1024 ||
      (mime_type !== undefined && typeof mime_type !== 'string') ||
      (source && (mime_type !== undefined || body.length))
    )
      throw new TypeError('Invalid AI Search upload')
    const options = uploadOptions(metadata, poll)
    const items = searchItems(ctx, args)
    const method = poll === undefined ? 'upload' : 'uploadAndPoll'
    if (!hasMethod(items, method)) throw new TypeError('Invalid AI Search upload binding')
    const content =
      source ??
      (mime_type === undefined
        ? decodeWireText(body)
        : new Blob([bodyBytes(body)], { type: mime_type }))
    const result = Object.keys(options).length
      ? await items[method](name, content, options)
      : await items[method](name, content)
    return encodePlainJson(result)
  } finally {
    void cancelUnused(source)
  }
}

function modelFilter([key, value]: [string, unknown]) {
  switch (key) {
    case 'author':
    case 'search':
    case 'task':
      return typeof value === 'string'
    case 'hide_experimental':
      return typeof value === 'boolean'
    case 'source':
    case 'page':
    case 'per_page':
      return integerInRange(value, key === 'source' ? 0 : 1, 0xffffffff)
    default:
      return false
  }
}

function registerAiStream(stream: ReadableStream<Uint8Array>, expected: boolean, ctx: Invocation) {
  if (expected && !stream.locked) return json(ctx.streams.add(stream))
  void cancelUnused(stream)
  throw new TypeError('Unexpected AI stream')
}

function aiOptions(options: unknown, raw: boolean) {
  const base = raw ? { returnRawResponse: true } : undefined
  if (options === undefined) return base
  if (!isRecord(options) || Array.isArray(options)) throw new TypeError('Invalid AI options')
  const { gateway } = options
  if (gateway === undefined) return base
  if (!isRecord(gateway)) throw new TypeError('Invalid AI gateway')
  const { id, skip_cache, cache_ttl, cache_key, collect_log, metadata } = gateway
  if (
    typeof id !== 'string' ||
    !id.trim() ||
    (skip_cache !== undefined && typeof skip_cache !== 'boolean') ||
    (cache_ttl !== undefined &&
      (typeof cache_ttl !== 'number' || !Number.isSafeInteger(cache_ttl) || cache_ttl < 0)) ||
    (cache_key !== undefined && typeof cache_key !== 'string') ||
    (collect_log !== undefined && typeof collect_log !== 'boolean') ||
    (metadata !== undefined &&
      (!isRecord(metadata) ||
        Array.isArray(metadata) ||
        Object.values(metadata).some((v) => typeof v !== 'string')))
  )
    throw new TypeError('Invalid AI gateway options')
  return {
    ...base,
    gateway: {
      id,
      ...(skip_cache !== undefined && { skipCache: skip_cache }),
      ...(cache_ttl !== undefined && { cacheTtl: cache_ttl }),
      ...(cache_key !== undefined && { cacheKey: cache_key }),
      ...(collect_log !== undefined && { collectLog: collect_log }),
      ...(metadata !== undefined && { metadata }),
    },
  }
}

type AiOptions = ReturnType<typeof aiOptions>

function markdownOptions(value: unknown = {}) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid conversion options')
  const { format, pdf_metadata, html_base_url, html_css_selector, image_language } = value
  if (
    (format !== undefined && format !== 'markdown' && format !== 'text') ||
    (pdf_metadata !== undefined && typeof pdf_metadata !== 'boolean') ||
    (html_base_url !== undefined &&
      (typeof html_base_url !== 'string' || !URL.canParse(html_base_url))) ||
    (html_css_selector !== undefined && typeof html_css_selector !== 'string') ||
    (image_language !== undefined &&
      (typeof image_language !== 'string' ||
        !['en', 'es', 'fr', 'it', 'pt', 'de'].includes(image_language)))
  )
    throw new TypeError('Invalid conversion options')
  const gateway = aiOptions(value, false)
  const html = {
    ...(html_base_url !== undefined && { hostname: html_base_url }),
    ...(html_css_selector !== undefined && { cssSelector: html_css_selector }),
  }
  const conversionOptions = {
    ...(format !== undefined && { output: { format } }),
    ...(pdf_metadata !== undefined && { pdf: { metadata: pdf_metadata } }),
    ...(Object.keys(html).length && { html }),
    ...(image_language !== undefined && { image: { descriptionLanguage: image_language } }),
  }
  return Object.keys(conversionOptions).length ? { ...gateway, conversionOptions } : gateway
}

interface MarkdownBinding {
  toMarkdown(): { supported(): Promise<unknown> }
  toMarkdown(
    file: ReturnType<typeof markdownFile> | ReturnType<typeof markdownFile>[],
    options?: ReturnType<typeof markdownOptions>,
  ): Promise<unknown>
}

function isMarkdownBinding(value: unknown): value is MarkdownBinding {
  return isRecord(value) && typeof value.toMarkdown === 'function'
}

function conversionResult(value: unknown, name: string) {
  if (!isRecord(value) || value.name !== name || typeof value.id !== 'string')
    throw new TypeError('Invalid conversion result')
  const { id, format, tokens, data, error } = value
  const mime_type = value.mimeType ?? value.mimetype
  if (typeof mime_type !== 'string') throw new TypeError('Invalid conversion media type')
  if (format === 'error' && typeof error === 'string' && tokens === undefined && data === undefined)
    return { id, name, mime_type, format, error }
  if (
    (format === 'markdown' || format === 'text') &&
    typeof data === 'string' &&
    typeof tokens === 'number' &&
    Number.isSafeInteger(tokens) &&
    tokens >= 0 &&
    error === undefined
  )
    return { id, name, mime_type, format, tokens, data }
  throw new TypeError('Invalid conversion result')
}

function markdownFile(name: unknown, mimeType: unknown, data: Uint8Array) {
  if (typeof name !== 'string' || typeof mimeType !== 'string')
    throw new TypeError('Invalid conversion document')
  return { name, blob: new Blob([bodyBytes(data)], { type: mimeType }) }
}

function markdownBatch(documents: unknown, body: Uint8Array) {
  if (!Array.isArray(documents) || !documents.length)
    throw new TypeError('Invalid conversion batch')
  let offset = 0
  const files = Array.from(documents, (doc: unknown) => {
    if (!isRecord(doc)) throw new TypeError('Invalid conversion document')
    const { size } = doc
    if (
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > body.length - offset
    )
      throw new TypeError('Invalid document size')
    const data = body.subarray(offset, offset + size)
    offset += size
    return markdownFile(doc.name, doc.mime_type, data)
  })
  if (offset !== body.length) throw new TypeError('Trailing document bytes')
  return files
}

async function convertDocument(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const ai = binding(ctx.env, args.binding)
  if (!isMarkdownBinding(ai)) throw new TypeError('Invalid Markdown binding')
  if (op === 'ai.markdownFormats') return encodePlainJson(await ai.toMarkdown().supported())
  const options = markdownOptions(args.options)
  const input =
    op === 'ai.toMarkdownBatch'
      ? markdownBatch(args.documents, body)
      : markdownFile(args.name, args.mime_type, body)
  const result = plainJson(
    options ? await ai.toMarkdown(input, options) : await ai.toMarkdown(input),
  )
  if (!Array.isArray(input)) return json(conversionResult(result, input.name))
  if (!Array.isArray(result) || input.length !== result.length)
    throw new TypeError('Invalid conversion result count')
  return json(result.map((value, index) => conversionResult(value, input[index].name)))
}

export async function runAiCall(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
): Promise<Uint8Array> {
  if (op === 'ai.upload') return uploadSearchItem(args, body, ctx)
  if (
    op === 'ai.jobs' ||
    op === 'ai.createJob' ||
    op === 'ai.jobInfo' ||
    op === 'ai.cancelJob' ||
    op === 'ai.jobLogs'
  )
    return runSearchJobs(op, args, body, ctx)
  if (
    op === 'ai.items' ||
    op === 'ai.itemInfo' ||
    op === 'ai.syncItem' ||
    op === 'ai.download' ||
    op === 'ai.itemLogs' ||
    op === 'ai.itemChunks' ||
    op === 'ai.deleteItem'
  )
    return runSearchItems(op, args, body, ctx)
  if (op === 'ai.search' || op === 'ai.searchChat' || op === 'ai.searchStream')
    return runSearch(op, args, body, ctx)
  if (op === 'ai.toMarkdown' || op === 'ai.toMarkdownBatch' || op === 'ai.markdownFormats')
    return convertDocument(op, args, body, ctx)
  if (op === 'ai.models') {
    const ai = binding(ctx.env, args.binding)
    if (!hasMethod(ai, 'models')) throw new TypeError('Invalid AI models binding')
    const query = decodePlainJson(body)
    if (!isRecord(query) || Array.isArray(query) || !Object.entries(query).every(modelFilter))
      throw new TypeError('Invalid AI model query')
    const models = await ai.models(query)
    if (!Array.isArray(models)) throw new TypeError('Invalid AI model list')
    return encodePlainJson(models)
  }
  if (op !== 'ai.run' && op !== 'ai.stream' && op !== 'ai.binary' && op !== 'ai.raw') {
    throw new TypeError(`Unknown AI operation: ${op}`)
  }
  const ai = binding(ctx.env, args.binding)
  if (!isAi(ai)) throw new TypeError('Invalid AI binding')
  const { model } = args
  if (typeof model !== 'string' || !model.trim()) throw new TypeError('Invalid AI model')
  const input = decodePlainJson(body)
  if (!isRecord(input) || Array.isArray(input)) throw new TypeError('Invalid AI input')
  if (
    input.stream !== undefined &&
    (typeof input.stream !== 'boolean' ||
      (op !== 'ai.raw' && input.stream !== (op === 'ai.stream')))
  ) {
    throw new TypeError('Invalid AI stream flag')
  }
  if (op === 'ai.stream') input.stream = true
  const options = aiOptions(args.options, op === 'ai.raw')
  const result = options ? await ai.run(model, input, options) : await ai.run(model, input)
  if (isBodyStream(result))
    return registerAiStream(result, op === 'ai.stream' || op === 'ai.binary', ctx)
  if (result instanceof ArrayBuffer || ArrayBuffer.isView(result)) {
    if (op !== 'ai.binary') throw new TypeError('Unexpected AI bytes')
    const bytes =
      result instanceof ArrayBuffer
        ? new Uint8Array(result)
        : new Uint8Array(result.buffer, result.byteOffset, result.byteLength)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    })
    return json(ctx.streams.add(stream))
  }
  if (result instanceof Response) {
    if (op === 'ai.raw') return ctx.streams.encodeResponse(result)
    void cancelUnused(result.body)
    throw new TypeError('Invalid AI result')
  }
  if (op !== 'ai.run') throw new TypeError('Invalid AI result')
  return encodePlainJson(result)
}
