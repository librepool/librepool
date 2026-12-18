import { describe, expect, it } from 'vitest'
import { formatBytes } from './backups-section'

describe('backups formatBytes', () => {
  it('promotes to MB when the rounded KB reaches 1024.0 (#461)', () => {
    expect(formatBytes(1_048_575)).toBe('1.0 MB')
    expect(formatBytes(1_048_525)).toBe('1.0 MB')
    expect(formatBytes(1_048_524)).toBe('1023.9 KB')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1536)).toBe('1.5 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
  })
})
