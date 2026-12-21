import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { openapiSpec } from '../../docs/openapi.js';
import { getAppVersion } from '../../lib/app-version.js';
import { analyticsRouter } from '../../routes/analytics.js';
import { anthropicRouter } from '../../routes/anthropic.js';
import { authRouter } from '../../routes/auth.js';
import { backupsRouter } from '../../routes/backups.js';
import { cacheRouter } from '../../routes/cache.js';
import { clientProfilesRouter } from '../../routes/client-profiles.js';
import { compressionRouter } from '../../routes/compression.js';
import { conversationsRouter } from '../../routes/conversations.js';
import { decisionsRouter } from '../../routes/decisions.js';
import { docsRouter } from '../../routes/docs.js';
import { embeddingsRouter } from '../../routes/embeddings.js';
import { fallbackRouter } from '../../routes/fallback.js';
import { freeTierRouter } from '../../routes/free-tier.js';
import { geminiRouter } from '../../routes/gemini.js';
import { healthRouter } from '../../routes/health.js';
import { keysRouter } from '../../routes/keys.js';
import { logsRouter } from '../../routes/logs.js';
import { mcpRouter } from '../../routes/mcp.js';
import { mediaRouter } from '../../routes/media.js';
import { modelsRouter } from '../../routes/models.js';
import { moderationRouter } from '../../routes/moderation.js';
import { ollamaRouter } from '../../routes/ollama.js';
import { premiumRouter } from '../../routes/premium.js';
import { profilesRouter } from '../../routes/profiles.js';
import { proxyRouter } from '../../routes/proxy.js';
import { responsesRouter } from '../../routes/responses.js';
import { searchRouter } from '../../routes/search.js';
import { settingsRouter } from '../../routes/settings.js';
import { providersRouter, statusRouter } from '../../routes/status.js';
import { updateRouter } from '../../routes/update.js';
import { urlTokenRouter } from '../../routes/url-tokens.js';

// Mount paths for every router app.ts registers. Anything not classified here
// fails the reverse-coverage test below, so a new router cannot silently miss
// the spec.
const ROUTER_MOUNTS = new Map<unknown, string>([
  [authRouter, '/api/auth'],
  [keysRouter, '/api/keys'],
  [clientProfilesRouter, '/api/client-profiles'],
  [conversationsRouter, '/api/conversations'],
  [logsRouter, '/api/logs'],
  [modelsRouter, '/api/models'],
  [profilesRouter, '/api/profiles'],
  [fallbackRouter, '/api/fallback'],
  [embeddingsRouter, '/api/embeddings'],
  [mediaRouter, '/api/media'],
  [searchRouter, '/api/search'],
  [decisionsRouter, '/api/decisions'],
  [analyticsRouter, '/api/analytics'],
  [healthRouter, '/api/health'],
  [freeTierRouter, '/api/free-tier'],
  [settingsRouter, '/api/settings'],
  [premiumRouter, '/api/premium'],
  [backupsRouter, '/api/backups'],
  [cacheRouter, '/api/cache'],
  [compressionRouter, '/api/compression'],
  [updateRouter, '/api/update'],
  [docsRouter, '/v1'],
  [providersRouter, '/v1'],
  [urlTokenRouter, '/v1/t/:token'],
  [anthropicRouter, '/v1'],
  [proxyRouter, '/v1'],
  [moderationRouter, '/v1'],
  [responsesRouter, '/v1'],
  [geminiRouter, '/v1beta'],
  [mcpRouter, '/mcp'],
  [statusRouter, ''],
  [ollamaRouter, ''],
]);

// Live routes intentionally outside the public OpenAPI spec.
const UNDOCUMENTED_PATHS: Record<string, string> = {
  '/v1': 'POST to the bare base URL is rewritten to /v1/chat/completions',
  '/v1/openapi.json': 'the spec endpoint itself',
  '/v1/docs': 'HTML API reference viewer, not an API operation',
  '/v1/docs.js': 'viewer script asset',
};
const UNDOCUMENTED_PREFIXES = [
  { prefix: '/api/', reason: 'dashboard admin API (session-cookie auth), outside the public proxy spec' },
];

