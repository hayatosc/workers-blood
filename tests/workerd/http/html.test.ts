import { expect, it, vi } from 'vitest'
import { HtmlVisits } from '../../../js/html.ts'

const page = (text: string) => new Blob([text]).stream()
const actions = new TextEncoder().encode('[]')

it('reports a client that left while Blood was busy with an element', async () => {
  const gone = Promise.withResolvers<void>()
  const visits = new HtmlVisits(page('<p>x</p>'), ['p'], {
    writeStream: async (output) => {
      void new Response(output).text().catch(() => undefined)
      return gone.promise
    },
    abort: () => Promise.resolve(),
  })
  expect(new TextDecoder().decode(await visits.next(actions))).toContain('"tag":"p"')
  gone.reject(new Error('client left'))
  await expect(visits.next(actions)).rejects.toThrow('client left')
})

it('cancels a page whose selector it cannot read', async () => {
  const cancel = vi.fn<() => void>()
  const source = new ReadableStream<Uint8Array>({ cancel })
  const writer = { writeStream: () => Promise.resolve(), abort: () => Promise.resolve() }
  expect(() => new HtmlVisits(source, ['p', ' '], writer)).toThrow('Invalid HTML selector')
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
})
