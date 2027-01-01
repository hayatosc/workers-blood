import { execFileSync } from 'node:child_process'

export default function setup() {
  execFileSync(
    'blood',
    [
      'build',
      'workerd_test.wb_handle_fetch',
      '--target',
      'wasm32-unknown-unknown',
      '--emit',
      'cdylib',
      '-o',
      'tests/workerd/app.wasm',
    ],
    { stdio: 'inherit' },
  )
}
