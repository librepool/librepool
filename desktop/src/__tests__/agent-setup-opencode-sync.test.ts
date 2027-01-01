// #486: OpenCode 2.4+ reads its stored credential from opencode.db before the
// generated files. A failed/unavailable database update must be carried back to
// the dashboard so Connect cannot report a silent Saved with the old key still
// in use, while a clean sync still reports plain ok.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenSqlite } from '../../../cli/src/opencode-credential.js';

const { handlers } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
}));

const opener = vi.hoisted(() => ({ current: null as OpenSqlite | null }));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: any[]) => Promise<any>) => {
      handlers.set(channel, fn);
    },
  },
}));

vi.mock('../../../cli/src/opencode-credential.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../cli/src/opencode-credential.js')
    >();
  return { ...actual, nodeSqliteOpener: vi.fn(async () => opener.current) };
});

import { registerAgentSetup } from '../agent-setup.js';

const PORT = 47831;
const ORIGIN = `http://127.0.0.1:${PORT}`;

let sender: { mainFrame: { url: string } };
let event: {
  senderFrame: { url: string };
  sender: { mainFrame: { url: string } };
};

function connect(): Promise<any> {
  const handler = handlers.get('librepool:agent-connect');
  expect(handler).toBeDefined();
  return handler!(event, 'opencode');
}

const hostPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value, configurable: true });

describe('desktop OpenCode connect credential sync (#486)', () => {
  let home: string;
  let dbPath: string;
  let originalConfig: string | undefined;
  let originalData: string | undefined;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    setPlatform('darwin');
    handlers.clear();
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sync-'));
    dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    originalConfig = process.env.XDG_CONFIG_HOME;
    originalData = process.env.XDG_DATA_HOME;
    process.env.XDG_CONFIG_HOME = path.join(home, '.config');
    process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
    const frame = { url: ORIGIN + '/agents' };
    sender = { mainFrame: frame };
    event = { senderFrame: frame, sender };
    const dashboard = { webContents: sender };
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [{ id: 'auto' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    registerAgentSetup({
      port: () => PORT,
      key: () => 'librepool-new-key',
      dashboard: () => dashboard as never,
      home,
    });
  });

  afterEach(() => {
    setPlatform(hostPlatform);
    fetchSpy.mockRestore();
    if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfig;
    if (originalData === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = originalData;
    opener.current = null;
    vi.clearAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function seedDatabase(): void {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(
      'CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT NOT NULL, label TEXT, value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)',
    );
    db.prepare(
      "INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES ('c1', 'librepool', 'API key', ?, 1, 1, 1)",
    ).run(JSON.stringify({ type: 'key', key: 'fla_stale' }));
    db.close();
  }

  it('carries a warning when the SQLite driver is unavailable', async () => {
    seedDatabase();
    opener.current = null;
    const result = await connect();
    expect(result.ok).toBe(true);
    expect(result.credentialSync).toMatchObject({ status: 'unavailable' });
    expect(result.credentialSync.note).toContain('Node.js 22.13');
  });

  it('carries a warning when updating the stored credential fails', async () => {
    seedDatabase();
    opener.current = () => {
      throw new Error('database is locked');
    };
    const result = await connect();
    expect(result.ok).toBe(true);
    expect(result.credentialSync).toMatchObject({ status: 'failed' });
    expect(result.credentialSync.note).toContain(
      'Could not update the key stored in OpenCode',
    );
  });

  it('reports plain ok with no warning when the stored credential is updated', async () => {
    seedDatabase();
    opener.current = (file: string) => {
      return new DatabaseSync(file) as unknown as ReturnType<OpenSqlite>;
    };
    const result = await connect();
    expect(result.ok).toBe(true);
    expect(result.credentialSync).toBeUndefined();
    const db = new DatabaseSync(dbPath);
    const row = db
      .prepare("SELECT value FROM credential WHERE id = 'c1'")
      .all()[0] as { value: string };
    db.close();
    expect(JSON.parse(row.value)).toEqual({
      type: 'key',
      key: 'librepool-new-key',
    });
  });
});
