import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import { errorHandler } from '../../middleware/errorHandler.js';

async function triggerError(message: string, status: number) {
  const app = express();
  app.get('/boom', () => {
    const err = new Error(message);
    (err as any).status = status;
    throw err;
  });
  app.use(errorHandler);

  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}/boom`);
  const json = await res.json();
  server.close();
  return { status: res.status, body: json };
}

describe('Error handler — production mode', () => {
  const orig = process.env.NODE_ENV;

  beforeAll(() => {
    process.env.NODE_ENV = 'production';
  });

  afterAll(() => {
    process.env.NODE_ENV = orig;
  });

  it('hides internal error details on 5xx in production', async () => {
    const { status, body } = await triggerError('S3 bucket credentials leaked', 500);
    expect(status).toBe(500);
    expect(body.error.message).toBe('Internal server error');
    expect(body.error.message).not.toContain('S3');
  });

  it('still reports validation-style messages for 4xx errors', async () => {
    const { status, body } = await triggerError('Missing required field: model', 400);
    expect(status).toBe(400);
    expect(body.error.message).toBe('Missing required field: model');
  });
});

describe('Error handler — blank or unset NODE_ENV (#114)', () => {
  const orig = process.env.NODE_ENV;

  afterAll(() => {
    if (orig === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = orig;
  });

  it('hides internal details when NODE_ENV is blank (librepool start)', async () => {
    process.env.NODE_ENV = '';
    const { status, body } = await triggerError('SQLITE_ERROR: /tmp/librepool.db secret', 500);
    expect(status).toBe(500);
    expect(body.error.message).toBe('Internal server error');
    expect(body.error.message).not.toContain('SQLITE');
  });

  it('hides internal details when NODE_ENV is unset (desktop)', async () => {
    delete process.env.NODE_ENV;
    const { status, body } = await triggerError('ENOENT: /Users/someone/Library/secret', 500);
    expect(status).toBe(500);
    expect(body.error.message).toBe('Internal server error');
    expect(body.error.message).not.toContain('ENOENT');
  });

  it('still shows the raw message when NODE_ENV is explicitly development', async () => {
    process.env.NODE_ENV = 'development';
    const { status, body } = await triggerError('dev diagnostic detail', 500);
    expect(status).toBe(500);
    expect(body.error.message).toBe('dev diagnostic detail');
  });
});
