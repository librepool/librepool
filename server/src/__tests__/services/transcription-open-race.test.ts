import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import * as proxy from '../../lib/proxy.js';
import { cartesiaTranscription } from '../../services/media-voice-gateways.js';
import { googleLiveTranscription } from '../../services/media-google-live.js';
import { solariaTranscription } from '../../services/media-solaria.js';
import { runTranscription } from '../../services/media.js';

// #1156: openProviderWebSocket resolves only after `open` has fired, so the
// returned socket never emits `open` again. These fakes model that exactly:
// the event fires before the promise resolves and never a second time.

function wav() {
  const dataBytes = 3200, file = Buffer.alloc(44 + dataBytes);
  file.write('RIFF'); file.writeUInt32LE(file.length - 8, 4); file.write('WAVEfmt ', 8); file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(16000, 24); file.writeUInt32LE(32000, 28);
  file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write('data', 36); file.writeUInt32LE(dataBytes, 40);
  return file;
}
const params = { file: wav(), filename: 'test.wav', responseFormat: 'json' };

/** Dispatches `open` once before resolving, like the real helper. */
function opened<T>(socket: T): () => T {
  return () => {
    (socket as unknown as EventTarget).dispatchEvent(new Event('open'));
    return socket as T;
  };
}

class RimeSocket extends EventTarget {
  bufferedAmount = 0; sent: Record<string, unknown>[] = []; close = vi.fn();
  send(body: string) {
    const message = JSON.parse(body); this.sent.push(message);
    if (message.start) queueMicrotask(() => this.emit({ started: { requestId: 'test' } }));
    if (message.end) queueMicrotask(() => this.emit({ done: { text: 'Hello', language: { tag: 'en' } } }));
  }
  emit(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
}

class Ink2Socket extends EventTarget {
  bufferedAmount = 0; sent: (string | Buffer)[] = []; close = vi.fn();
  send(data: string | Buffer) {
    this.sent.push(data);
    if (data === 'finalize') queueMicrotask(() => {
      this.emit({ type: 'transcript', text: 'Hello', is_final: true }); this.emit({ type: 'flush_done' });
    });
    if (data === 'close') queueMicrotask(() => this.emit({ type: 'done' }));
  }
  emit(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
}

class GoogleSocket extends EventTarget {
  binaryType = 'blob'; sent: Record<string, any>[] = []; close = vi.fn();
  send(raw: string) {
    const m = JSON.parse(raw); this.sent.push(m);
    if (m.setup) queueMicrotask(() => this.frame({ setupComplete: {} }));
    if (m.realtimeInput?.activityEnd) queueMicrotask(() =>
      this.frame({ serverContent: { inputTranscription: { text: 'verified' }, generationComplete: true } }));
  }
  frame(m: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(m) })); }
}

class SolariaSocket extends EventTarget {
  bufferedAmount = 0; close = vi.fn();
  send = vi.fn((frame: unknown) => {
    if (typeof frame !== 'string') return;
    expect(JSON.parse(frame)).toEqual({ type: 'stop_recording' });
    queueMicrotask(() => {
      this.frame({ type: 'transcript', data: { is_final: true, utterance: { text: 'Hello' } } });
      this.frame({ type: 'post_session_end' });
    });
  });
  frame(m: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(m) })); }
}

describe('transcription adapters start the protocol on an already-open socket (#1156)', () => {
  let keyId: number;
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64); initDb(':memory:');
    const e = encrypt('test-rime-key');
    keyId = Number(getDb().prepare("INSERT INTO api_keys (platform,label,encrypted_key,iv,auth_tag,status,enabled) VALUES ('rime','test',?,?,?,'unknown',1)").run(e.encrypted, e.iv, e.authTag).lastInsertRowid);
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled) VALUES ('rime','rime-stt','rime-stt','transcription',1,1)").run();
  });
  afterEach(() => { vi.restoreAllMocks(); getDb().close(); });

  it('sends Rime the start frame without waiting for a second open event', async () => {
    const socket = new RimeSocket();
    vi.spyOn(proxy, 'openProviderWebSocket').mockImplementation(async () => opened(socket)());
    await expect(runTranscription('rime-stt', params)).resolves.toMatchObject({ platform: 'rime', text: 'Hello', language: 'en' });
    expect(socket.sent[0]).toEqual({ start: { language: 'en', outputContract: 'STREAMING_OUTPUT_CONTRACT_APPEND_FRAGMENTS' } });
    expect(socket.sent.at(-1)).toEqual({ end: {} });
  });

  it('starts the Cartesia Ink 2 upload without waiting for a second open event', async () => {
    const socket = new Ink2Socket();
    vi.spyOn(proxy, 'openProviderWebSocket').mockImplementation(async () => opened(socket)());
    await expect(cartesiaTranscription('ink-2', 'key', params)).resolves.toEqual({ text: 'Hello', language: 'en', duration: 0.1 });
    expect(socket.sent).toEqual([wav().subarray(44), 'finalize', 'close']);
  });

  it('sends the Google Live setup frame without waiting for a second open event', async () => {
    const socket = new GoogleSocket();
    vi.spyOn(proxy, 'openProviderWebSocket').mockImplementation(async () => opened(socket)());
    await expect(googleLiveTranscription('test', params)).resolves.toMatchObject({ text: 'verified' });
    expect(socket.sent[0].setup.realtimeInputConfig.automaticActivityDetection.disabled).toBe(true);
    expect(socket.sent[1].realtimeInput).toHaveProperty('activityStart');
  });

  it('starts the Solaria upload without waiting for a second open event', async () => {
    const host = 'oai.endpoints.kepler.ai.cloud.ovh.net';
    vi.spyOn(proxy, 'proxyFetch').mockResolvedValue(Response.json({ id: 'id', url: 'wss://' + host + '/session/test' }));
    const socket = new SolariaSocket();
    vi.spyOn(proxy, 'openProviderWebSocket').mockImplementation(async () => opened(socket)());
    await expect(solariaTranscription(params)).resolves.toMatchObject({ text: 'Hello', language: 'en' });
    expect(socket.send.mock.calls[0][0]).toEqual(Buffer.alloc(320));
    expect(socket.send.mock.calls.at(-1)?.[0]).toEqual(JSON.stringify({ type: 'stop_recording' }));
    expect(socket.close).toHaveBeenCalled();
    expect(keyId).toBeGreaterThan(0);
  });
});
