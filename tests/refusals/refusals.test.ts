import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, expect, it } from 'vitest'

// Each file here starts with what the compiler must say about it, or with `accepted`.
const here = import.meta.dirname
const files = (await readdir(here)).filter((name) => name.endsWith('.blood')).toSorted()
const firstLines = await Promise.all(
  files.map(async (name) => [name, (await readFile(join(here, name), 'utf8')).split('\n', 1)[0]]),
)
const refused = firstLines.flatMap(([name, line]) => {
  const expected = /^\/\/ refused: (.+)$/.exec(line ?? '')?.[1]
  return expected ? [[name, expected] as const] : []
})
const accepted = files.filter((name) => !refused.some(([other]) => other === name))
const diagnostics = new Map<string, string[]>()
let root: string

function isReport(value: unknown): value is { diagnostics: string[] } {
  return typeof value === 'object' && value !== null && 'diagnostics' in value
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'workers-blood-refusals-'))
  const packages = join(here, '../../pkg')
  await cp(join(packages, 'workers'), join(root, 'workers'), { recursive: true })
  await cp(join(packages, 'd1'), join(root, 'd1'), { recursive: true })
  await Promise.all(files.map((name) => cp(join(here, name), join(root, 'refused', name))))
  await writeFile(
    join(root, 'workspace.blood'),
    'Workspace { members: ["workers", "d1", "refused"] }\n',
  )
  await writeFile(
    join(root, 'refused/package.blood'),
    `Package {
    name: "refused"
    caps: [.Clock]
    deps: [
        Dep { name: "workers", allow_ffi: true, caps: [] }
        Dep { name: "workers.d1", allow_ffi: true, caps: [.Clock] }
        Dep { name: "sql", source: .Blood, caps: [.Clock] }
    ]
}
`,
  )
  const blood = (...args: string[]) =>
    promisify(execFile)('blood', args, { cwd: root, maxBuffer: 1 << 26 }).catch(
      (error: { stdout: string }) => error,
    )
  await blood('pkg', 'lock')
  const { stdout } = await blood('check', '--json')
  const report: unknown = JSON.parse(stdout)
  if (!isReport(report)) throw new Error(stdout)
  for (const text of report.diagnostics) {
    const file = /refused\/(\w+\.blood)/.exec(text)?.[1]
    if (!file) throw new Error(`Unexpected diagnostic: ${text}`)
    diagnostics.set(file, [...(diagnostics.get(file) ?? []), text])
  }
}, 120_000)

afterAll(() => rm(root, { recursive: true, force: true }))

it.each(refused)('%s is refused: %s', (name, expected) => {
  expect(diagnostics.get(name ?? '')?.join('\n')).toContain(expected)
})

it.each(accepted)('%s compiles', (name) => {
  expect(diagnostics.get(name)).toBeUndefined()
})
