import { reset } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'
import worker from './dist/worker.mjs'

afterEach(reset)

const mail = () => {
  const text = 'Subject: Broken kettle\r\n\r\nMy kettle leaks. Can I send it back?'
  const raw = new Response(text).body
  if (!raw) throw new Error('No message')
  return {
    from: 'ada@example.com',
    to: 'support@example.com',
    headers: new Headers({ subject: 'Broken kettle' }),
    raw,
    rawSize: text.length,
    setReject: vi.fn<(reason: string) => void>(),
    reply: vi.fn<() => Promise<void>>().mockResolvedValue(),
    forward: vi.fn<(to: string) => Promise<void>>().mockResolvedValue(),
  }
}

it('files a summary and passes the message on', async () => {
  const run = vi
    .fn<(model: string, input: { prompt: string }) => Promise<{ response: string }>>()
    .mockResolvedValue({ response: ' Asks to return a leaking kettle. ' })
  const message = mail()
  await worker.email(message, { ...env, AI: { run } })
  expect(run.mock.calls[0][1].prompt).toContain('My kettle leaks.')
  expect(await env.INBOX.get('mail:ada@example.com:Broken kettle')).toBe(
    'Asks to return a leaking kettle.',
  )
  expect(message.forward).toHaveBeenCalledWith('team@example.com')
})

it('passes the message on when the model is down', async () => {
  const run = vi.fn<() => Promise<never>>().mockRejectedValue(new Error('no capacity'))
  const message = mail()
  await worker.email(message, { ...env, AI: { run } })
  expect(await env.INBOX.get('mail:ada@example.com:Broken kettle')).toBeNull()
  expect(message.forward).toHaveBeenCalledTimes(1)
})
