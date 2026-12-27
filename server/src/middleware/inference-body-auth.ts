import type { NextFunction, Request, Response } from 'express';
import { getUnifiedApiKey } from '../db/index.js';
import { invalidApiKeyMessage, resolveAuth, timingSafeStringEqual } from '../lib/system-prompt.js';
import { extractApiToken } from '../routes/proxy.js';
import { getOllamaEmulationMode, isLoopback } from '../routes/ollama.js';
import { isMcpServerEnabled } from '../routes/mcp.js';
import { validateSession } from '../services/auth.js';

// #149: the large JSON body parser on the inference surfaces used to run
// before authentication and rate limiting, so an unauthenticated caller could
// make the server buffer and parse up to 25MB per request (or see parser 400 /
// 413 errors before auth). This gate mirrors each surface's existing auth
// check using headers/query only, and runs before `express.json`. The routers
// still re-run their own auth afterwards — correctness first, and it keeps the
// disabled-MCP / legacy-embeddings fallthrough behavior intact.
//
// Only methods that normally carry a body are gated; GET surfaces (docs,
// provider status, model lists with their own auth) keep today's behavior.

const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);
// Exact Ollama-owned endpoints only: `/api/embeddings/custom` and friends are
// dashboard routes that merely share the prefix and must reach requireAuth.
const OLLAMA_BODY_PATHS = new Set(['/api/chat', '/api/generate', '/api/embed', '/api/embeddings', '/api/show']);

function underPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function isOllamaBodyPath(path: string): boolean {
  const normalized = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
  return OLLAMA_BODY_PATHS.has(normalized);
}

function rejectV1Body(req: Request, res: Response): void {
  const token = extractApiToken(req);
  res.status(401).json({
    error: { message: invalidApiKeyMessage(token), type: 'authentication_error' },
  });
}

function rejectAnthropicBody(req: Request, res: Response): void {
  const token = extractApiToken(req);
  res.status(401).json({
    type: 'error',
    error: { type: 'authentication_error', message: invalidApiKeyMessage(token) },
  });
}

function rejectGeminiBody(res: Response): void {
  res.status(401).json({
    error: { code: 401, message: 'Invalid API key', status: 'UNAUTHENTICATED' },
  });
}

// MCP auth failures echo the JSON-RPC id when the body carries one so strict
// clients can correlate the error. We are before the parser here, but a small
// body (bounded far below the request ceiling) is safe to read just for that
// id on an already-rejected request; oversized/chunked bodies get id:null and
// are never buffered.
const MCP_ERROR_ID_MAX_BYTES = 64 * 1024;

function sendMcpAuthError(req: Request, res: Response): void {
  const reply = (id: number | string | null) => {
    res.status(401).json({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32001,
        message: 'Invalid API key. Authenticate with the unified key as a Bearer token.',
      },
    });
  };
  sendMcpJsonRpcId(req, reply);
}

function sendMcpDisabledError(req: Request, res: Response): void {
  const reply = (id: number | string | null) => {
    res.status(403).json({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32000,
        message: 'MCP server is disabled. Turn it on from the dashboard (Keys -> Agent compatibility) or with PUT /api/settings/enable-mcp {"enabled":true}.',
      },
    });
  };
  sendMcpJsonRpcId(req, reply);
}

