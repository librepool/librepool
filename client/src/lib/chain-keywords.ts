// Keyword rules for named chains (#1868). Mirrors server/src/services/
// profile-models.ts so the dashboard preview shows what a save will add.

export function parseKeywords(value: string | null | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map(word => word.trim().toLowerCase())
    .filter((word, index, words) => word !== '' && words.indexOf(word) === index)
}

export function matchesKeywords(modelId: string, include: string[], exclude: string[]): boolean {
  const id = modelId.toLowerCase()
  // Mirrors the server: no rule matches nothing, an exclude-only rule matches
  // every model except the excluded words (#267).
  if (include.length === 0 && exclude.length === 0) return false
  const included = include.length === 0 || include.some(word => id.includes(word))
  return included && !exclude.some(word => id.includes(word))
}
