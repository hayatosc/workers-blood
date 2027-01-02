import { execFile } from 'node:child_process'
import { cp, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

export interface Compiled {
  readonly root: string
  /** What the compiler says about each file, by name. A file it accepts is missing. */
  readonly diagnostics: ReadonlyMap<string, string>
  /** Runs `blood` in the workspace and returns its output, also when it fails. */
  readonly blood: (...args: string[]) => Promise<{ stdout: string; stderr: string; code: number }>
}

interface Failed {
  stdout: string
  stderr: string
  code: number
}

function isReport(value: unknown): value is { diagnostics: string[] } {
  return typeof value === 'object' && value !== null && 'diagnostics' in value
}

/** Checks `files` as one package named `name` that depends on the SDK, in a workspace of its own. */
export async function compile(name: string, files: ReadonlyMap<string, string>): Promise<Compiled> {
  const root = await mkdtemp(join(tmpdir(), `workers-blood-${name}-`))
  const packages = join(import.meta.dirname, '../../pkg')
  await cp(join(packages, 'workers'), join(root, 'workers'), { recursive: true })
  await cp(join(packages, 'd1'), join(root, 'd1'), { recursive: true })
  const manifest = `Package {
    name: "${name}"
    caps: [.Clock]
    deps: [
        Dep { name: "workers", allow_ffi: true, caps: [] }
        Dep { name: "workers.d1", allow_ffi: true, caps: [.Clock] }
        Dep { name: "sql", source: .Blood, caps: [.Clock] }
    ]
    ffi: Ffi { symbols: ["wb_*"] }
}
`
  await cp(join(packages, 'd1/package.blood'), join(root, name, 'package.blood'))
  const written = [...files, ['package.blood', manifest] as const]
  await Promise.all(written.map(([file, text]) => writeFile(join(root, name, file), text)))
  await writeFile(
    join(root, 'workspace.blood'),
    `Workspace { members: ["workers", "d1", "${name}"] }\n`,
  )
  const blood = (...args: string[]) =>
    promisify(execFile)('blood', args, { cwd: root, maxBuffer: 1 << 26 }).then(
      (output) => ({ ...output, code: 0 }),
      (error: Failed) => error,
    )
  await blood('pkg', 'lock')
  const { stdout } = await blood('check', '--json')
  const report: unknown = JSON.parse(stdout)
  if (!isReport(report)) throw new Error(stdout)
  const diagnostics = new Map<string, string>()
  for (const text of report.diagnostics) {
    const file = new RegExp(`${name}/(\\w+\\.blood)`).exec(text)?.[1]
    if (!file) throw new Error(`Unexpected diagnostic: ${text}`)
    diagnostics.set(file, [diagnostics.get(file), text].filter(Boolean).join('\n'))
  }
  return { root, diagnostics, blood }
}
