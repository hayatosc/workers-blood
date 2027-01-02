import { existsSync } from 'node:fs'
import { readFile, readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { compile, type Compiled } from '../refusals/compile.ts'

const root = join(import.meta.dirname, '../..')
const guides = (await readdir(join(root, 'docs')))
  .filter((name) => name.endsWith('.md'))
  .map((name) => `docs/${name}`)
const pages = ['README.md', 'skills/workers-blood/SKILL.md', ...guides]
const texts = await Promise.all(
  pages.map(async (page) => [page, await readFile(join(root, page), 'utf8')] as const),
)

// Every block of Blood is a whole file. The pages all call their Worker `my_worker`, so each block
// gets a namespace of its own here.
const blocks = new Map(
  texts.flatMap(([page, text]) =>
    [...text.matchAll(/^```blood *\n([\s\S]*?)^``` *$/gm)].map(([, code = ''], index) => {
      const name = `${page.replace(/^.*\/|\.md$/g, '').replaceAll('-', '_')}_${index + 1}`
      return [
        `${name}.blood`,
        code.replaceAll('my_worker', `documented.${name.toLowerCase()}`),
      ] as const
    }),
  ),
)
const links = texts.flatMap(([page, text]) =>
  [...text.matchAll(/\]\((?!https?:|#)([^)#]+)/g)].map(([, link = '']) => [page, link] as const),
)
let compiled: Compiled | undefined

beforeAll(async () => {
  compiled = await compile('documented', blocks)
}, 120_000)

afterAll(async () => {
  if (compiled) await rm(compiled.root, { recursive: true, force: true })
})

it.each([...blocks.keys()])('%s compiles', (name) => {
  expect(compiled?.diagnostics.get(name)).toBeUndefined()
})

it('passes the tests that the pages show', async () => {
  expect(await compiled?.blood('test', 'documented')).toMatchObject({ code: 0 })
}, 120_000)

it.each(links)('%s links to a file: %s', (page, link) => {
  expect(existsSync(join(root, dirname(page), link))).toBe(true)
})
