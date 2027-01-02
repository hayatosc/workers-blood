import { execFileSync } from 'node:child_process'
import { copyFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  interface ProvidedContext {
    wasm: Record<string, string>
  }
}

function build(entry: string, output: string) {
  execFileSync(
    'blood',
    ['build', entry, '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '-o', output],
    { stdio: 'inherit' },
  )
  return resolve(output)
}

function buildFixture(target: string) {
  if (target === 'workerd') return build('workerd_test.wb_handle_fetch', 'tests/workerd/app.wasm')
  if (target === 'http-host')
    return build('http_fixture.wasm.wb_handle_stream', 'tests/workerd/http/app.wasm')
  if (target === 'app') {
    // What `workers-blood build` makes for deployment: optimized Wasm and minified JavaScript.
    const names = ['--entry', 'app_fixture.wasm.wb_main', '--script', 'app_fixture.entrypoint.main']
    const wasm = 'tests/workerd/app/build/app.wasm'
    execFileSync(process.execPath, ['cli/main.ts', 'build', ...names, '--out', wasm], {
      stdio: 'inherit',
    })
    return resolve(wasm)
  }
  const dir = resolve('examples', target)
  execFileSync('bun', ['run', 'build'], { cwd: dir, stdio: 'inherit' })
  return resolve(dir, 'dist/app.wasm')
}

function targets(name: string) {
  if (name === 'js-bridge') return ['hello-kv', 'http-host', 'workerd', 'app']
  if (name === 'js-network') return ['http-host']
  if (name === 'hello-kv-integration') return ['hello-kv', 'workerd']
  if (name === 'r2-objects-integration') return ['r2-objects', 'http-host']
  return [name]
}

export default function setup({ name, vitest }: TestProject) {
  const wasm = { ...vitest.getProvidedContext().wasm }
  for (const target of targets(name)) wasm[target] ??= buildFixture(target)
  if (name === 'workerd') copyFileSync(wasm.workerd, 'tests/workerd/legacy-queue.wasm')
  vitest.provide('wasm', wasm)
}