function normalizeRoutePath(routePath: string | RegExp): string {
  // Gemini's handlers use RegExp routes; rewrite their single capture to the
  // {model} placeholder the spec uses, without touching literal colons like
  // `:generateContent`.
  if (routePath instanceof RegExp) {
    const raw = routePath.source
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\\\//g, '/')
      .replace(/\(\.\+\)/g, '{model}');
    return raw.length > 1 ? raw.replace(/\/+$/, '') : raw;
  }
  const templated = routePath
    .replace(/:([A-Za-z0-9_]+)/g, '{$1}')
    .replace(/\*[A-Za-z0-9_]+/g, '{id}');
  const prefixed = templated.startsWith('/') ? templated : `/${templated}`;
  return prefixed.length > 1 ? prefixed.replace(/\/+$/, '') : prefixed;
}

function joinMount(mount: string, routePath: string | RegExp): string {
  const base = mount ? normalizeRoutePath(mount) : '';
  const path = normalizeRoutePath(routePath);
  const joined = base ? `${base}${path}` : path;
  return joined.length > 1 ? joined.replace(/\/+$/, '') : joined;
}

function collectDocumentedRoutePaths(app: Express): Map<string, string[]> {
  const routes = new Map<string, string[]>();
  const add = (path: string, methods: string[]) => {
    const existing = routes.get(path) ?? [];
    for (const method of methods) if (!existing.includes(method)) existing.push(method);
    routes.set(path, existing);
  };
  // Express 5 keeps the top-level router on app.router (Express 4: app._router).
  const rootStack = ((app as any).router?.stack ?? (app as any)._router?.stack ?? []) as any[];
  for (const layer of rootStack) {
    if (layer.route) {
      const methods = Object.keys(layer.route.methods).filter(m => layer.route.methods[m]);
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const routePath of paths) add(joinMount('', routePath), methods);
      continue;
    }
    const handle = layer.handle;
    if (!handle || !Array.isArray(handle.stack)) continue;
    const mount = ROUTER_MOUNTS.get(handle);
    if (mount === undefined) {
      throw new Error(`Unclassified router mounted in app.ts (${handle.name ?? 'anonymous'}); add it to ROUTER_MOUNTS or the spec`);
    }
    for (const child of handle.stack as any[]) {
      // Nested router mounts (the /v1/t/:token aliases) reuse their parent
      // router's routes; enumerate their own routes once, at the top level.
      if (!child.route) continue;
      const methods = Object.keys(child.route.methods).filter(m => child.route.methods[m]);
      const paths = Array.isArray(child.route.path) ? child.route.path : [child.route.path];
      for (const routePath of paths) add(joinMount(mount, routePath), methods);
    }
  }
  return routes;
}

async function request(app: Express, method: string, path: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, { method, headers });
  const raw = await res.text();
  server.close();
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    csp: res.headers.get('content-security-policy') || '',
    raw,
  };
}

