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
