import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

function bareSpecifiers(source) {
  const specifiers = new Set()
  const patterns = [
    /(?:^|[\s;{])(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]/g,
    /(?:^|[\s;(=])(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?:^|[\s;{])import\s*['"]([^'"]+)['"]/g,
  ]
  for (const pattern of patterns) for (const match of source.matchAll(pattern)) specifiers.add(match[1])
  return [...specifiers].filter((s) => !s.startsWith('.') && !s.startsWith('/') && !s.startsWith('node:'))
}

const built = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')

test('the package identifies the plugin and ships a built entry', () => {
  assert.equal(manifest.name, '@argszero/dsh-tool-reference-guard')
  assert.equal(manifest.main, 'lib/index.js')
  assert.ok(existsSync(join(ROOT, 'lib', 'index.js')))
  assert.ok(existsSync(join(ROOT, 'lib', 'index.d.ts')))
  assert.ok(manifest.files.includes('lib/index.js'))
  assert.ok(manifest.files.includes('lib/index.d.ts'))
})

test('the shipped entry has no runtime dependency at all', () => {
  assert.deepEqual(bareSpecifiers(built), [], 'both imports are type-only and erased by tsc')
})

test('the shipped entry exports named declarations, not a default export', () => {
  assert.match(built, /\bexport\s+(?:function|const)\s+apply\b/)
  assert.match(built, /\bexport\s+(?:function|const)\s+name\b/)
  assert.match(built, /\bexport\s+(?:function|const)\s+inject\b/)
  assert.doesNotMatch(built, /\bexport\s+default\b/)
})

test('the dsh bundle patch exists and mounts this package by name and id', () => {
  assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
  const patch = readFileSync(join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(patch, /id:\s*tool-reference-guard/)
  assert.match(patch, /name:\s*'@argszero\/dsh-tool-reference-guard'/)
})

test('the engines range covers the reported line and the current alpha', () => {
  assert.equal(manifest.engines?.dsh, '>=0.3.0-rc.1 <0.5.0-0')
})

test('the README states the install channel that exists (git tag, not npm)', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  assert.match(readme, /dsh plugin --profile <profile> add github:argszero\/dsh-tool-reference-guard#v0\.1\.0/)
  assert.doesNotMatch(readme, /npm install @argszero\/dsh-tool-reference-guard/)
})
