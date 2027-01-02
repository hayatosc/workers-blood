import { expect, it } from 'vitest'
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
