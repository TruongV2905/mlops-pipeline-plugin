export function estimateTextTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

export function estimateJsonTokens(value: unknown): number {
  if (value === undefined) return 0
  return estimateTextTokens(JSON.stringify(value) ?? '')
}

export function estimateImageTokens(width?: number, height?: number, maxDim = 1024): number {
  if (!width || !height || width <= 0 || height <= 0) return 258
  const scale = Math.min(1, maxDim / Math.max(width, height))
  const effectiveW = Math.max(1, Math.round(width * scale))
  const effectiveH = Math.max(1, Math.round(height * scale))
  const tilesX = Math.ceil(effectiveW / 768)
  const tilesY = Math.ceil(effectiveH / 768)
  return 258 * Math.max(1, tilesX * tilesY)
}