// Echoes the JSON-RPC id of an already-rejected request. This gate runs before
// the shared express.json mount, so `req.body` is normally undefined and the id
// comes from this helper's own bounded read; the parsed-body branch only applies
// if the wiring ever moves the parser ahead of the gate. Errors/aborts also
// resolve to `id: null` so the rejected request is always answered exactly once.
function sendMcpJsonRpcId(req: Request, reply: (id: number | string | null) => void): void {
  let replied = false;
  const replyOnce = (id: number | string | null) => {
    if (replied) return;
    replied = true;
    reply(id);
  };
  const idFrom = (body: unknown): number | string | null =>
    body && typeof body === 'object' && !Array.isArray(body) && (body as { id?: unknown }).id !== undefined
      ? (body as { id: number | string | null }).id
      : null;

  const parsed = req.body;
  if (parsed !== undefined) {
    replyOnce(idFrom(parsed));
    return;
  }
  const contentLength = Number(req.headers['content-length']);
  if (!Number.isFinite(contentLength) || contentLength <= 0 || contentLength > MCP_ERROR_ID_MAX_BYTES) {
    replyOnce(null);
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size <= MCP_ERROR_ID_MAX_BYTES) chunks.push(chunk);
  });
  req.on('end', () => {
    let id: number | string | null = null;
    try {
      id = idFrom(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch { /* malformed body still gets the auth error */ }
    replyOnce(id);
  });
  req.on('error', () => replyOnce(null));
  req.on('aborted', () => replyOnce(null));
}

function ollamaAuthorizeBeforeBody(req: Request, res: Response): boolean {
  const mode = getOllamaEmulationMode();
  if (mode === 'off') {
    res.status(404).json({ error: 'Ollama emulation is disabled' });
    return false;
  }
  if (mode === 'open-loopback') {
    if (isLoopback(req)) return true;
    res.status(403).json({
      error: 'Ollama open-loopback mode only accepts connections from this machine',
    });
    return false;
  }
  const token = extractApiToken(req);
  if (!resolveAuth(token)) {
    res.status(401).json({ error: invalidApiKeyMessage(token) });
    return false;
  }
  return true;
}

export function inferenceBodyAuthGate(req: Request, res: Response, next: NextFunction): void {
  if (!BODY_METHODS.has(req.method)) {
    next();
    return;
  }
  const path = req.path;

  // URL-token aliases are authenticated (and injected with the unified key)
  // by the early token middleware in app.ts before this gate runs. Only skip
  // when the `/v1/t/:token` mount actually matched; bare `/v1/t` and `/v1/t/`
  // never reach that middleware and must be gated like any other `/v1` path.
  if (/^\/v1\/t\/[^/]+/.test(path)) {
    next();
    return;
  }

  if (underPrefix(path, '/v1')) {
    if (!resolveAuth(extractApiToken(req))) {
      if (underPrefix(path, '/v1/messages')) rejectAnthropicBody(req, res);
      else rejectV1Body(req, res);
      return;
    }
    next();
    return;
  }

  if (underPrefix(path, '/v1beta')) {
    const queryKey = typeof req.query.key === 'string' ? req.query.key.trim() : '';
    if (!resolveAuth(extractApiToken(req) ?? queryKey)) {
      rejectGeminiBody(res);
      return;
    }
    next();
    return;
  }

  if (underPrefix(path, '/mcp')) {
    // A disabled MCP server answers 403 (echoing the JSON-RPC id) before any
    // auth check — the router's own disabled middleware is mounted ahead of
    // its `authenticate` and only reads the body for the id, so it answers
    // 403 the same way for authenticated and anonymous callers alike. The
    // gate therefore sends that 403 here: with the express.json mount still
    // ahead of the router, deferring would let parser 400/413 answers — and
    // body buffering up to the request ceiling — land first on a surface that
    // is off (#1093). The disabled branch below never consults credentials,
    // which is exactly the router's ordering, not a bypass.
    if (!isMcpServerEnabled()) {
      sendMcpDisabledError(req, res);
      return;
    }
    const token = extractApiToken(req);
    if (!token || !timingSafeStringEqual(token, getUnifiedApiKey())) {
      sendMcpAuthError(req, res);
      return;
    }
    next();
    return;
  }

  if (isOllamaBodyPath(path)) {
    if (path === '/api/embeddings') {
      // The dashboard already owns POST /api/embeddings; a valid session falls
      // through to that router. Otherwise this exact path is Ollama's legacy
      // embeddings endpoint and follows the emulation auth mode.
      const dashboardToken = req.headers.authorization?.replace(/^Bearer\s+/i, '')
        ?? (req.headers['x-dashboard-token'] as string | undefined);
      if (validateSession(dashboardToken)) {
        next();
        return;
      }
      if (dashboardToken && getOllamaEmulationMode() !== 'key-required') {
        res.status(401).json({
          error: { message: 'Authentication required', type: 'authentication_error' },
        });
        return;
      }
      if (!ollamaAuthorizeBeforeBody(req, res)) return;
      next();
      return;
    }
    if (!ollamaAuthorizeBeforeBody(req, res)) return;
    next();
    return;
  }

  next();
}
