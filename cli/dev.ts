import { spawn } from 'node:child_process'
import { watch } from 'node:fs'
import { delimiter, join, sep } from 'node:path'
import { isSkipped } from './project.ts'

/**
 * Builds, runs `cf dev`, which reloads when a build changes its output, and rebuilds after each
 * edit. Only the first build has to succeed.
 */
export async function dev(
  root: string,
  args: readonly string[],
  compile: () => Promise<void>,
  report: (error: unknown) => void,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  let building = true
  let stale = false
  // One build at a time, since they write the same files. Edits during one ask for one more.
  const build = (): void => {
    stale = building
    if (building) return
    building = true
    void compile()
      .catch(report)
      .finally(() => {
        building = false
        if (stale) build()
      })
  }
  const watcher = watch(root, { recursive: true }, (_, file) => {
    if (!file?.endsWith('.blood') || file.split(sep).some(isSkipped)) return
    clearTimeout(timer)
    // Editors write a file in several steps.
    timer = setTimeout(build, 100)
  })
  const stop = () => {
    clearTimeout(timer)
    watcher.close()
  }
  try {
    await compile()
  } catch (error) {
    stop()
    throw error
  }
  building = false
  if (stale) build()
  const PATH = [join(root, 'node_modules/.bin'), process.env.PATH ?? []].flat().join(delimiter)
  const server = spawn('cf', ['dev', ...args], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, PATH },
  })
  server.on('error', (error) => {
    stop()
    console.error(`cf did not start: ${error.message}`)
    process.exitCode = 1
  })
  // The code is null when a signal ended the server.
  server.on('exit', (code) => {
    stop()
    process.exitCode = code ?? 1
  })
  // Ctrl-C reaches both processes, and these only the one they were sent to.
  for (const signal of ['SIGTERM', 'SIGHUP'] as const) process.on(signal, () => server.kill(signal))
}
