import { describe, expect, it, vi } from 'vitest'

import { encodeFailure, internalErrorResponse } from './failure.ts'

const decode = (error: unknown): unknown =>
  JSON.parse(new TextDecoder().decode(encodeFailure(error)))

describe('encodeFailure', () => {
  it('keeps the name, message, HTTP status and retry hint a platform error carries', () => {
    const error = Object.assign(new TypeError('overloaded'), { status: 503, retryable: true })
    expect(decode(error)).toEqual({
      name: 'TypeError',
      message: 'overloaded',
      status: 503,
      retryable: true,
    })
    expect(decode(Object.assign(error, { overloaded: true }))).toMatchObject({ retryable: false })
  })

  it('reports anything else that was thrown without trusting its shape', () => {
    const plain = { name: 'Error', status: null, retryable: false }
    expect(decode('pla\ud800in')).toEqual({ ...plain, message: 'pla\ufffdin' })
    expect(decode(null)).toEqual({ ...plain, message: 'null' })
    const hostile = {
      name: 1,
      get message(): string {
        throw new Error('no')
      },
      status: 1.5,
      retryable: 'yes',
    }
    expect(decode(hostile)).toEqual({ name: 'Error', message: '', status: null, retryable: false })
    expect(decode(new Error('\ud800' + 'x'.repeat(5000)))).toMatchObject({
      message: '\ufffd' + 'x'.repeat(1999),
    })
  })
})

describe('internalErrorResponse', () => {
  it('logs the reason and answers with the ray alone', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const error = new Error('SECRET at src/store.blood:12')
      const headers = { 'cf-ray': '8f00ba4-NRT' }
      const response = internalErrorResponse(new Request('https://app/', { headers }), error)
      expect(response.status).toBe(500)
      expect(await response.text()).toBe('Internal Server Error\nray: 8f00ba4-NRT\n')
      expect(log).toHaveBeenCalledExactlyOnceWith('ray: 8f00ba4-NRT', error)
      const head = internalErrorResponse(new Request('https://app/', { method: 'HEAD' }), error)
      expect([head.status, await head.text()]).toEqual([500, ''])
    } finally {
      log.mockRestore()
    }
  })
})
