import { readFile, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { compile, type Compiled } from './compile.ts'

// Each file here starts with what the compiler must say about it, or with `accepted`.
const here = import.meta.dirname
const names = (await readdir(here)).filter((name) => name.endsWith('.blood')).toSorted()
const read = async (name: string) => [name, await readFile(join(here, name), 'utf8')] as const
const files = new Map(await Promise.all(names.map(read)))
const refused = names.flatMap((name) => {
  const expected = /^\/\/ refused: (.+)/.exec(files.get(name) ?? '')?.[1]
  return expected ? [[name, expected] as const] : []
})
const accepted = names.filter((name) => !refused.some(([other]) => other === name))
let compiled: Compiled | undefined

beforeAll(async () => {
  compiled = await compile('refused', files)
}, 120_000)

afterAll(async () => {
  if (compiled) await rm(compiled.root, { recursive: true, force: true })
})

it.each(refused)('%s is refused: %s', (name, expected) => {
  expect(compiled?.diagnostics.get(name)).toContain(expected)
})

it.each(accepted)('%s compiles', (name) => {
  expect(compiled?.diagnostics.get(name)).toBeUndefined()
})
