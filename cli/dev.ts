import { spawn } from 'node:child_process'
import { watch } from 'node:fs'
import { delimiter, join, sep } from 'node:path'
import { isSkipped } from './project.ts'

/** Runs `cf dev`, which reloads when a build changes its output, and rebuilds after each edit. */
export function dev(root: string, args: readonly string[], rebuild: () => Promise<void>): void {
  let timer: NodeJS.Timeout | undefined
  const watcher = watch(root, { recursive: true }, (_, file) => {
    if (!file?.endsWith('.blood') || file.split(sep).some(isSkipped)) return
    clearTimeout(timer)
    // Editors write a file in several steps.
    timer = setTimeout(() => void rebuild(), 100)
  })
  const PATH = [join(root, 'node_modules/.bin'), process.env.PATH].join(delimiter)
  const server = spawn('cf', ['dev', ...args], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, PATH },
  })
  server.on('error', (error) => {
    watcher.close()
    console.error(`cf did not start: ${error.message}`)
    process.exitCode = 1
  })
  server.on('exit', (code) => {
    clearTimeout(timer)
    watcher.close()
    process.exitCode = code ?? 0
  })
}
