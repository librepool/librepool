import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runRerank } from '../../services/rerank.js';
import { runSpeech, runTranscription } from '../../services/media.js';
import { stubPublicDns } from '../helpers/dns.js';

// Fake relay hosts must resolve to a public address the URL guard allows (#1875).
beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns();
  stubPublicDns('93.184.216.34');
});

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

function addCustomKey(baseUrl: string, raw: string): number {
  const { encrypted, iv, authTag } = encrypt(raw);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', 'test', ?, ?, ?, 'healthy', 1, ?)
  `).run(encrypted, iv, authTag, baseUrl);
  return Number(row.lastInsertRowid);
}

function addCustomMedia(modelId: string, modality: 'audio' | 'transcription', priority: number, keyId: number) {
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
    VALUES ('custom', ?, ?, ?, ?, 1, '', ?)
  `).run(modelId, modelId, modality, priority, keyId);
}

function seedEmbeddings() {
  const a = addCustomKey('https://embed-a.example/v1', 'embed-a-key');
  const b = addCustomKey('https://embed-b.example/v1', 'embed-b-key');
  const insert = getDb().prepare(`
    INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES ('disconnect-embed', 'custom', ?, ?, 2, ?, 1, '', ?)
  `);
  insert.run('embed-a', 'Embed A', 1, a);
  insert.run('embed-b', 'Embed B', 2, b);
}

function seedRerank() {
  addCustomKey('https://rerank-a.example/v1', 'rerank-a-key');
  addCustomKey('https://rerank-b.example/v1', 'rerank-b-key');
}

function seedSpeech() {
  const a = addCustomKey('https://speech-a.example/v1', 'speech-a-key');
  const b = addCustomKey('https://speech-b.example/v1', 'speech-b-key');
  addCustomMedia('tts-a', 'audio', 1, a);
  addCustomMedia('tts-b', 'audio', 2, b);
}

function seedTranscription() {
  const a = addCustomKey('https://stt-a.example/v1', 'stt-a-key');
  const b = addCustomKey('https://stt-b.example/v1', 'stt-b-key');
  addCustomMedia('stt-a', 'transcription', 1, a);
  addCustomMedia('stt-b', 'transcription', 2, b);
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A fetch mock whose first request hangs until the client's controller aborts,
 *  recording the signal the upstream fetch actually received. */
function pendingFetch(controller: AbortController) {
  let upstreamSignal: AbortSignal | undefined;
  const fetchMock = vi.fn((_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    upstreamSignal = init?.signal ?? undefined;
    const rejectAborted = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    if (controller.signal.aborted) rejectAborted();
    else controller.signal.addEventListener('abort', rejectAborted, { once: true });
  }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { fetchMock, upstream: () => upstreamSignal };
}

type Starter = (signal: AbortSignal) => Promise<unknown>;

async function expectAbortStopsFailover(start: Starter) {
  const controller = new AbortController();
  const { fetchMock, upstream } = pendingFetch(controller);
  const work = start(controller.signal);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  controller.abort();
  await expect(work).rejects.toMatchObject({ status: 499 });
  // The second provider/key is never attempted.
  expect(fetchMock).toHaveBeenCalledTimes(1);
  // The in-flight upstream request was aborted too, not left to time out.
  expect(upstream()?.aborted).toBe(true);
}

async function expectAbortedSignalSkipsFetch(start: Starter) {
  const controller = new AbortController();
  controller.abort();
  const fetchMock = vi.fn(async () => new Response('unexpected', { status: 500 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  await expect(start(controller.signal)).rejects.toMatchObject({ status: 499 });
  expect(fetchMock).not.toHaveBeenCalled();
}

describe('non-chat client disconnect (#206)', () => {
  describe('embeddings', () => {
    const start: Starter = (signal) => {
      seedEmbeddings();
      return runEmbeddings('disconnect-embed', ['hello'], undefined, undefined, signal);
    };

    it('aborts the upstream request and skips failover when the client disconnects', async () => {
      await expectAbortStopsFailover(start);
    });

    it('skips upstream calls when the client signal is already aborted', async () => {
      await expectAbortedSignalSkipsFetch(start);
    });

    it('serves a normal request to completion', async () => {
      seedEmbeddings();
      const fetchMock = vi.fn(async () => jsonResponse({
        data: [{ index: 0, embedding: [0.1, 0.2] }],
        usage: { prompt_tokens: 1 },
      }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const controller = new AbortController();
      await expect(runEmbeddings('disconnect-embed', ['hello'], undefined, undefined, controller.signal))
        .resolves.toMatchObject({ dimensions: 2, vectors: [[0.1, 0.2]] });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('rerank', () => {
    const start: Starter = (signal) => {
      seedRerank();
      return runRerank(undefined, 'query', ['doc'], 1, signal);
    };

    it('aborts the upstream request and skips failover when the client disconnects', async () => {
      await expectAbortStopsFailover(start);
    });

    it('skips upstream calls when the client signal is already aborted', async () => {
      await expectAbortedSignalSkipsFetch(start);
    });

    it('serves a normal request to completion', async () => {
      seedRerank();
      const fetchMock = vi.fn(async () => jsonResponse({ results: [{ index: 0, relevance_score: 0.9 }] }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const controller = new AbortController();
      await expect(runRerank(undefined, 'query', ['doc'], 1, controller.signal))
        .resolves.toMatchObject({ platform: 'custom', results: [{ index: 0, relevanceScore: 0.9, document: 'doc' }] });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('speech', () => {
    const start: Starter = (signal) => {
      seedSpeech();
      return runSpeech('auto', { input: 'hello' }, signal);
    };

    it('aborts the upstream request and skips failover when the client disconnects', async () => {
      await expectAbortStopsFailover(start);
    });

    it('skips upstream calls when the client signal is already aborted', async () => {
      await expectAbortedSignalSkipsFetch(start);
    });

    it('serves a normal request to completion', async () => {
      seedSpeech();
      const fetchMock = vi.fn(async () => new Response(Buffer.from('MP3DATA'), {
        status: 200, headers: { 'content-type': 'audio/mpeg' },
      }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const controller = new AbortController();
      await expect(runSpeech('auto', { input: 'hello' }, controller.signal))
        .resolves.toMatchObject({ platform: 'custom', audio: Buffer.from('MP3DATA'), contentType: 'audio/mpeg' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('transcription', () => {
    const params = { file: Buffer.from('RIFFfake'), filename: 'a.wav', responseFormat: 'json' };
    const start: Starter = (signal) => {
      seedTranscription();
      return runTranscription('whisper-1', params, signal);
    };

    it('aborts the upstream request and skips failover when the client disconnects', async () => {
      await expectAbortStopsFailover(start);
    });

    it('skips upstream calls when the client signal is already aborted', async () => {
      await expectAbortedSignalSkipsFetch(start);
    });

    it('serves a normal request to completion', async () => {
      seedTranscription();
      const fetchMock = vi.fn(async () => jsonResponse({ text: 'transcribed' }));
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      const controller = new AbortController();
      await expect(runTranscription('whisper-1', params, controller.signal))
        .resolves.toMatchObject({ platform: 'custom', text: 'transcribed' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
