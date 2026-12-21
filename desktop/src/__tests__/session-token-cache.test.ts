import { describe, expect, it } from 'vitest';
import { resolveSessionToken } from '../session-token.js';

// #151: the desktop shell already mints one dashboard session at boot for the
// hidden machine account. The `librepool:session-token` IPC handler used to
// call ensureSessionToken() unconditionally, so every additional window added
// another permanent sessions row. It must reuse the cached token while held.
describe('desktop IPC session token cache (#151)', () => {
  it('reuses the token already held instead of minting a second session', () => {
    let createSessionCalls = 0;
    const mint = () => `session-${++createSessionCalls}`;
    let sessionToken = '';

    sessionToken = resolveSessionToken(sessionToken, mint);
    expect(sessionToken).toBe('session-1');

    // Second IPC call: same token, no new session minted.
    sessionToken = resolveSessionToken(sessionToken, mint);
    expect(sessionToken).toBe('session-1');
    expect(createSessionCalls).toBe(1);
  });

  it('mints only when no token is held yet', () => {
    let createSessionCalls = 0;
    const mint = () => `session-${++createSessionCalls}`;
    expect(resolveSessionToken('', mint)).toBe('session-1');
    expect(resolveSessionToken(null, mint)).toBe('session-2');
    expect(createSessionCalls).toBe(2);
  });
});
