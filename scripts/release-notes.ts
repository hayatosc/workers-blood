/** Prints the section of CHANGELOG.md for one version, and fails if there is none. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { repoRoot } from './gen-bridge.ts'

const version = process.argv[2] ?? ''
const sections = readFileSync(join(repoRoot, 'CHANGELOG.md'), 'utf8').split(/^## /m)
const section = sections.find(
  (text) => text.startsWith(`${version} `) || text.startsWith(`${version}\n`),
)
if (!version || !section) throw new Error(`CHANGELOG.md has no section for ${version}`)
const notes = section.replace(/^.*/, '').trim()
if (!notes) throw new Error(`CHANGELOG.md says nothing about ${version}`)
console.log(notes)
