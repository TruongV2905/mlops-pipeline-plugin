import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const candidates = process.env.PYTHON_EXECUTABLE
  ? [process.env.PYTHON_EXECUTABLE]
  : process.platform === 'win32'
    ? ['py', 'python', 'python3', path.join(path.parse(process.cwd()).root, 'Python', 'python.exe')]
    : ['python3', 'python']
const python = candidates.find((candidate) => spawnSync(candidate, ['-c', 'import yaml'], {
  shell: false,
  windowsHide: true,
}).status === 0)

test('Python dataset/export regressions', { skip: !python ? 'BLOCKED: Python with PyYAML is not installed' : false }, () => {
  const temp = mkdtempSync(path.join(process.cwd(), '.python-test-'))
  try {
    const result = spawnSync(
      python!,
      ['-m', 'unittest', 'discover', '-s', path.join('tests', 'python'), '-p', 'test_*.py', '-v'],
      {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        env: { ...process.env, TEMP: temp, TMP: temp },
      },
    )
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})
