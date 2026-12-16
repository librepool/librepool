import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = readFileSync(path.join(here, 'settings-dialog.tsx'), 'utf8')
const en = JSON.parse(readFileSync(path.join(here, '../i18n/locales/en.json'), 'utf8')) as unknown

function lookup(key: string): unknown {
  return key.split('.').reduce<unknown>(
    (value, part) => (value && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined),
    en,
  )
}

describe('settings dialog i18n', () => {
  it('resolves every literal t() key against en.json', () => {
    const keys = [...source.matchAll(/\bt\('([^']+)'\)/g)].map(match => match[1])
    expect(keys.length).toBeGreaterThan(20)
    for (const key of keys) {
      expect(typeof lookup(key), `missing translation for ${key}`).toBe('string')
    }
  })

  it('has a label and a tooltip for every compression engine listed in the dialog', () => {
    // Engine ids must stay in sync with server/src/services/compression/engines.
    const ids = [...source.matchAll(/\{ id: '([^']+)', tKey: '([^']+)', lossless:/g)]
    expect(ids.map(match => match[1])).toEqual([
      'dedup',
      'lite',
      'read-lifecycle',
      'toolfilter',
      'jsoncompact',
      'relevance',
      'aging',
      'hard-budget',
    ])
    for (const [, , tKey] of ids) {
      expect(typeof lookup(`settings.${tKey}`), `missing settings.${tKey}`).toBe('string')
      expect(typeof lookup(`settings.${tKey}Help`), `missing settings.${tKey}Help`).toBe('string')
    }
  })

  it('has a label for every sidebar section', () => {
    const sections = [...source.matchAll(/\{ id: '([^']+)', tKey: '(section[^']+)'/g)]
    expect(sections.map(match => match[1])).toEqual(['general', 'compression', 'advanced', 'preview'])
    for (const [, , tKey] of sections) {
      expect(typeof lookup(`settings.${tKey}`), `missing settings.${tKey}`).toBe('string')
    }
  })
})

// #390: a machine-translation pass can leave its own label in a value
// ("Saukewa: " = "Translation:"). Nothing else scans value content.
describe('locale values carry no translation artifact', () => {
  it('no locale value begins with a translation label', () => {
    const offenders: string[] = []
    for (const file of readdirSync(path.join(here, '../i18n/locales'))) {
      if (!file.endsWith('.json')) continue
      const walk = (value: unknown, key: string): void => {
        if (typeof value === 'string') {
          if (/^\s*(?:Saukewa|Translation|traduction|traduccion|traducao|übersetzung|перевод)\s*:/i.test(value)) offenders.push(`${file}:${key}`)
          return
        }
        if (value && typeof value === 'object') {
          for (const [k, v] of Object.entries(value)) walk(v, key ? `${key}.${k}` : k)
        }
      }
      walk(JSON.parse(readFileSync(path.join(here, '../i18n/locales', file), 'utf8')), '')
    }
    expect(offenders).toEqual([])
  })
})
