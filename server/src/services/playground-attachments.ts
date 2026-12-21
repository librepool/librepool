import { createHash } from 'node:crypto';
import type { Db } from '../db/types.js';

// Playground image attachments (#2383). A screenshot used to be stored inline
// in playground_conversations.messages_json as a base64 data URI, so two of
// them pushed a transcript past the JSON size cap and every later save of that
// chat failed. Images now live once each in playground_attachments, keyed by
// the SHA-256 of their bytes, and the transcript holds a short reference
// ("attachment:<sha256>") in their place. The same image sent twice, or in two
// conversations, is stored once.

export const ATTACHMENT_REF_PREFIX = 'attachment:';
const REF_PATTERN = /^attachment:([0-9a-f]{64})$/;
const SHA_PATTERN = /^[0-9a-f]{64}$/;

/** Image types the Playground composer can produce (client/src/lib/attachments.ts). */
export const ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

/**
 * Largest single image accepted, in decoded bytes. Matches the composer's own
 * per-image cap (MAX_IMAGE_BYTES in client/src/lib/attachments.ts): the client
 * downscales and re-encodes until an image fits, so anything bigger did not
 * come from the Playground.
 */
export const MAX_ATTACHMENT_BYTES = 1_200_000;

const DATA_URI_PATTERN = /^data:([a-z]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/i;

export function isSha256(value: string): boolean {
  return SHA_PATTERN.test(value);
}

/** The sha256 inside an "attachment:<sha256>" reference, or null. */
export function refSha(value: string): string | null {
  return REF_PATTERN.exec(value)?.[1] ?? null;
}

export function toRef(sha: string): string {
  return `${ATTACHMENT_REF_PREFIX}${sha}`;
}

/** Decoded byte count implied by a base64 payload, without decoding it. */
function base64DecodedLength(payload: string): number {
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** Split a base64 data URI into its mime type and bytes; null when it is not one. */
export function parseDataUri(value: string): { mime: string; bytes: Buffer } | null {
  if (!value.startsWith('data:')) return null;
  const match = DATA_URI_PATTERN.exec(value);
  if (!match) return null;
  // Check the implied decoded size before allocating the buffer; the
  // post-decode check in externaliseImages stays as belt-and-braces.
  const payload = match[2];
  const decodedLength = base64DecodedLength(payload);
  if (decodedLength > MAX_ATTACHMENT_BYTES) throw attachmentTooLargeError(decodedLength);
  return { mime: match[1].toLowerCase(), bytes: Buffer.from(payload, 'base64') };
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Store one image (a no-op when the same bytes are already stored) and return its sha256. */
export function storeAttachment(db: Db, mime: string, bytes: Buffer, now = Date.now()): string {
  const sha = sha256(bytes);
  db.prepare(`
    INSERT OR IGNORE INTO playground_attachments (sha256, mime, data, size, created_at_ms)
    VALUES (?, ?, ?, ?, ?)
  `).run(sha, mime, bytes, bytes.length, now);
  return sha;
}

export function getAttachment(db: Db, sha: string): { mime: string; data: Buffer } | undefined {
  const row = db.prepare('SELECT mime, data FROM playground_attachments WHERE sha256 = ?')
    .get(sha) as { mime: string; data: Uint8Array } | undefined;
  // better-sqlite3 hands back a Buffer, node:sqlite a Uint8Array.
  return row ? { mime: row.mime, data: Buffer.from(row.data) } : undefined;
}

// Bounded SQL IN (...) batches for transcripts with very many distinct
// references; ordinary transcripts fit in one statement.
const ATTACHMENT_SHAS_BATCH_SIZE = 500;

function inChunks<T>(values: T[], size = ATTACHMENT_SHAS_BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < values.length; start += size) batches.push(values.slice(start, start + size));
  return batches;
}

// Validate every reference in a transcript with one lookup instead of one
// SELECT per image on every save.
function existingAttachmentShas(db: Db, shas: Set<string>): Set<string> {
  const found = new Set<string>();
  for (const batch of inChunks([...shas])) {
    const placeholders = batch.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT sha256 FROM playground_attachments WHERE sha256 IN (${placeholders})`,
    ).all(...batch) as { sha256: string }[];
    for (const row of rows) found.add(row.sha256);
  }
  return found;
}

export class AttachmentError extends Error {
  constructor(message: string, readonly status: 400 | 413 = 400) {
    super(message);
  }
}

function attachmentTooLargeError(decodedBytes: number): AttachmentError {
  return new AttachmentError(
    `Image is too large (${Math.round(decodedBytes / 1000)} KB; the limit is ${MAX_ATTACHMENT_BYTES / 1000} KB)`,
    413,
  );
}

interface MessageWithImages {
  images?: string[];
}

/**
 * Move every inline image out of a validated transcript into
 * playground_attachments and return the transcript with references in their
 * place. References the client sends back are kept, after checking they point
 * at a stored image. Throws AttachmentError on anything else: an unknown
 * reference, a malformed or non-image data URI, or an image over the cap.
 * Call inside the same transaction as the row write.
 */
export function externaliseImages<T extends MessageWithImages>(db: Db, messages: T[], now = Date.now()): T[] {
  // Collect every stored reference up front, but only run the batched lookup
  // when the first reference is reached: an invalid/oversized inline image
  // before it must still throw its own error without touching the database
  // (and without validating refs in a different order than the transcript).
  const refShas = new Set<string>();
  for (const message of messages) {
    for (const image of message.images ?? []) {
      const sha = refSha(image);
      if (sha !== null) refShas.add(sha);
    }
  }
  let existing: Set<string> | null = null;
  return messages.map(message => {
    if (!message.images || message.images.length === 0) return message;
    const images = message.images.map(image => {
      const sha = refSha(image);
      if (sha !== null) {
        existing ??= existingAttachmentShas(db, refShas);
        if (!existing.has(sha)) throw new AttachmentError('Unknown image attachment');
        return image;
      }
      const parsed = parseDataUri(image);
      if (!parsed || !(ATTACHMENT_MIME_TYPES as readonly string[]).includes(parsed.mime)) {
        throw new AttachmentError('Images must be PNG, JPEG, WebP or GIF data URIs, or stored attachment references');
      }
      if (parsed.bytes.length > MAX_ATTACHMENT_BYTES) {
        throw attachmentTooLargeError(parsed.bytes.length);
      }
      return toRef(storeAttachment(db, parsed.mime, parsed.bytes, now));
    });
    return { ...message, images };
  });
}

/**
 * Delete stored images no conversation refers to any more. A reference is a
 * fixed 75-character string, so a substring match over the stored JSON is
 * exact. Returns how many rows went. `limit` bounds one sweep batch (the
 * retention cadence loops it under a wall-clock budget); -1 removes all.
 * Not used on the request delete path anymore — deletion only touches the
 * removed transcript's references (#125).
 */
export function deleteOrphanAttachments(db: Db, limit = -1): number {
  const info = db.prepare(`
    DELETE FROM playground_attachments
     WHERE rowid IN (
       SELECT a.rowid FROM playground_attachments a
        WHERE NOT EXISTS (
          SELECT 1 FROM playground_conversations c
           WHERE instr(c.messages_json, '${ATTACHMENT_REF_PREFIX}' || a.sha256) > 0
        )
        LIMIT ?
     )
  `).run(limit);
  return info.changes;
}

/** Collect every stored attachment reference embedded in a serialised transcript. */
function attachmentShasInJson(messagesJson: string): Set<string> {
  const shas = new Set<string>();
  const pattern = /attachment:([0-9a-f]{64})/g;
  for (const match of messagesJson.matchAll(pattern)) shas.add(match[1]);
  return shas;
}

/**
 * Delete blobs that existed in a previous transcript, are gone from the new
 * one, and are not referenced by any remaining conversation. Scoped to the
 * removed candidates so a transcript update does not pay for the full-table
 * orphan sweep. Call after the updated row is written, inside the same
 * transaction.
 */
export function deleteRemovedAttachments(db: Db, previousMessagesJson: string, nextMessagesJson: string): number {
  const previous = attachmentShasInJson(previousMessagesJson);
  if (previous.size === 0) return 0;
  const next = attachmentShasInJson(nextMessagesJson);
  const candidates = [...previous].filter(sha => !next.has(sha));
  if (candidates.length === 0) return 0;

  let deleted = 0;
  for (const batch of inChunks(candidates)) {
    const placeholders = batch.map(() => '?').join(', ');
    const info = db.prepare(`
      DELETE FROM playground_attachments
       WHERE sha256 IN (${placeholders})
         AND NOT EXISTS (
           SELECT 1 FROM playground_conversations c
            WHERE instr(c.messages_json, '${ATTACHMENT_REF_PREFIX}' || playground_attachments.sha256) > 0
         )
    `).run(...batch);
    deleted += info.changes;
  }
  return deleted;
}
