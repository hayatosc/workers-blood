import { execFileSync } from 'node:child_process'
import type { TestProject } from 'vitest/node'

function build(entry: string, output: string) {
  execFileSync(
    'blood',
    ['build', entry, '--target', 'wasm32-unknown-unknown', '--emit', 'cdylib', '-o', output],
    { stdio: 'inherit' },
  )
}

export default function setup(project: TestProject) {
  if (project.name === 'workerd' || project.name === 'js') {
    build('workerd_test.wb_handle_fetch', 'tests/workerd/app.wasm')
  }
  if (project.name === 'http-host' || project.name === 'js') {
    build('http_fixture.wasm.wb_handle_stream', 'tests/workerd/http/app.wasm')
  }
}
