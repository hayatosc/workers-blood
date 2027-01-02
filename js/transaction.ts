import type { DurableStorageLike } from './durable.ts'

interface Open {
  readonly id: number
  /** The `sql` savepoint this stands for, which Blood names instead of the id. */
  readonly savepoint?: number
  readonly end: PromiseWithResolvers<void>
  readonly done: Promise<void>
}

type Key = Partial<Pick<Open, 'id' | 'savepoint'>>

/** What a transaction fails with when Blood asked for the rollback. */
const undone = new Error('rolled back')

/**
 * The transactions one event has open, innermost last. `storage.transaction` takes a callback and
 * Blood asks to begin and end instead, so each callback waits until Blood has said how it ends.
 */
export class Transactions {
  private readonly open: Open[] = []
  private last = 0
  private readonly storage: DurableStorageLike

  constructor(storage: DurableStorageLike) {
    this.storage = storage
  }

  async begin(savepoint?: number): Promise<number> {
    const { storage } = this
    if (!storage.transaction) throw new TypeError('No Durable Object transaction API')
    const begun = Promise.withResolvers<void>()
    const end = Promise.withResolvers<void>()
    const done = storage.transaction(() => {
      begun.resolve()
      return end.promise
    })
    done.catch(() => undefined)
    const transaction = { id: ++this.last, savepoint, end, done }
    this.open.push(transaction)
    try {
      await Promise.race([begun.promise, done])
    } catch (error) {
      // `dispose` may have taken it already.
      const index = this.open.indexOf(transaction)
      if (index >= 0) this.open.splice(index, 1)
      throw error
    }
    return transaction.id
  }

  /** Keeps what was written. As in SQLite, savepoints still open inside end with it. */
  commit(key: Key): Promise<void> {
    return inOrder(this.close(key), ({ end, done }) => {
      end.resolve()
      return done
    })
  }

  rollback(key: Key): Promise<void> {
    return inOrder(this.close(key), undo)
  }

  /** What a trap leaves open would keep the object from taking any other event. */
  dispose() {
    for (const transaction of this.open.splice(0).toReversed())
      void undo(transaction).catch(() => undefined)
  }

  /** Takes the named transaction and everything open inside it, innermost first. */
  private close({ id, savepoint }: Key): Open[] {
    const index = this.open.findLastIndex((item) =>
      savepoint === undefined ? item.id === id : item.savepoint === savepoint,
    )
    if (index < 0) throw new TypeError('No such open transaction')
    return this.open.splice(index).toReversed()
  }
}

/** One that can't end as asked takes those around it back with it. */
function inOrder(open: Open[], end: (transaction: Open) => Promise<void>): Promise<void> {
  const undoAfter = async (item: Open, error: unknown) => {
    await undo(item).catch(() => undefined)
    throw error
  }
  return open.reduce(
    (ended, item) =>
      ended.then(
        () => end(item),
        (error: unknown) => undoAfter(item, error),
      ),
    Promise.resolve(),
  )
}

async function undo({ end, done }: Open) {
  end.reject(undone)
  try {
    await done
  } catch (error) {
    if (error !== undone) throw error
  }
}
