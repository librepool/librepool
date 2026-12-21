export const API_BASE = import.meta.env.BASE_URL.replace(/\/$/, '');
const BASE = API_BASE;
const TOKEN_KEY = 'librepool_dashboard_token';

// Dashboard session token (#35). Stored in localStorage; sent as a Bearer on
// every /api request and cleared on a 401.
export function getToken(): string | null {
  try { return localStorage.getItem(TOKEN_KEY); } catch { return null; }
}
export function setToken(token: string): void {
  try { localStorage.setItem(TOKEN_KEY, token); } catch { /* ignore */ }
}
export function clearToken(): void {
  try { localStorage.removeItem(TOKEN_KEY); } catch { /* ignore */ }
}

export const UNAUTHORIZED_EVENT = 'librepool:unauthorized';

// Error thrown by apiFetch on a non-2xx response. Carries the HTTP status and
// the server's machine-readable `error.type` so callers can branch on them.
export interface ApiError extends Error {
  status?: number;
  code?: string;
}

// The dashboard's slowest normal calls are model discovery (server-side cap
// 30s), the model test button (45s default provider timeout), and update checks
// (10s per GitHub fetch). A 60s default leaves headroom for all of them while
// still bounding a wedged server or half-dead tunnel.
export const DEFAULT_API_TIMEOUT_MS = 60_000;

export interface ApiFetchOptions extends RequestInit {
  /** Per-call timeout in ms; `null` disables the default timeout. */
  timeoutMs?: number | null;
}

function apiTimeoutError(path: string, timeoutMs: number): ApiError {
  const err = new Error(
    `Request to ${path} timed out after ${timeoutMs}ms. The server may be busy or unreachable — try again.`,
  ) as ApiError;
  err.name = 'TimeoutError';
  err.code = 'timeout';
  return err;
}

export async function apiFetch<T>(path: string, options?: ApiFetchOptions): Promise<T> {
  const { timeoutMs = DEFAULT_API_TIMEOUT_MS, signal: callerSignal, ...init } = options ?? {};
  const token = getToken();
  const headers = new Headers(init.headers);
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData;
  if (!isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timeoutSignal: AbortSignal | undefined;
  if (timeoutMs !== null) {
    const controller = new AbortController();
    timeoutSignal = controller.signal;
    // A manual controller rather than AbortSignal.timeout so the bound is
    // controlled by fake timers in tests; it is still composed with the
    // caller's signal through AbortSignal.any below.
    timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  }
  const signal = timeoutSignal
    ? (callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal)
    : callerSignal ?? undefined;

  try {
    const res = await fetch(`${BASE}${path}`, {
      // `...init` first so an explicit method/body applies, but headers are
      // merged last — otherwise an options.headers would clobber the
      // Content-Type and Authorization we set here.
      ...init,
      headers,
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: { message: res.statusText } }));
      // A 401 ends the dashboard session ONLY when it is OUR auth saying so.
      // Discover/probe endpoints deliberately relay an upstream provider's 401
      // ("the endpoint rejected the key") with its status intact; treating those
      // as session-expired signed the operator out every time they tested a bad
      // provider key. The auth middleware and every session 401 carry
      // type 'authentication_error'; upstream relays never do.
      if (res.status === 401 && body.error?.type === 'authentication_error') {
        clearToken();
        window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
      }
      // Surface the HTTP status and the machine-readable error type on the thrown
      // Error so callers can branch on them (e.g. the setup form reveals a code
      // field on a `setup_code_required` 403). `.message` behaviour is unchanged.
      // Most routes send { error: { message, type } }; some (e.g. /api/premium)
      // send { error: '...' }. Without the string case those users only saw
      // "HTTP 502".
      const message = typeof body.error === 'string' ? body.error : body.error?.message;
      const err = new Error(message || `HTTP ${res.status}`) as ApiError;
      err.status = res.status;
      err.code = body.error?.type;
      throw err;
    }
    if (res.status === 204) return undefined as T;
    // A 200 whose body isn't JSON means this request never reached the API — the
    // usual cause is a reverse proxy (or static host) serving the dashboard's
    // index.html for /api/* instead of forwarding it to the backend. Without this
    // guard the raw res.json() throws an opaque "Unexpected token '<'", which on
    // the setup/login form surfaces as "sign up page cannot work". Say what's
    // actually wrong. (#257)
    const text = await res.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(
        `Expected JSON from ${path} but got a non-JSON response. The API isn't reachable at this origin — ` +
        `make sure the backend is running and that /api is forwarded to it, not served as the dashboard's static files.`,
      );
    }
  } catch (err) {
    // Only the timeout signal firing is a timeout; a caller abort (unmount, a
    // newer request superseding this one) keeps its original AbortError/reason
    // so callers can ignore it without flashing a timeout message.
    if (timeoutSignal?.aborted && !callerSignal?.aborted) {
      throw apiTimeoutError(path, timeoutMs as number);
    }
    throw err;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

export async function logout(): Promise<void> {
  let endSessionUrl: string | undefined;
  try {
    const res = await apiFetch<{ success?: boolean; endSessionUrl?: string }>('/api/auth/logout', { method: 'POST' });
    endSessionUrl = res?.endSessionUrl;
  } catch { /* ignore */ }
  clearToken();
  if (endSessionUrl) {
    window.location.assign(endSessionUrl);
    return;
  }
  window.dispatchEvent(new CustomEvent(UNAUTHORIZED_EVENT));
}
