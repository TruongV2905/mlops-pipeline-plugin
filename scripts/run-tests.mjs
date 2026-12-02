import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'

const scope = process.argv[2] || 'all'
const roots = scope === 'all' ? ['dist/tests/unit', 'dist/tests/integration'] : [`dist/tests/${scope}`]
const files = roots.flatMap((root) => readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
  .map((entry) => path.join(root, entry.name)))
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { stdio: 'inherit', shell: false })
process.exitCode = result.status ?? 1