describe('OpenAPI docs routes', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  it('serves the spec as valid JSON at GET /v1/openapi.json', async () => {
    const { status, contentType, raw } = await request(app, 'GET', '/v1/openapi.json');
    expect(status).toBe(200);
    expect(contentType).toContain('application/json');

    const spec = JSON.parse(raw); // throws (fails the test) if not valid JSON
    expect(spec.openapi).toMatch(/^3\.0\./);
    expect(spec.info?.title).toBe('LibrePool');
    expect(Object.keys(spec.paths).length).toBeGreaterThan(0);
  });

  it('serves the reference viewer as HTML at GET /v1/docs', async () => {
    const { status, contentType, raw } = await request(app, 'GET', '/v1/docs');
    expect(status).toBe(200);
    expect(contentType).toContain('text/html');
    // Self-hosted: the page's script fetches the local spec, not a CDN asset.
    const script = await request(app, 'GET', '/v1/docs.js');
    expect(script.raw).toContain('openapi.json');
    for (const text of [raw, script.raw]) {
      expect(text).not.toContain('unpkg.com');
      expect(text).not.toContain('cdn.');
    }
  });

  // The global helmet CSP allows scripts from 'self' plus one hash (the
  // dashboard's theme bootstrap). An inline <script> in the viewer is blocked
  // by that policy, which left /v1/docs stuck on "Loading" in a browser
  // (#2243). The viewer script is served as its own same-origin file instead.
  it('serves no inline script the page CSP would block (#2243)', async () => {
    const { csp, raw } = await request(app, 'GET', '/v1/docs');
    expect(csp).toContain("script-src 'self'");
    const scriptSrc = csp.split(';').map(d => d.trim()).find(d => d.startsWith('script-src '))!;
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    const scripts = [...raw.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs, 'every <script> must load from a same-origin src').toMatch(/\bsrc="[^"/:][^":]*"/);
      expect(body.trim()).toBe('');
    }
    // Inline event handler attributes are blocked by the same directive.
    expect(raw).not.toMatch(/\son[a-z]+=/i);
  });

  it('serves the viewer script as JavaScript at GET /v1/docs.js', async () => {
    const page = await request(app, 'GET', '/v1/docs');
    const src = page.raw.match(/<script\b[^>]*\bsrc="([^"]+)"/)![1];
    // Relative, so it resolves next to /v1/docs behind any path prefix.
    expect(src).toBe('docs.js');
    const { status, contentType, raw } = await request(app, 'GET', '/v1/docs.js');
    expect(status).toBe(200);
    expect(contentType).toContain('javascript');
    expect(raw).toContain("fetch('openapi.json'");
    expect(raw).not.toContain('<script');
  });

  it('does not require an API key for the docs (they expose no secrets)', async () => {
    // No Authorization / x-api-key header supplied.
    const spec = await request(app, 'GET', '/v1/openapi.json');
    const page = await request(app, 'GET', '/v1/docs');
    expect(spec.status).toBe(200);
    expect(page.status).toBe(200);
  });

  // The spec is the product: every documented path must resolve to a real route.
  // A missing route returns 404; a present-but-unauthenticated route returns
  // 401/400. We assert "not 404" so the check is auth-agnostic.
  it('documents only paths that exist in the app router', async () => {
    const base = openapiSpec.servers[0].url; // "/"
    for (const [path, item] of Object.entries(openapiSpec.paths)) {
      for (const method of Object.keys(item as Record<string, unknown>)
        .filter(key => !key.startsWith('x-'))) {
        const operation = (item as Record<string, any>)[method];
        const optional = operation?.['x-optional-surface'] === true;
        const routePath = `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
        const { status } = await request(app, method.toUpperCase(), routePath);
        if (!optional) {
          expect(status, `${method.toUpperCase()} ${routePath} should exist`).not.toBe(404);
        }
      }
    }
  });

  // The reverse direction: every mounted route must be documented (or listed
  // as intentionally undocumented). The forward test above never caught routes
  // that were added to the app but omitted from the spec.
  it('documents every mounted route, or lists it as intentionally undocumented', () => {
    const routes = collectDocumentedRoutePaths(app);
    expect(routes.size).toBeGreaterThan(0);
    const specPaths = openapiSpec.paths as Record<string, unknown>;
    for (const path of [...routes.keys()].sort()) {
      if (Object.prototype.hasOwnProperty.call(UNDOCUMENTED_PATHS, path)) continue;
      if (UNDOCUMENTED_PREFIXES.some(entry => path.startsWith(entry.prefix))) continue;
      expect(specPaths, `${path} is mounted but missing from the OpenAPI spec`).toHaveProperty(path);
    }
  });

  // /livez and the spec must report the running release, not a hand-typed
  // literal that drifts from the desktop app version.
  it('reports the real app version in the spec and /livez', async () => {
    const appVersion = getAppVersion();
    expect(appVersion).toBeTruthy();
    expect(appVersion).not.toBe('0.4.1');

    const specRes = await request(app, 'GET', '/v1/openapi.json');
    const spec = JSON.parse(specRes.raw);
    expect(spec.info.version).toBe(appVersion);

    const livezRes = await request(app, 'GET', '/livez');
    expect(JSON.parse(livezRes.raw).version).toBe(appVersion);
  });

  // GET /v1/usage used to be a phantom inherited from the fork's spec. It is
  // real now (#1568): an authenticated route, so it must answer 401 without a
  // key and must never 404.
  it('serves /v1/usage instead of 404ing on it', async () => {
    const { status } = await request(app, 'GET', '/v1/usage');
    expect(status).not.toBe(404);
  });

  it('has internally consistent $ref pointers', () => {
    const refs: string[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node && typeof node === 'object') {
        for (const [key, value] of Object.entries(node)) {
          if (key === '$ref' && typeof value === 'string') refs.push(value);
          else walk(value);
        }
      }
    };
    walk(openapiSpec);

    const resolve = (ref: string): unknown => {
      if (!ref.startsWith('#/')) return undefined;
      return ref.slice(2).split('/').reduce<any>((acc, part) => (acc == null ? acc : acc[part]), openapiSpec);
    };

    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(resolve(ref), `unresolved $ref: ${ref}`).toBeDefined();
    }
  });
});
