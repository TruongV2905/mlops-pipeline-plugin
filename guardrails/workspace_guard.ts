import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { GuardrailError } from '../src/errors.js'
import { affectsProtectedPath, type MutationOperation } from './protected_paths.js'

export interface GuardedPath {
  absolutePath: string
  relativePath: string
  workspaceRoot: string
}

export async function guardWorkspacePath(
  workspaceRoot: string,
  candidate: string,
  operation: MutationOperation = 'read',
): Promise<GuardedPath> {
  if (!candidate || candidate.includes('\0')) throw new GuardrailError('INVALID_PATH', 'Path is empty or contains a null byte')
  const root = await realpath(path.resolve(workspaceRoot))
  const requested = path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(root, candidate)
  const canonical = await canonicalizeFuturePath(requested)

  if (!isWithin(root, canonical)) {
    throw new GuardrailError('WORKSPACE_ESCAPE', 'Path resolves outside the selected workspace', { candidate })
  }
  const relativePath = path.relative(root, canonical)
  if (relativePath === '' && operation !== 'read') {
    throw new GuardrailError('WORKSPACE_ROOT_MUTATION', 'Mutating the workspace root is forbidden')
  }
  if (affectsProtectedPath(relativePath, operation)) {
    throw new GuardrailError('PROTECTED_PATH', 'Operation could modify a protected artifact', { relativePath, operation })
  }
  return { absolutePath: canonical, relativePath, workspaceRoot: root }
}

async function canonicalizeFuturePath(target: string): Promise<string> {
  const missing: string[] = []
  let cursor = path.resolve(target)
  while (true) {
    try {
      await lstat(cursor)
      const existing = await realpath(cursor)
      return path.join(existing, ...missing.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') throw error
      const parent = path.dirname(cursor)
      if (parent === cursor) throw new GuardrailError('INVALID_PATH', 'No existing ancestor could be resolved')
      missing.push(path.basename(cursor))
      cursor = parent
    }
  }
}

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}
