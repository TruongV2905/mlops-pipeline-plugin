import path from 'node:path'

export const PROTECTED_RELATIVE_PATHS = [
  'golden_test_set',
  path.join('models', 'production', 'best.pt'),
] as const

export type MutationOperation = 'read' | 'create' | 'write' | 'delete' | 'rename' | 'move'

export function affectsProtectedPath(relativeTarget: string, operation: MutationOperation): boolean {
  if (operation === 'read') return false
  const target = normalize(relativeTarget)
  return PROTECTED_RELATIVE_PATHS.some((item) => {
    const protectedPath = normalize(item)
    return target === protectedPath || target.startsWith(`${protectedPath}${path.sep}`) || protectedPath.startsWith(`${target}${path.sep}`)
  })
}

function normalize(value: string): string {
  return path.normalize(value).replace(/[\\/]+/g, path.sep).replace(/^\.[\\/]/, '').toLocaleLowerCase('en-US')
}
