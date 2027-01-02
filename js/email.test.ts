import { describe, expect, it, vi } from 'vitest'
import { EmailDelivery, sendEmail, type EmailMessageLike } from './email.ts'
import { Invocation, json, MissingBinding } from './invocation.ts'

function fixture(overrides: Partial<EmailMessageLike> = {}) {
  const ctx = new Invocation({})
  const forward = vi.fn<EmailMessageLike['forward']>().mockResolvedValue(undefined)
  const reply = vi.fn<NonNullable<EmailMessageLike['reply']>>().mockResolvedValue(undefined)
  const setReject = vi.fn<EmailMessageLike['setReject']>()
  const read = vi.fn<() => ReadableStream<Uint8Array>>(
    () =>
      new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(0, 255))
          c.close()
        },
      }),
  )
  const delivery = new EmailDelivery({
    from: '',
    to: 'inbox@example.com',
    headers: new Headers({ Subject: 'test' }),
    rawSize: 2,
    get raw() {
      return read()
    },
    forward,
    reply,
    setReject,
    ...overrides,
  })
  const call = (op: string, args: Record<string, unknown> = {}) => delivery.run(op, args, ctx)
  return { ctx, delivery, read, setReject, forward, reply, call }
}

function outbox() {
  const send = vi.fn<(value: unknown) => Promise<unknown>>().mockResolvedValue({ messageId: 'm-1' })
  const ctx = new Invocation({ EMAIL: { send } })
  return { send, submit: (value: unknown) => sendEmail(ctx, 'EMAIL', json(value)) }
}

