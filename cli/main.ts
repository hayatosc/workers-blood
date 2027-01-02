#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { build, checkProject } from './build.ts'
import { dev } from './dev.ts'
import { init } from './init.ts'
import { readSources } from './project.ts'

const usage = `Usage: workers-blood <command>

  init <directory>   Start a project
  build              Build build/app.wasm and build/worker.mjs, small enough to deploy
  dev [-- args]      Build, run cf dev with args, and rebuild on every change
  check              Compare bindings and classes in Blood with cloudflare.config.ts, as build does

Options of build, dev and check:
  --out <path>       Where the Wasm module goes (build/app.wasm)
  --entry <name>     The Wasm entry, if the project has several
  --script <name>    The main that writes worker.mjs, if the project has several
  --mode <name>      The mode to read cloudflare.config.ts in
  --no-optimize      Skip wasm-opt and minification (dev always does)
`

/** A compiler that ran and failed has printed its own errors. One that is missing has no status. */
function report(error: unknown) {
  if (error instanceof Error && 'status' in error && error.status !== null) return
  console.error(error instanceof Error ? error.message : error)
}

async function main(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      out: { type: 'string', default: 'build/app.wasm' },
      entry: { type: 'string' },
      script: { type: 'string' },
      mode: { type: 'string' },
      'no-optimize': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  const [command, ...rest] = positionals
  const root = process.cwd()
  const optimize = !values['no-optimize']
  const { out, entry, script } = values
  const mode = values.mode ?? (command === 'dev' ? 'development' : 'production')
  const compile = async (small: boolean) =>
    build(root, await readSources(root), { out, entry, script, optimize: small, mode })
  if (values.help || !command) {
    console.log(usage)
    return
  }
  const [directory, ...extra] = rest
  const unexpected = command === 'init' ? extra : command === 'dev' ? [] : rest
  if (unexpected.length) throw new Error(`Unexpected argument: ${unexpected.join(' ')}\n\n${usage}`)
  switch (command) {
    case 'init': {
      if (!directory) throw new Error('init needs a directory')
      const target = init(directory)
      console.log(
        `Created ${target}\n\nNext: npm install, blood pkg lock, blood pkg fetch, npm start`,
      )
      return
    }
    case 'build':
      return compile(optimize)
    case 'check':
      await checkProject(root, await readSources(root), { out, entry, script, optimize, mode })
      return
    case 'dev': {
      // After an edit that does not build, the last good build keeps running.
      const attempt = () => compile(false).catch(report)
      await compile(false)
      return dev(root, values.mode ? ['--mode', mode, ...rest] : rest, attempt)
    }
    default:
      throw new Error(`Unknown command: ${command}\n\n${usage}`)
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  report(error)
  process.exitCode = 1
})
