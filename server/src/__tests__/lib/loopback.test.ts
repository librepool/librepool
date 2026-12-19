import { describe, it, expect } from 'vitest';
import { isLoopbackAddress, forwardedPeerAddress, isLoopbackRequest } from '../../lib/loopback.js';

// Locality (#1884): the socket peer decides, and the RIGHT-most forwarded hop
// (the one the nearest proxy appended) can withdraw it, never grant it.
const req = (remoteAddress: string, forwarded?: string) => ({
  socket: { remoteAddress },
  headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded },
});

const proxied = (remoteAddress: string, headers: Record<string, string>) => ({
  socket: { remoteAddress },
  headers,
});

describe('isLoopbackAddress', () => {
  it.each(['127.0.0.1', '127.1.2.3', '127.255.255.255', '::1', '::ffff:127.0.0.1', ' 127.0.0.1 '])('accepts %s', a => {
    expect(isLoopbackAddress(a)).toBe(true);
  });
  it.each(['127.999.0.1', '127.0.0.256', '127.0.0', '128.0.0.1', '10.0.0.1', '::2', '', '127.0.0.1:8080', 'localhost'])('rejects %s', a => {
    expect(isLoopbackAddress(a)).toBe(false);
  });
});

describe('forwardedPeerAddress', () => {
  it('returns the right-most non-empty hop', () => {
    expect(forwardedPeerAddress('127.0.0.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(forwardedPeerAddress(', 203.0.113.9')).toBe('203.0.113.9');
    expect(forwardedPeerAddress(['127.0.0.1', '198.51.100.7'])).toBe('198.51.100.7');
    expect(forwardedPeerAddress(undefined)).toBe('');
    expect(forwardedPeerAddress(' , ')).toBe('');
  });
});

describe('isLoopbackRequest', () => {
  it('is local for a loopback socket with no forwarded hop', () => {
    expect(isLoopbackRequest(req('127.0.0.1'))).toBe(true);
    expect(isLoopbackRequest(req('::ffff:127.0.0.1'))).toBe(true);
  });
  it('is local when the proxy itself saw a loopback client', () => {
    expect(isLoopbackRequest(req('127.0.0.1', '127.0.0.1'))).toBe(true);
    expect(isLoopbackRequest(req('127.0.0.1', '203.0.113.9, 127.0.0.1'))).toBe(true);
  });
  it('is not local when a caller prepends 127.0.0.1 through an appending proxy', () => {
    expect(isLoopbackRequest(req('127.0.0.1', '127.0.0.1, 203.0.113.9'))).toBe(false);
  });
  it('is not local for an empty first hop', () => {
    expect(isLoopbackRequest(req('127.0.0.1', ',203.0.113.9'))).toBe(false);
  });
  it('never grants locality to a remote socket', () => {
    expect(isLoopbackRequest(req('192.168.1.42', '127.0.0.1'))).toBe(false);
  });

  // #656: nginx commonly forwards only `X-Real-IP`, and RFC 7239 proxies may
  // send only `Forwarded`. Both name the client just as X-Forwarded-For does,
  // so a non-loopback value withdraws locality and a loopback one cannot grant
  // it. A Forwarded header is read from its right-most for= hop, the one the
  // nearest proxy appended.
  it('is not local when X-Real-IP names a remote client', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': '203.0.113.9' }))).toBe(false);
  });
  it('is local when X-Real-IP names a loopback client', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': '127.0.0.1' }))).toBe(true);
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': '::1' }))).toBe(true);
  });
  it('treats an unreadable X-Real-IP as remote', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': '127.0.0.1:8080' }))).toBe(false);
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': 'unknown' }))).toBe(false);
  });
  it('is not local when Forwarded names a remote client', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=203.0.113.9' }))).toBe(false);
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for="[2001:db8::1]:4711"' }))).toBe(false);
  });
  it('is local when Forwarded names a loopback client', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=127.0.0.1' }))).toBe(true);
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for="[::1]:4711"' }))).toBe(true);
  });
  it('reads the right-most Forwarded for= hop', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=203.0.113.9, for=127.0.0.1' }))).toBe(true);
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=127.0.0.1, for=203.0.113.9' }))).toBe(false);
  });
  it('treats Forwarded without a readable for= as remote', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'proto=https' }))).toBe(false);
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=unknown' }))).toBe(false);
  });
  it('reads only the nearest Forwarded hop and ignores quoted for= text', () => {
    // The nearest hop lacks a for=, so a caller-supplied earlier hop cannot
    // make the request local.
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=127.0.0.1, proto=https' }))).toBe(false);
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=127.0.0.1, by="for=127.0.0.1"' }))).toBe(false);
    expect(isLoopbackRequest(proxied('127.0.0.1', { forwarded: 'for=127.0.0.1;by="for=203.0.113.9"' }))).toBe(true);
  });
  it('withdraws locality when any client-naming header is remote', () => {
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': '203.0.113.9', forwarded: 'for=127.0.0.1' }))).toBe(false);
    expect(isLoopbackRequest(proxied('127.0.0.1', { 'x-real-ip': '127.0.0.1', forwarded: 'for=203.0.113.9' }))).toBe(false);
  });
  it('never grants locality to a remote socket through X-Real-IP or Forwarded', () => {
    expect(isLoopbackRequest(proxied('192.168.1.42', { 'x-real-ip': '127.0.0.1' }))).toBe(false);
    expect(isLoopbackRequest(proxied('192.168.1.42', { forwarded: 'for=127.0.0.1' }))).toBe(false);
  });
});
