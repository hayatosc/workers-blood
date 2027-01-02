import { createScheduledController, reset } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, describe, expect, it, vi } from 'vitest'
import worker from './worker.ts'

afterEach(reset)

describe('Scheduled heartbeat through Blood on workerd', () => {
  const event = { cron: '0 0 * * *', scheduledTime: 1740000000123 }
  const addresses = { REPORT_FROM: 'worker@example.org', REPORT_TO: 'alerts@example.org' }

  it('disables automatic retries before submitting a single UTF-8 message', async () => {
    const controller = createScheduledController(event)
    const noRetry = vi.spyOn(controller, 'noRetry')
    const send = vi
      .fn<(message: unknown) => Promise<unknown>>()
      .mockResolvedValue({ messageId: 'm-123' })
    const greeting = '☕'.repeat(3000)
    await worker.scheduled(controller, { ...addresses, GREETING: greeting, REPORT_EMAIL: { send } })
    expect(noRetry).toHaveBeenCalledOnce()
    expect(noRetry).toHaveBeenCalledBefore(send)
    expect(send).toHaveBeenCalledExactlyOnceWith({
      from: { email: addresses.REPORT_FROM, name: 'Worker heartbeat' },
      to: [addresses.REPORT_TO],
      subject: 'Scheduled heartbeat',
      text: greeting + '\nScheduled time (Unix ms): ' + event.scheduledTime,
    })
  })

  it('requires both addresses and a retry controller before sending', async () => {
    const send = vi.fn<(message: unknown) => Promise<unknown>>()
    const controller = createScheduledController(event)
    const bindings = { REPORT_EMAIL: { send } }
    await expect(worker.scheduled(controller, bindings)).rejects.toThrow('Missing REPORT_FROM')
    await expect(
      worker.scheduled(controller, { ...bindings, REPORT_FROM: addresses.REPORT_FROM }),
    ).rejects.toThrow('Missing REPORT_TO')
    await expect(worker.scheduled(event, { ...addresses, ...bindings })).rejects.toThrow(
      'noRetry failed',
    )
    await expect(
      worker.scheduled(controller, { ...addresses, ...bindings, REPORT_TO: 'broken' }),
    ).rejects.toThrow('InvalidAddress')
    await expect(worker.scheduled(controller, addresses)).rejects.toThrow('MissingBinding')
    expect(send).not.toHaveBeenCalled()
  })

  it('reports provider codes without disclosing the address or retrying an uncertain send', async () => {
    const send = vi
      .fn<(message: unknown) => Promise<unknown>>()
      .mockRejectedValueOnce(
        Object.assign(new Error(addresses.REPORT_TO), { code: 'E_SENDER_NOT_VERIFIED' }),
      )
      .mockResolvedValueOnce({})
    const deliver = () =>
      worker.scheduled(createScheduledController(event), { ...addresses, REPORT_EMAIL: { send } })
    const error: unknown = await deliver().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('E_SENDER_NOT_VERIFIED')
    expect(String(error)).not.toContain(addresses.REPORT_TO)
    expect(send).toHaveBeenCalledOnce()
    await expect(deliver()).rejects.toThrow('Heartbeat failed')
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('Email Worker through Blood on workerd', () => {
  const address = 'inbox@example.com'
  const content = Uint8Array.of(0, 255, 99, 13, 10, 128)

  function delivery() {
    const forward = vi
      .fn<(to: string, headers?: Headers) => Promise<void>>()
      .mockResolvedValue(undefined)
    const setReject = vi.fn<(reason: string) => void>()
    const open = vi.fn<() => ReadableStream<Uint8Array>>(
      () =>
        new ReadableStream({
          start(controller) {
            controller.enqueue(content.slice(0, 2))
            controller.enqueue(content.slice(2))
            controller.close()
          },
        }),
    )
    const message = {
      from: 'sender@example.org',
      to: address,
      canBeForwarded: true,
      rawSize: content.length,
      headers: new Headers({ subject: 'test' }),
      get raw() {
        return open()
      },
      forward,
      setReject,
    }
    return { message, open, forward, setReject }
  }

  it.each(['send', 'reply'])(
    'passes original bytes, inline content and custom headers through %s',
    async (action) => {
      const { message, open, forward, setReject } = delivery()
      const bytes = Uint8Array.from({ length: 65_537 }, (_, i) => i)
      const send = vi
        .fn<(message: unknown) => Promise<unknown>>()
        .mockResolvedValue({ messageId: 'sent' })
      const reply = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
      open.mockReturnValue(new Blob([bytes]).stream())
      const subject = 'a'.repeat(998)
      message.headers.set('subject', subject)
      await worker.email(
        { ...message, rawSize: bytes.length, reply },
        {
          EMAIL_ACTION: action,
          REPORT_EMAIL: { send },
        },
      )
      expect(open).toHaveBeenCalledOnce()
      const outgoing = {
        from: message.to,
        subject,
        headers: {
          'X-Case_ID': '案件 42',
          'Auto-Submitted': action === 'reply' ? 'auto-replied' : 'auto-generated',
        },
        html: '<img src="cid:tea">',
        attachments: [
          {
            filename: '原文.eml',
            type: 'message/rfc822',
            content: bytes,
            disposition: 'attachment',
          },
          {
            filename: 'tea.png',
            type: 'image/png',
            content: Uint8Array.of(0, 255),
            disposition: 'inline',
            contentId: 'tea',
          },
        ],
      }
      expect(send.mock.calls).toEqual(
        action === 'send' ? [[{ ...outgoing, to: [message.from] }]] : [],
      )
      expect(reply.mock.calls).toEqual(action === 'reply' ? [[outgoing]] : [])
      expect(forward).not.toHaveBeenCalled()
      expect(setReject).not.toHaveBeenCalled()
    },
  )

  it.each(['send', 'reply'])('rejects an oversized subject in Blood before %s', async (action) => {
    const { message } = delivery()
    message.headers.set('subject', 'a'.repeat(999))
    const send = vi.fn<() => Promise<unknown>>()
    const reply = vi.fn<() => Promise<void>>()
    await expect(
      worker.email({ ...message, reply }, { EMAIL_ACTION: action, REPORT_EMAIL: { send } }),
    ).rejects.toThrow(action === 'reply' ? 'InvalidSubject' : 'email handler requested retry')
    expect(send).not.toHaveBeenCalled()
    expect(reply).not.toHaveBeenCalled()
  })

  it('stores the exact MIME bytes only in the inbox namespace', async () => {
    const { message, open, forward, setReject } = delivery()
    const put = vi.spyOn(env.INBOX, 'put')
    try {
      await worker.email(message, env)
      expect(put).toHaveBeenCalledExactlyOnceWith('latest.eml', content, {
        expirationTtl: 3600,
        metadata: { raw_size: content.length, has_subject: true },
      })
    } finally {
      put.mockRestore()
    }
    const stored = await env.INBOX.getWithMetadata('latest.eml', 'arrayBuffer')
    expect(stored.value).toStrictEqual(content.buffer)
    expect(stored.metadata).toEqual({ raw_size: content.length, has_subject: true })
    expect(await env.KV.get('latest.eml')).toBeNull()
    expect(open).toHaveBeenCalledOnce()
    expect(forward).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
  })

  it.each([
    { to: 'other@example.org', rawSize: 0, reason: 'Unknown recipient' },
    { to: address, rawSize: 25 * 1024 * 1024 + 1, reason: 'Message exceeds 25 MiB' },
  ])('rejects $reason without opening MIME data', async ({ to, rawSize, reason }) => {
    const { message, open, forward, setReject } = delivery()
    message.to = to
    message.rawSize = rawSize
    await worker.email(message, env)
    expect(setReject).toHaveBeenCalledExactlyOnceWith(reason)
    expect(forward).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })

  it.each([content.length - 1, content.length + 1])(
    'does not save a body claiming %i bytes',
    async (size) => {
      const { message, setReject } = delivery()
      message.rawSize = size
      const put = vi.spyOn(env.INBOX, 'put')
      try {
        await expect(worker.email(message, env)).rejects.toThrow('email handler requested retry')
        expect(put).not.toHaveBeenCalled()
        expect(setReject).not.toHaveBeenCalled()
      } finally {
        put.mockRestore()
      }
    },
  )

  it('lets a storage failure propagate without a permanent rejection', async () => {
    const { message, setReject, forward } = delivery()
    const put = vi.spyOn(env.INBOX, 'put').mockRejectedValueOnce(new Error('offline'))
    try {
      await expect(worker.email(message, env)).rejects.toThrow('email handler requested retry')
      expect(put).toHaveBeenCalledOnce()
      expect(setReject).not.toHaveBeenCalled()
      expect(forward).not.toHaveBeenCalled()
    } finally {
      put.mockRestore()
    }
  })

  it.each([
    { MAIL_RECIPIENT: '\ufeff　' },
    { MAIL_RECIPIENT: address, MAIL_FORWARD_TO: '\u00a0\u2003' },
  ])('requests a retry for blank Unicode mail configuration %j', async (bindings) => {
    const { message, open, forward, setReject } = delivery()
    await expect(worker.email(message, bindings)).rejects.toThrow('email handler requested retry')
    expect(open).not.toHaveBeenCalled()
    expect(forward).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
  })

  it('forwards one message to both destinations with the original recipient and no body read', async () => {
    const { message, open, forward, setReject } = delivery()
    await worker.email(message, { EMAIL_ACTION: 'forward' })
    expect(
      forward.mock.calls.map(([to, headers]) => [to, headers?.get('X-Original-Recipient')]),
    ).toEqual([
      ['team@example.org', message.to],
      ['archive@example.org', message.to],
    ])
    expect(open).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
  })

  it('forwards only to a configured destination and propagates temporary failures', async () => {
    const { message, open, forward, setReject } = delivery()
    const bindings = { MAIL_RECIPIENT: address, MAIL_FORWARD_TO: 'team@example.net' }
    await worker.email(message, bindings)
    expect(forward).toHaveBeenCalledExactlyOnceWith(bindings.MAIL_FORWARD_TO)
    forward.mockRejectedValueOnce(new Error('temporary failure'))
    await expect(worker.email(message, bindings)).rejects.toThrow('temporary failure')
    expect(forward).toHaveBeenCalledTimes(2)
    message.canBeForwarded = false
    await expect(worker.email(message, bindings)).rejects.toThrow('email handler requested retry')
    await expect(worker.email(message, {})).rejects.toThrow('email handler requested retry')
    expect(forward).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
    expect(setReject).not.toHaveBeenCalled()
  })
})
