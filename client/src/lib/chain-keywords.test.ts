import { describe, it, expect } from 'vitest'
import { matchesKeywords, parseKeywords } from './chain-keywords'

describe('chain keyword matching (#267)', () => {
  it('matches nothing when no rule is set', () => {
    expect(matchesKeywords('anything', [], [])).toBe(false)
  })

  it('treats an exclude-only rule as all models minus exclusions', () => {
    expect(matchesKeywords('qwen3-coder', [], ['mini'])).toBe(true)
    expect(matchesKeywords('qwen3-coder-mini', [], ['mini'])).toBe(false)
  })

  it('combines include and exclude words', () => {
    expect(matchesKeywords('qwen3-coder', ['coder'], ['mini'])).toBe(true)
    expect(matchesKeywords('qwen3-coder-mini', ['coder'], ['mini'])).toBe(false)
    expect(matchesKeywords('llama-3.3', ['coder'], ['mini'])).toBe(false)
  })

  it('normalizes keywords', () => {
    expect(parseKeywords(' Coder, MINI ,coder ')).toEqual(['coder', 'mini'])
  })
})
