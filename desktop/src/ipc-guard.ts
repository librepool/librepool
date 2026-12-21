import { isDashboardLocation, isPopoverLocation } from './navigation.js';

/** Which window a privileged IPC endpoint belongs to. `either` is only for
 *  handlers both the dashboard and the popover preloads legitimately call. */
export type IpcTrust = 'dashboard' | 'popover' | 'either';

/** Structural subset of Electron's IpcMainEvent / IpcMainInvokeEvent used by
 *  the guard, so it can be tested without Electron. */
export interface IpcSenderEvent {
  sender: unknown;
  senderFrame?: { url?: unknown } | null;
}

export interface IpcTrustContext {
  dashboardOrigin(): string;
  popoverFileUrl: string;
  dashboardWebContents(): unknown;
  popoverWebContents(): unknown;
}

function mainFrameUrl(event: IpcSenderEvent): string | null {
  const sender = event.sender as { mainFrame?: unknown } | null | undefined;
  const frame = event.senderFrame as { url?: unknown } | null | undefined;
  if (!sender || !frame) return null;
  let isMainFrame = false;
  try {
    isMainFrame = 'mainFrame' in sender && sender.mainFrame === frame;
  } catch {
    return null;
  }
  if (!isMainFrame) return null;
  return typeof frame.url === 'string' ? frame.url : null;
}

function trustedForDashboard(
  event: IpcSenderEvent,
  ctx: IpcTrustContext,
): boolean {
  if (event.sender !== ctx.dashboardWebContents()) return false;
  const url = mainFrameUrl(event);
  if (!url) return false;
  return isDashboardLocation(url, ctx.dashboardOrigin());
}

function trustedForPopover(
  event: IpcSenderEvent,
  ctx: IpcTrustContext,
): boolean {
  if (event.sender !== ctx.popoverWebContents()) return false;
  const url = mainFrameUrl(event);
  if (!url) return false;
  return isPopoverLocation(url, ctx.popoverFileUrl);
}

export function isTrustedIpcSender(
  event: IpcSenderEvent,
  trust: IpcTrust,
  ctx: IpcTrustContext,
): boolean {
  if (!event || typeof event !== 'object') return false;
  if (trust === 'dashboard') return trustedForDashboard(event, ctx);
  if (trust === 'popover') return trustedForPopover(event, ctx);
  return trustedForDashboard(event, ctx) || trustedForPopover(event, ctx);
}

/** Wrap an ipcMain.handle callback so it refuses any sender other than the
 *  expected window's main frame on the expected origin/file URL. */
export function guardIpcHandler<TArgs extends unknown[], TResult>(
  trust: IpcTrust,
  ctx: IpcTrustContext,
  handler: (event: IpcSenderEvent, ...args: TArgs) => TResult,
): (event: IpcSenderEvent, ...args: TArgs) => TResult {
  return (event, ...args) => {
    if (!isTrustedIpcSender(event, trust, ctx)) {
      const expected = trust === 'either' ? 'dashboard or popover' : trust;
      throw new Error(`Blocked IPC from an untrusted ${expected} sender.`);
    }
    return handler(event, ...args);
  };
}