describe('Email Sending binding', () => {
  const alice = { email: 'alice+orders@example.net', name: 'Alice' }
  const owner = { email: 'owner@example.org' }
  const content = {
    sender: { email: 'reports@example.org', name: 'レポート' },
    subject: 'Summary 🍵',
    reply_to: owner,
    body: { format: 'alternative', text: 'one\ntwo', html: '<p>one</p><p>two</p>' },
  }
  const message = { content, to: [alice, owner], cc: [alice], bcc: [owner] }

  const report = { filename: '報告.pdf', mime_type: 'application/pdf', base64: 'AAH/' }
  const logo = { filename: 'logo.png', mime_type: 'image/png', base64: 'AQI=', content_id: 'icon' }

  it('passes standard and custom header names and UTF-8 values through unchanged', async () => {
    const { send, submit } = outbox()
    const headers = { 'X-Case_ID': '案件 42', 'Auto-Submitted': 'auto-generated' }
    await submit({ ...message, content: { ...content, headers } })
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ headers }))
  })

  it.each(
    [
      [],
      null,
      { 'X-雪': 'x' },
      { 'X-A': 'a', 'x-a': 'b' },
      { 'X-tag': 1 },
      { 'X-tag': ' ' },
      { 'X-tag': 'a\nb' },
    ].map((headers) => ({ headers })),
  )('rejects invalid or duplicate headers before sending %#', async ({ headers }) => {
    const { send, submit } = outbox()
    await expect(submit({ ...message, content: { ...content, headers } })).rejects.toThrow('header')
    expect(send).not.toHaveBeenCalled()
  })

  it('sends regular and inline attachments in order with their exact Base64 bytes', async () => {
    const { send, submit } = outbox()
    await submit({ ...message, content: { ...content, attachments: [report, logo] } })
    expect(send.mock.calls[0][0]).toMatchObject({
      attachments: [
        {
          filename: '報告.pdf',
          type: 'application/pdf',
          content: Uint8Array.of(0, 1, 255),
          disposition: 'attachment',
        },
        {
          filename: 'logo.png',
          type: 'image/png',
          content: Uint8Array.of(1, 2),
          disposition: 'inline',
          contentId: 'icon',
        },
      ],
    })
  })

  it('decodes the entire attachment list before handing the message to the binding', async () => {
    const { send, submit } = outbox()
    const sendFiles = (attachments: unknown) =>
      submit({ ...message, content: { ...content, attachments } })
    const invalid = [
      null,
      {},
      [null],
      [report, { ...logo, content_id: ' ' }],
      [{ ...report, filename: 'x\n' }],
      [{ ...report, mime_type: '' }],
      ...['a', 'AAA', 'AAA ', 'AA==AA==', 'AB==', 'AAJ=', '👋👋'].map((base64) => [
        { ...report, base64 },
      ]),
    ]
    await Promise.all(
      invalid.map((files) => expect(sendFiles(files)).rejects.toThrow(/attachment/iu)),
    )
    expect(send).not.toHaveBeenCalled()
    await sendFiles([report, logo])
    expect(send).toHaveBeenCalledOnce()
  })

  it('preserves mixed address forms and content without opening an inbound delivery', async () => {
    const { send, submit } = outbox()
    expect(await submit(message)).toEqual(json({ message_id: 'm-1' }))
    expect(send).toHaveBeenCalledExactlyOnceWith({
      from: content.sender,
      subject: content.subject,
      replyTo: owner.email,
      text: content.body.text,
      html: content.body.html,
      to: [alice, owner.email],
      cc: [alice],
      bcc: [owner.email],
    })
  })

  it.each(['text', 'html'])('omits unused destinations and sends only %s', async (format) => {
    const { send, submit } = outbox()
    const subject = '🍵'.repeat(998)
    const bcc = Array.from({ length: 50 }, (_, i) => ({ email: 'box+' + i + '@example.net' }))
    const body = { format, [format]: '☕' }
    await submit({ content: { sender: owner, subject, body }, to: [], cc: [], bcc })
    expect(send).toHaveBeenCalledExactlyOnceWith({
      from: owner.email,
      subject,
      [format]: '☕',
      bcc: bcc.map((a) => a.email),
    })
  })

  it.each([
    { to: [], cc: [], bcc: [] },
    { bcc: [{ email: 'alice@example.net,other@example.net' }] },
    { cc: [{ ...owner, name: '' }] },
    { to: [{ ...owner, name: 'A\nBcc: injected' }] },
    { to: [{ email: 'a@b@c' }] },
    { cc: 'user@example.net' },
    { bcc: [null] },
    { content: { ...content, sender: { email: 'a@\0b' } } },
    { content: { ...content, reply_to: { email: 'a@b\r' } } },
    { content: { ...content, subject: 'a\r\nx: y' } },
    { content: { ...content, body: { format: 'text', text: '' } } },
    { content: { ...content, body: { format: 'html', html: 'a', text: 'b' } } },
    { content: { ...content, body: { format: 'alternative', text: 'a' } } },
    { content: { ...content, body: { format: 'raw' } } },
  ])('rejects malformed structured mail before dispatch %#', async (override) => {
    const { send, submit } = outbox()
    await expect(submit({ ...message, ...override })).rejects.toThrow(TypeError)
    expect(send).not.toHaveBeenCalled()
  })

  it('returns only the service code, never retries and propagates transport failures', async () => {
    const { send, submit } = outbox()
    const limited = Object.assign(new Error(owner.email), { code: 'E_RATE_LIMIT_EXCEEDED' })
    const failed = new Error('unavailable')
    send.mockRejectedValueOnce(limited).mockRejectedValueOnce(failed)
    expect(await submit(message)).toEqual(json({ code: limited.code }))
    await expect(submit(message)).rejects.toBe(failed)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each([null, {}, { messageId: 0 }, { messageId: ' ' }, { messageId: 'id\n' }])(
    'does not retry a submission with a malformed receipt %#',
    async (receipt) => {
      const { send, submit } = outbox()
      send.mockResolvedValueOnce(receipt)
      await expect(submit(message)).rejects.toThrow('receipt')
      expect(send).toHaveBeenCalledOnce()
    },
  )

  it('separates absent and malformed bindings from invalid JSON', async () => {
    const ctx = new Invocation({ EMPTY: {} })
    await expect(sendEmail(ctx, 'EMAIL', json(message))).rejects.toBeInstanceOf(MissingBinding)
    await expect(sendEmail(ctx, 'EMPTY', json(message))).rejects.toThrow('binding')
    await expect(sendEmail(ctx, 'EMAIL', Uint8Array.of(255))).rejects.toThrow(TypeError)
  })
})

