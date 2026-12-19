// Whether a request reached us from this machine.
//
// The socket peer address is the only value a caller cannot set, so that is what
// decides locality. A forwarded hop can never grant it, but it can withdraw it: the
// deployment this project documents puts a reverse proxy on the same host, which
// makes every request look local at the socket.
//
// X-Forwarded-For is a list that each proxy APPENDS to, so the RIGHT-most hop is the
// one the nearest proxy saw, while everything to its left arrived in the request and
// is caller-controlled. Reading the left-most hop (as this code used to) let a remote
// client send `X-Forwarded-For: 127.0.0.1` through an appending proxy and be treated
// as local.
//
// X-Real-IP and RFC 7239 Forwarded name the same client, and a same-host proxy may
// forward only one of the three (nginx commonly sets just X-Real-IP). They withdraw
// locality by the same rule: a non-loopback X-Real-IP, or a Forwarded whose nearest
// proxy's `for=` hop (the right-most one) is non-loopback or unreadable, or that has
// no `for=` at all.

export const isLoopbackAddress = (value: string | undefined): boolean => {
  let address = (value ?? '').trim();
  // Node reports IPv4 loopback over a dual-stack socket as "::ffff:127.0.0.1".
  if (address.startsWith('::ffff:')) address = address.slice(7);
  if (address === '::1') return true;
  // Only a real 127.0.0.0/8 address: four decimal octets, each 0-255.
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  return octets !== null && octets.slice(1).every(octet => Number(octet) <= 255);
};

export const headerText = (value: string | string[] | undefined): string =>
  Array.isArray(value) ? value.join(',') : (value ?? '');

export const unbracket = (value: string): string => {
  const v = value.trim();
  return v.startsWith('[') && v.endsWith(']') ? v.slice(1, -1) : v;
};

// The hop appended by the nearest proxy, or '' when the header carries no hop.
export const forwardedPeerAddress = (
  header: string | string[] | undefined,
): string => {
  const hops = headerText(header)
    .split(',')
    .map((hop) => hop.trim())
    .filter((hop) => hop.length > 0);
  return hops.length > 0 ? hops[hops.length - 1] : '';
};

// A Forwarded for= value reduced to its host: `for="[::1]:4711"` -> `::1`,
// `for=203.0.113.9:4711` -> `203.0.113.9`.
const forwardedHopHost = (value: string): string => {
  const v = value.trim();
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    return end === -1 ? v : v.slice(1, end);
  }
  return v.split(':').length === 2 ? v.split(':')[0] : v;
};

// Split a header value on `delimiter` outside quoted strings, so a quoted
// parameter value can contain commas or semicolons without creating a hop.
function splitOutsideQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  let escaped = false;
  for (const ch of value) {
    if (escaped) { current += ch; escaped = false; continue; }
    if (quoted && ch === '\\') { current += ch; escaped = true; continue; }
    if (ch === '"') { quoted = !quoted; current += ch; continue; }
    if (ch === delimiter && !quoted) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  parts.push(current);
  return parts;
}

// RFC 7239 Forwarded hops, in header order. Null when the header is absent or
// empty; an empty list when it is present but carries no hop.
export const forwardedHops = (
  header: string | string[] | undefined,
): string[] | null => {
  const text = headerText(header).trim();
  if (text === '') return null;
  return splitOutsideQuotes(text, ',').map((hop) => hop.trim()).filter((hop) => hop.length > 0);
};

// The `for=` hosts named by one Forwarded hop, with any port removed. Parameters
// are parsed outside quotes so `by="for=127.0.0.1"` is not mistaken for a `for=`.
export const forwardedHopForHosts = (hop: string): string[] => {
  const hosts: string[] = [];
  for (const part of splitOutsideQuotes(hop, ';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim().toLowerCase() !== 'for') continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"')) {
      let unquoted = '';
      for (let i = 1; i < value.length; i++) {
        const ch = value[i];
        if (ch === '\\' && i + 1 < value.length) { unquoted += value[++i]; continue; }
        if (ch === '"') break;
        unquoted += ch;
      }
      value = unquoted;
    }
    hosts.push(forwardedHopHost(value));
  }
  return hosts;
};

// The client addresses named by the RIGHT-MOST RFC 7239 Forwarded hop, in
// header order and with any port removed. Null when the header is absent or
// empty; an empty list when the nearest hop carries no readable `for=`.
export const forwardedForHosts = (
  header: string | string[] | undefined,
): string[] | null => {
  const hops = forwardedHops(header);
  if (hops === null) return null;
  if (hops.length === 0) return [];
  return forwardedHopForHosts(hops[hops.length - 1]);
};

export const isLoopbackRequest = (req: {
  socket?: { remoteAddress?: string };
  headers: Record<string, string | string[] | undefined>;
}): boolean => {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;

  const forwarded = forwardedPeerAddress(req.headers['x-forwarded-for']);
  // No hop at all: the socket was the client. With a hop, only the proxy's own
  // observation counts, and anything that is not loopback (including a value this
  // module cannot parse, such as an address carrying a port) is refused.
  if (forwarded !== '' && !isLoopbackAddress(forwarded)) return false;

  const realIp = headerText(req.headers['x-real-ip']).trim();
  if (realIp !== '' && !isLoopbackAddress(unbracket(realIp))) return false;

  const forwardedHosts = forwardedForHosts(req.headers['forwarded']);
  if (forwardedHosts !== null) {
    if (forwardedHosts.length === 0) return false;
    if (!isLoopbackAddress(forwardedHosts[forwardedHosts.length - 1])) return false;
  }

  return true;
};
