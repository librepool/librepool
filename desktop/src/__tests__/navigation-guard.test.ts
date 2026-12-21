import { describe, it, expect } from 'vitest';
import {
  isAllowedInWindowUrl,
  isDashboardLocation,
  isPopoverLocation,
  externalUrlFor,
} from '../navigation.js';

const PORT = 31415;
const policy = {
  dashboardOrigin: `http://127.0.0.1:${PORT}`,
  popoverFileUrl: 'file:///Applications/LibrePool/renderer/popover.html',
};

describe('desktop in-window navigation policy (#128)', () => {
  it('allows only the exact dashboard origin and popover file', () => {
    expect(isAllowedInWindowUrl(`http://127.0.0.1:${PORT}/`, policy)).toBe(
      true,
    );
    expect(
      isAllowedInWindowUrl(`http://127.0.0.1:${PORT}/keys?tab=1#top`, policy),
    ).toBe(true);
    // URL parsing lowercases scheme/host and canonicalizes a trailing-dot
    // loopback FQDN to the same origin, so both are the same local page.
    expect(
      isAllowedInWindowUrl(`HTTP://127.0.0.1:${PORT}/settings`, policy),
    ).toBe(true);
    expect(
      isAllowedInWindowUrl(`http://127.0.0.1.:${PORT}/settings`, policy),
    ).toBe(true);
    expect(isAllowedInWindowUrl(policy.popoverFileUrl, policy)).toBe(true);
  });

  it('denies every other local port, scheme and host spelling', () => {
    const denied = [
      'http://127.0.0.1:11434/',
      'http://127.0.0.1:5173/',
      `http://127.0.0.1:${PORT + 1}/`,
      `https://127.0.0.1:${PORT}/`,
      `http://localhost:${PORT}/`,
      'http://127.0.0.1:1@evil.example/',
      'http://127.0.0.1:1.evil.example/',
      'http://127.0.0.1/',
      'https://attacker.example/',
      'javascript:alert(1)',
      'data:text/html,<h1>x</h1>',
      'file:///Applications/LibrePool/renderer/other.html',
      'file:///etc/passwd',
      `${policy.popoverFileUrl}?x=1`,
    ];
    for (const url of denied) {
      expect(isAllowedInWindowUrl(url, policy), url).toBe(false);
    }
  });

  it('matches dashboard locations by origin and popover only by its own file', () => {
    expect(
      isDashboardLocation(
        `http://127.0.0.1:${PORT}/keys`,
        policy.dashboardOrigin,
      ),
    ).toBe(true);
    expect(
      isDashboardLocation('http://127.0.0.1:11434/', policy.dashboardOrigin),
    ).toBe(false);
    expect(
      isPopoverLocation(policy.popoverFileUrl, policy.popoverFileUrl),
    ).toBe(true);
    expect(
      isPopoverLocation(policy.popoverFileUrl, 'file:///tmp/other.html'),
    ).toBe(false);
    expect(
      isPopoverLocation(`http://127.0.0.1:${PORT}/`, policy.popoverFileUrl),
    ).toBe(false);
  });

  it('only hands non-allowed http(s) URLs to the system browser', () => {
    expect(externalUrlFor(`http://127.0.0.1:${PORT}/keys`, policy)).toBeNull();
    expect(externalUrlFor('https://example.com/docs', policy)).toBe(
      'https://example.com/docs',
    );
    expect(externalUrlFor('http://127.0.0.1:11434/api', policy)).toBe(
      'http://127.0.0.1:11434/api',
    );
    expect(externalUrlFor('javascript:alert(1)', policy)).toBeNull();
    expect(externalUrlFor('file:///etc/passwd', policy)).toBeNull();
  });
});
