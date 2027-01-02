import { bodyBytes, decodeWireText } from './abi.ts'
import {
  binding,
  bindingMethod,
  cancelUnused,
  decodePlainJson,
  encodePlainJson,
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
  if (typeof args.instance !== 'string') throw new TypeError('Invalid AI Search namespace')
  return bindingMethod(source, 'get')(args.instance)
}

function aiRecord(value: unknown) {
  if (!isRecord(value) || Array.isArray(value)) throw new TypeError('Invalid AI options')
  return value
}

async function runSearch(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const input = aiRecord(decodePlainJson(body))
  const index = searchInstance(ctx, args)
  if (op === 'ai.search') return encodePlainJson(await bindingMethod(index, 'search')(input))
  const stream = op === 'ai.searchStream'
  const result = await bindingMethod(index, 'chatCompletions')({ ...input, stream })
  if (isBodyStream(result)) return registerAiStream(result, stream, ctx)
  if (stream) throw new TypeError('Expected AI Search stream')
  return encodePlainJson(result)
}

function searchCollection(ctx: Invocation, args: Record<string, unknown>, key: 'items' | 'jobs') {
  const index = searchInstance(ctx, args)
  if (!isRecord(index)) throw new TypeError('Invalid AI Search instance')
  return index[key]
}

function searchById(collection: unknown, id: unknown) {
  if (typeof id !== 'string') throw new TypeError('Invalid AI Search ID')
  return bindingMethod(collection, 'get')(id)
}

async function runSearchItems(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const input = decodePlainJson(body)
  const items = searchCollection(ctx, args, 'items')
  if (op === 'ai.items') return encodePlainJson(await bindingMethod(items, 'list')(aiRecord(input)))
  if (op === 'ai.deleteItem') {
    if (typeof input !== 'string') throw new TypeError('Invalid AI Search item')
    await bindingMethod(items, 'delete')(input)
    return new Uint8Array()
  }
  if (op === 'ai.itemLogs' || op === 'ai.itemChunks') {
    const { id, limit, cursor, offset } = aiRecord(input)
    const logs = op === 'ai.itemLogs'
    if (
      typeof limit !== 'number' ||
      (cursor !== undefined && (!logs || typeof cursor !== 'string')) ||
      (offset !== undefined && (logs || typeof offset !== 'number'))
    )
      throw new TypeError('Invalid AI Search item page')
    const page = bindingMethod(searchById(items, id), logs ? 'logs' : 'chunks')
    const options = {
      limit,
      ...(cursor !== undefined && { cursor }),
      ...(offset !== undefined && { offset }),
    }
    return encodePlainJson(await page(options))
  }
  const item = searchById(items, input)
  if (op !== 'ai.download')
    return encodePlainJson(await bindingMethod(item, op === 'ai.syncItem' ? 'sync' : 'info')())
  const result = await bindingMethod(item, 'download')()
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
  const jobs = searchCollection(ctx, args, 'jobs')
  const input = decodePlainJson(body)
  if (op === 'ai.createJob') {
    const create = bindingMethod(jobs, 'create')
    if (input === null) return encodePlainJson(await create())
    if (typeof input !== 'string') throw new TypeError('Invalid AI Search job description')
    return encodePlainJson(await create({ description: input }))
  }
  if (op === 'ai.jobs' || op === 'ai.jobLogs') {
    const { id, page, per_page } = aiRecord(input)
    if (
      !Number.isSafeInteger(page) ||
      !Number.isSafeInteger(per_page) ||
      (op === 'ai.jobs' && id !== undefined)
    )
      throw new TypeError('Invalid AI Search job pagination')
    const query =
      op === 'ai.jobs' ? bindingMethod(jobs, 'list') : bindingMethod(searchById(jobs, id), 'logs')
    return encodePlainJson(await query({ page, per_page }))
  }
  const job = searchById(jobs, input)
  return encodePlainJson(await bindingMethod(job, op === 'ai.cancelJob' ? 'cancel' : 'info')())
}

async function uploadSearchItem(
  op: string,
  args: Record<string, unknown>,
  body: Uint8Array,
  ctx: Invocation,
) {
  const { name, mime_type, stream } = args
  if (
    stream !== undefined &&
    (typeof stream !== 'number' || !Number.isInteger(stream) || stream < 1 || stream > 0xffffffff)
  )
    throw new TypeError('Invalid AI Search stream')
  const source = stream === undefined ? undefined : ctx.streams.take(stream)
  try {
    if (
      typeof name !== 'string' ||
      (mime_type !== undefined && typeof mime_type !== 'string') ||
      (source && (mime_type !== undefined || body.length))
    )
      throw new TypeError('Invalid AI Search upload')
    const options = args.options === undefined ? undefined : aiRecord(args.options)
    const items = searchCollection(ctx, args, 'items')
    const upload = bindingMethod(items, op === 'ai.upload' ? 'upload' : 'uploadAndPoll')
    const content =
      source ??
      (mime_type === undefined
        ? decodeWireText(body)
        : new Blob([bodyBytes(body)], { type: mime_type }))
    return encodePlainJson(
      options ? await upload(name, content, options) : await upload(name, content),
    )
  } finally {
    void cancelUnused(source)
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
  if (typeof id !== 'string') throw new TypeError('Invalid AI gateway options')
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
  if (op === 'ai.upload' || op === 'ai.uploadAndPoll') return uploadSearchItem(op, args, body, ctx)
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
    const models = await bindingMethod(ai, 'models')(aiRecord(decodePlainJson(body)))
    if (!Array.isArray(models)) throw new TypeError('Invalid AI model list')
    return encodePlainJson(models)
  }
  if (op !== 'ai.run' && op !== 'ai.stream' && op !== 'ai.binary' && op !== 'ai.raw') {
    throw new TypeError(`Unknown AI operation: ${op}`)
  }
  const ai = binding(ctx.env, args.binding)
  if (!isAi(ai)) throw new TypeError('Invalid AI binding')
  const { model } = args
  if (typeof model !== 'string') throw new TypeError('Invalid AI model')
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
