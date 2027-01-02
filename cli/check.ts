import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Source } from './project.ts'

/** What each derive in `workers` needs its name to be bound to. */
const kinds = new Map([
  ['workers.KvBinding', 'kv'],
  ['workers.R2Binding', 'r2'],
  ['workers.QueueBinding', 'queue'],
  ['workers.d1.Binding', 'd1'],
  ['workers.DurableObject', 'durable-object'],
  ['workers.Entrypoint', 'worker'],
])

const classKinds = new Map([
  ['DurableObject', 'durable-object'],
  ['WorkerEntrypoint', 'worker'],
  ['WorkflowEntrypoint', 'workflow'],
])

export interface Binding {
  readonly name: string
  readonly kind: string
  readonly service: string
  readonly path: string
}

/** The bindings that `@workers.binding` names, with the kind its derive needs. */
export function declaredBindings(sources: readonly Source[]): Binding[] {
  return sources.flatMap(({ path, text }) =>
    [...text.matchAll(/((?:^(?:@|\/\/)[^\n]*\n)+)(?:pub )?service (\w+)/gm)].flatMap(
      ([, attributes = '', service = '']) => {
        const name = /@workers\.binding\("([^"]+)"\)/.exec(attributes)?.[1]
        const derived = /@derive\(([^)]*)\)/.exec(attributes)?.[1]?.split(',') ?? []
        const kind = derived.map((item) => kinds.get(item.trim())).find(Boolean)
        return name && kind ? [{ name, kind, service, path }] : []
      },
    ),
  )
}

/** The classes that a generated JavaScript module exports, with the kind of each. */
export function exportedClasses(script: string): Map<string, string> {
  const classes = new Map<string, string>()
  for (const [, name = '', base = ''] of script.matchAll(/^export class (\w+) extends (\w+)/gm)) {
    const kind = classKinds.get(base.replace(/Class$/, ''))
    if (kind) classes.set(name, kind)
  }
  return classes
}

type Entries = Record<string, { type?: unknown } | false | null | undefined>

export interface WorkerConfig {
  readonly env?: Entries
  readonly exports?: Entries
}

/** One line for each name that Blood and the configuration disagree about. */
export function compare(
  bindings: readonly Binding[],
  classes: ReadonlyMap<string, string> | undefined,
  config: WorkerConfig,
): string[] {
  const env = config.env ?? {}
  const own = config.exports ?? {}
  const problems: string[] = []
  for (const { name, kind, service, path } of bindings) {
    // A Worker reaches its own classes without a binding.
    const local = own[name]
    const bound = env[name] || (local && local.type === kind ? local : undefined)
    if (!bound) problems.push(`${path}: ${service} uses ${name}, which env does not bind`)
    else if (bound.type !== kind)
      problems.push(`${path}: ${service} needs ${name} to be ${kind}, not ${String(bound.type)}`)
  }
  for (const [name, kind] of classes ?? []) {
    const type = own[name] ? own[name].type : undefined
    if (type !== kind)
      problems.push(`exports: ${name} is a ${kind} class, but is not listed as one`)
  }
  if (classes)
    for (const name of Object.keys(own))
      if (name !== 'default' && own[name] && !classes.has(name))
        problems.push(`exports: ${name} is listed, but the Worker has no such class`)
  return problems
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === 'function'
}

function isConfig(value: unknown): value is WorkerConfig {
  return isRecord(value) && [value.env, value.exports].every((v) => v === undefined || isRecord(v))
}

async function loadConfig(path: string, mode: string): Promise<WorkerConfig> {
  // The query keeps Node.js from answering with the file as it was before an edit.
  const url = `${pathToFileURL(path).href}?${statSync(path).mtimeMs}`
  const module: unknown = await import(url)
  const exported = isRecord(module) ? module.default : undefined
  const config: unknown = isFunction(exported)
    ? await exported({ isPreview: false, mode })
    : exported
  const worker = isRecord(config) ? config.worker : undefined
  if (!isConfig(worker)) throw new Error(`${path} does not define a worker`)
  return worker
}

/**
 * Fails with every name that Blood and `cloudflare.config.ts` disagree about. `script` is the
 * generated JavaScript module; without one the exported classes are not compared, since a
 * hand-written entry can export them in ways this can't read.
 */
export async function check(
  root: string,
  sources: readonly Source[],
  script: string | undefined,
  mode: string,
): Promise<void> {
  const path = join(root, 'cloudflare.config.ts')
  if (!existsSync(path)) return
  const classes = script === undefined ? undefined : exportedClasses(script)
  const problems = compare(declaredBindings(sources), classes, await loadConfig(path, mode))
  if (problems.length) throw new Error(problems.join('\n'))
}
