import { describe, expect, it } from 'vitest'
import { shortUserAgent } from './analytics-user-agent'

describe('shortUserAgent', () => {
  it('does not split an emoji at the 32-code-unit cap (#502)', () => {
    const out = shortUserAgent('x'.repeat(31) + '😀/1.0')
    expect(out).toBe('x'.repeat(31) + '…')
  })
})
