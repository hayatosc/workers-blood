import { expect, it } from 'vitest'
import { Transactions } from './transaction.ts'

/** Storage that notes how each transaction ended. The one named by `broken` can't be committed. */
function storage(broken: number) {
  const ended: string[] = []
  let last = 0
  const transaction = async <T>(run: () => Promise<T>) => {
    const id = ++last
    const value = await run().catch((error: unknown) => {
      ended.push(`${id} undone`)
      throw error
    })
    if (id === broken) throw new Error(`${id} lost`)
    ended.push(`${id} kept`)
    return value
  }
  return { ended, transactions: new Transactions({ transaction }) }
}

it('undoes what is around a transaction that cannot be committed', async () => {
  const { ended, transactions } = storage(2)
  const outer = await transactions.begin()
  await transactions.begin()
  await transactions.begin()
  await expect(transactions.commit({ id: outer })).rejects.toThrow('2 lost')
  expect(ended).toEqual(['3 kept', '1 undone'])
})

it('commits and undoes from the inside out', async () => {
  const { ended, transactions } = storage(0)
  const outer = await transactions.begin()
  const inner = await transactions.begin()
  await transactions.begin()
  await transactions.rollback({ id: inner })
  await transactions.commit({ id: outer })
  expect(ended).toEqual(['3 undone', '2 undone', '1 kept'])
})
