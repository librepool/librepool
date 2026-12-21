import { describe, expect, it, vi } from 'vitest';
import path from 'node:path';

// userData holds the database, config and logs. The FreeLLMAPI app this one was forked from uses
// <appData>/FreeLLMAPI, so sharing that folder would leave two apps writing one database.

const setPath = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ app: { getPath: () => '/app-data', setPath } }));

const { setDataDir } = await import('../config.js');

describe('desktop data folder', () => {
  it("is LibrePool's own, not the one FreeLLMAPI uses", () => {
    setDataDir();
    expect(setPath).toHaveBeenCalledWith(
      'userData',
      path.join('/app-data', 'LibrePool'),
    );
  });
});
