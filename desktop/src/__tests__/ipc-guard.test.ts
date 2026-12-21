import { describe, it, expect, vi } from 'vitest';
import {
  guardIpcHandler,
  isTrustedIpcSender,
  type IpcSenderEvent,
  type IpcTrustContext,
} from '../ipc-guard.js';

function makeContext(): {
  ctx: IpcTrustContext;
  dashboard: { mainFrame: { url: string } };
  popover: { mainFrame: { url: string } };
} {
  const dashboard = { mainFrame: { url: 'http://127.0.0.1:31415/keys' } };
  const popover = {
    mainFrame: { url: 'file:///Applications/LibrePool/renderer/popover.html' },
  };
  const ctx: IpcTrustContext = {
    dashboardOrigin: () => 'http://127.0.0.1:31415',
    popoverFileUrl: 'file:///Applications/LibrePool/renderer/popover.html',
    dashboardWebContents: () => dashboard,
    popoverWebContents: () => popover,
  };
  return { ctx, dashboard, popover };
}

function eventFor(
  sender: { mainFrame: { url: string } },
  senderFrame: { url: string } | null,
): IpcSenderEvent {
  return { sender, senderFrame };
}

describe('desktop privileged IPC sender validation (#128)', () => {
  it('accepts the real dashboard main frame only', () => {
    const { ctx, dashboard } = makeContext();
    const frame = dashboard.mainFrame;
    const ok = eventFor(dashboard, frame);
    expect(isTrustedIpcSender(ok, 'dashboard', ctx)).toBe(true);
    expect(isTrustedIpcSender(ok, 'either', ctx)).toBe(true);
    expect(isTrustedIpcSender(ok, 'popover', ctx)).toBe(false);

    // A subframe inside the dashboard is not the main frame.
    expect(
      isTrustedIpcSender(
        eventFor(dashboard, { url: 'http://127.0.0.1:31415/iframe' }),
        'dashboard',
        ctx,
      ),
    ).toBe(false);
    // Wrong dashboard port/origin.
    const foreign = { url: 'http://127.0.0.1:11434/' };
    expect(
      isTrustedIpcSender(
        eventFor({ mainFrame: foreign }, foreign),
        'dashboard',
        ctx,
      ),
    ).toBe(false);
    // A different webContents on the same URL is still foreign.
    const other = { mainFrame: frame };
    expect(isTrustedIpcSender(eventFor(other, frame), 'dashboard', ctx)).toBe(
      false,
    );
    // Missing frame.
    expect(
      isTrustedIpcSender(eventFor(dashboard, null), 'dashboard', ctx),
    ).toBe(false);
  });

  it('accepts the popover only from its own file main frame', () => {
    const { ctx, popover } = makeContext();
    const frame = popover.mainFrame;
    const ok = eventFor(popover, frame);
    expect(isTrustedIpcSender(ok, 'popover', ctx)).toBe(true);
    expect(isTrustedIpcSender(ok, 'either', ctx)).toBe(true);
    expect(isTrustedIpcSender(ok, 'dashboard', ctx)).toBe(false);

    const otherFile = {
      url: 'file:///Applications/LibrePool/renderer/other.html',
    };
    expect(
      isTrustedIpcSender(
        eventFor({ mainFrame: otherFile }, otherFile),
        'popover',
        ctx,
      ),
    ).toBe(false);
    const subframe = { url: frame.url };
    expect(
      isTrustedIpcSender(
        eventFor({ mainFrame: frame }, subframe),
        'popover',
        ctx,
      ),
    ).toBe(false);
  });

  it('rejects a foreign handler call before running it', () => {
    const { ctx, dashboard } = makeContext();
    const handler = vi.fn(() => 'token');
    const guarded = guardIpcHandler('dashboard', ctx, handler);

    expect(guarded(eventFor(dashboard, dashboard.mainFrame))).toBe('token');

    const attacker = { mainFrame: { url: 'http://127.0.0.1:11434/' } };
    const attackerFrame = attacker.mainFrame;
    expect(() => guarded(eventFor(attacker, attackerFrame))).toThrow(
      /dashboard/i,
    );
    // A cross-origin subframe inside the real dashboard is still refused.
    expect(() =>
      guarded(eventFor(dashboard, { url: 'https://attacker.example/' })),
    ).toThrow(/dashboard/i);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('rejects a popover-only handler invoked by the dashboard', () => {
    const { ctx, dashboard } = makeContext();
    const handler = vi.fn(() => 'secret');
    const guarded = guardIpcHandler('popover', ctx, handler);
    expect(() =>
      guarded(
        eventFor({ mainFrame: dashboard.mainFrame }, dashboard.mainFrame),
      ),
    ).toThrow(/popover/i);
    expect(handler).not.toHaveBeenCalled();
  });
});
