import { describe, expect, it, vi } from 'vitest';
import {
  AttachmentError,
  MAX_ATTACHMENT_BYTES,
  externaliseImages,
  parseDataUri,
} from '../../services/playground-attachments.js';
import type { Db } from '../../db/types.js';

describe('playground attachment size pre-check (#107)', () => {
  it('rejects an oversized data URI before decoding its base64 payload', () => {
    const payload = 'A'.repeat(Math.ceil(((MAX_ATTACHMENT_BYTES + 3) * 4) / 3));
    const dataUri = `data:image/png;base64,${payload}`;
    const fromSpy = vi.spyOn(Buffer, 'from');
    try {
      expect(() => parseDataUri(dataUri)).toThrowError(AttachmentError);
      expect(() => parseDataUri(dataUri)).toThrowError(/Image is too large/);
      try {
        parseDataUri(dataUri);
      } catch (err) {
        expect(err).toMatchObject({ status: 413 });
      }

      expect(() => externaliseImages(null as unknown as Db, [{ images: [dataUri] }]))
        .toThrowError(/Image is too large/);
      expect(() => externaliseImages(null as unknown as Db, [{ images: [dataUri] }]))
        .toThrowError(AttachmentError);

      expect(fromSpy.mock.calls.filter(([value]) => value === payload)).toHaveLength(0);
    } finally {
      fromSpy.mockRestore();
    }
  });

  it('still parses a data URI within the cap', () => {
    const bytes = Buffer.from('small image bytes');
    const parsed = parseDataUri(`data:image/png;base64,${bytes.toString('base64')}`);
    expect(parsed?.mime).toBe('image/png');
    expect(parsed?.bytes.equals(bytes)).toBe(true);
  });
});

describe('stored reference validation batching (#125)', () => {
  const SHAS = ['1', '2', '3'].map(ch => ch.repeat(64));
  const REFS = SHAS.map(sha => `attachment:${sha}`);

  function presenceDb(known: string[]) {
    const queries: string[] = [];
    const knownSet = new Set(known);
    const db = {
      prepare(sql: string) {
        queries.push(sql);
        return {
          all: (...params: unknown[]) => params
            .map(String)
            .filter(sha => knownSet.has(sha))
            .map(sha => ({ sha256: sha })),
          get: (...params: unknown[]) => {
            const sha = String(params[0]);
            return knownSet.has(sha) ? { 1: 1 } : undefined;
          },
          run: () => ({ changes: 1 }),
        };
      },
    } as unknown as Db;
    return { db, queries };
  }

  it('checks three stored references with one existence query', () => {
    const { db, queries } = presenceDb(SHAS);
    const out = externaliseImages(db, [{ images: [...REFS] }]);
    expect(out).toEqual([{ images: REFS }]);
    const lookups = queries.filter(sql => /FROM playground_attachments/.test(sql));
    expect(lookups).toHaveLength(1);
    expect(lookups[0]).toMatch(/IN\s*\(/);
  });

  it('still rejects a transcript mixing a known and a bogus reference with the 400 error', () => {
    const bogus = `attachment:${'f'.repeat(64)}`;
    const { db } = presenceDb([SHAS[0]]);
    let error: unknown;
    try {
      externaliseImages(db, [{ images: [REFS[0], bogus] }]);
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(AttachmentError);
    expect(error).toMatchObject({ status: 400, message: 'Unknown image attachment' });
  });
});