describe('Email Worker deliveries', () => {
  it('allows a null reverse path and opens raw MIME bytes at most once', async () => {
    const { delivery, read, ctx, call } = fixture()
    expect(delivery.envelope).toEqual(
      json({ sender: '', recipient: 'inbox@example.com', raw_size: 2, can_be_forwarded: null }),
    )
    expect(call('email.header', { name: 'SUBJECT' })).toEqual(json('test'))
    expect(call('email.header', { name: 'Missing' })).toEqual(json(null))
    expect(read).not.toHaveBeenCalled()
    expect(call('email.raw')).toEqual(json({ id: 1 }))
    expect(() => call('email.raw')).toThrow('already taken')
    expect(read).toHaveBeenCalledOnce()
    expect(await ctx.streams.run('stream.read', 1)).toEqual(Uint8Array.of(0, 255))
    expect(await ctx.streams.run('stream.read', 1)).toHaveLength(0)
    await expect(delivery.finish()).rejects.toThrow('Missing email disposition')
  })

  const content = {
    sender: { email: 'inbox@example.com', name: 'Support' },
    subject: 'Re: 🍵',
    reply_to: { email: 'support@example.com' },
    body: { format: 'alternative', text: 'Hello', html: '<p>Hello</p>' },
  }
  const decisions = ['email.accept', 'email.reject', 'email.forward', 'email.reply']
  it('keeps a reply available after rejecting malformed attachments', async () => {
    const { delivery, reply, call } = fixture()
    const file = { filename: 'note.txt', mime_type: 'text/plain', base64: 'dGVh' }
    expect(() => call('email.reply', { ...content, attachments: [null] })).toThrow('attachment')
    expect(() => call('email.reply', { ...content, headers: { 'X-Test': null } })).toThrow('header')
    call('email.reply', { ...content, attachments: [file] })
    expect(reply).not.toHaveBeenCalled()
    await delivery.finish()
    expect(reply.mock.calls[0][0]).toMatchObject({
      attachments: [
        {
          filename: 'note.txt',
          type: 'text/plain',
          content: Uint8Array.of(116, 101, 97),
          disposition: 'attachment',
        },
      ],
    })
  })

  it.each(decisions)('defers %s and excludes competing decisions', async (op) => {
    const { delivery, read, setReject, forward, reply, call } = fixture({ canBeForwarded: true })
    const args = { ...content, reason: 'unknown recipient', destination: 'team@example.com' }
    expect(call(op, args)).toEqual(json(true))
    for (const next of [...decisions, 'email.raw']) {
      expect(() => call(next, args)).toThrow('already handled')
    }
    expect(read).not.toHaveBeenCalled()
    expect(forward).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
    await delivery.finish()
    await expect(delivery.finish()).rejects.toThrow('Email already handled')
    expect(forward.mock.calls).toEqual(op === 'email.forward' ? [[args.destination]] : [])
    expect(setReject.mock.calls).toEqual(op === 'email.reject' ? [[args.reason]] : [])
    expect(reply.mock.calls).toEqual(
      op === 'email.reply'
        ? [
            [
              {
                from: content.sender,
                subject: content.subject,
                replyTo: content.reply_to.email,
                text: content.body.text,
                html: content.body.html,
              },
            ],
          ]
        : [],
    )
  })

  it('commits to one reply even if the first attempt is pending or rejected', async () => {
    const { delivery, reply, setReject, forward, call } = fixture({ canBeForwarded: false })
    const pending = Promise.withResolvers<never>()
    reply.mockReturnValueOnce(pending.promise)
    call('email.reply', content)
    const first = delivery.finish()
    await expect(delivery.finish()).rejects.toThrow('already handled')
    expect(() => call('email.reply', content)).toThrow('already handled')
    pending.reject(new Error('DMARC failed'))
    await expect(first).rejects.toThrow('DMARC failed')
    await expect(delivery.finish()).rejects.toThrow('already handled')
    expect(reply).toHaveBeenCalledOnce()
    expect(setReject).not.toHaveBeenCalled()
    expect(forward).not.toHaveBeenCalled()
  })

  it('keeps invalid replies out of the delivery and rejects recipient overrides', async () => {
    const { delivery, call, reply } = fixture()
    for (const field of ['to', 'cc', 'bcc']) {
      expect(() => call('email.reply', { ...content, [field]: ['other@example.org'] })).toThrow(
        'recipients',
      )
    }
    expect(() => call('email.reply', { ...content, subject: 'x\r\ny' })).toThrow('subject')
    expect(() => call('email.reply', { ...content, sender: { email: 'wrong' } })).toThrow('address')
    expect(() => call('email.reply', { ...content, body: { format: 'html', html: '' } })).toThrow(
      'body',
    )
    call('email.accept')
    await delivery.finish()
    expect(reply).not.toHaveBeenCalled()
  })

  it('fails before staging if the runtime does not implement reply', () => {
    const { call } = fixture({ reply: undefined })
    expect(() => call('email.reply', content)).toThrow('reply unavailable')
  })

  it('checks every destination and forwarding header before committing to a batch', async () => {
    const { delivery, forward, call, setReject } = fixture()
    const destinations = ['first@example.org', 'second@example.org']
    for (const args of [
      { destinations: [] },
      { destinations: 'first@example.org' },
      { destinations, destination: 'third@example.org' },
      { destinations: [...destinations, 'broken'] },
      { destinations: [...destinations, destinations[0]] },
      { destinations, headers: { 'X-Route': 'case', Subject: 'ignored' } },
      { destinations, headers: { 'X-Route': 'case', 'x-route': 'copy' } },
      { destinations, headers: { 'X-Route': 'first\nsecond' } },
      { destinations, headers: { 'X-': 'case' } },
    ])
      expect(() => call('email.forward', args)).toThrow(/destination|forwarding header/u)
    const headers = { 'X-Route': 'case' }
    call('email.forward', { destinations, headers })
    expect(forward).not.toHaveBeenCalled()
    headers['X-Route'] = 'changed'
    destinations.length = 0
    await delivery.finish()
    const [[first, a], [second, b]] = forward.mock.calls
    expect([first, second]).toEqual(['first@example.org', 'second@example.org'])
    expect(a?.get('X-Route')).toBe('case')
    expect(b?.get('X-Route')).toBe('case')
    expect(a).not.toBe(b)
    expect(setReject).not.toHaveBeenCalled()
  })

  it('waits for every forward even if one throws immediately and never retries a partial delivery', async () => {
    const { delivery, forward, call, setReject } = fixture()
    const pending = Promise.withResolvers<void>()
    const error = new Error('failed first')
    forward
      .mockImplementationOnce(() => {
        throw error
      })
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValueOnce(new Error('failed last'))
    const destinations = ['first@example.org', 'pending@example.org', 'last@example.org']
    call('email.forward', { destinations })
    const finished = vi.fn<(value: unknown) => void>()
    const result = delivery.finish().then(finished, finished)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(finished).not.toHaveBeenCalled()
    expect(forward.mock.calls).toEqual(destinations.map((to) => [to]))
    expect(() => call('email.accept')).toThrow('already handled')
    pending.resolve()
    await result
    expect(finished).toHaveBeenCalledExactlyOnceWith(error)
    await expect(delivery.finish()).rejects.toThrow('already handled')
    expect(forward).toHaveBeenCalledTimes(3)
    expect(setReject).not.toHaveBeenCalled()
  })

  it('propagates a failed forward without issuing a permanent rejection or retrying locally', async () => {
    const { delivery, forward, setReject, call } = fixture()
    forward.mockRejectedValueOnce(new Error('temporary failure'))
    call('email.forward', { destination: 'team@example.com' })
    await expect(delivery.finish()).rejects.toThrow('temporary failure')
    await expect(delivery.finish()).rejects.toThrow('Email already handled')
    expect(forward).toHaveBeenCalledOnce()
    expect(setReject).not.toHaveBeenCalled()
  })

  it('rejects unavailable forwarding and invalid decisions without changing state', async () => {
    const { delivery, forward, setReject, call } = fixture({ canBeForwarded: false })
    expect(() => call('email.forward', { destination: 'a@example.com' })).toThrow(
      'cannot be forwarded',
    )
    const other = fixture()
    for (const input of ['', '  ', 'a\rb', 'a\nb', 'a\0b']) {
      expect(() => call('email.reject', { reason: input })).toThrow('rejection reason')
      expect(() => other.call('email.forward', { destination: input })).toThrow('destination')
    }
    call('email.accept')
    await delivery.finish()
    expect(forward).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
  })

  it.each([
    { to: '' },
    { to: 'a\nb' },
    { from: 'a\rb' },
    { rawSize: 0.5 },
    { rawSize: -1 },
    { rawSize: Number.MAX_SAFE_INTEGER + 1 },
  ])('rejects malformed envelopes before running Wasm %#', (overrides) => {
    expect(() => fixture(overrides)).toThrow('Invalid email envelope')
  })
})
