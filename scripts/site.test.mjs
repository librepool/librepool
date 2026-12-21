import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';

const site = new URL('../site/', import.meta.url);

// Imported as a data: URL, so Node reads main.js as a module without guessing from its extension (Node 20.18, which
// the repo supports, does not guess) and without a package.json inside the published folder.
const source = readFileSync(new URL('main.js', site), 'utf8');
const load = (salt = '') => import(`data:text/javascript,${encodeURIComponent(source + salt)}`);
const { motionAllowed, passage, progress } = await load();

test('progress runs 0 to 1 while a tall scene scrolls past', () => {
  assert.equal(progress(0, 3000, 1000), 0);
  assert.equal(progress(-1000, 3000, 1000), 0.5);
  assert.equal(progress(-9999, 3000, 1000), 1);
  assert.equal(progress(500, 3000, 1000), 0);
  assert.equal(progress(0, 800, 1000), 1);
});

test('motion needs room and permission', () => {
  assert.equal(motionAllowed({ width: 1280, height: 800, reduce: false }), true);
  assert.equal(motionAllowed({ width: 767, height: 800, reduce: false }), false);
  assert.equal(motionAllowed({ width: 1280, height: 639, reduce: false }), false);
  assert.equal(motionAllowed({ width: 1280, height: 800, reduce: true }), false);
});

test('the page loads nothing from another origin', () => {
  const remote = /(?:\bsrc=|<link\b[^>]*\bhref=)["']?(?:https?:)?\/\/|url\(\s*["']?(?:https?:)?\/\/|\bfetch\(|@import/;
  for (const name of readdirSync(site).filter(n => /\.(html|css|js)$/.test(n))) {
    assert.doesNotMatch(readFileSync(new URL(name, site), 'utf8'), remote, name);
  }
});

test('passage runs 0 to 1 while a block crosses the screen', () => {
  assert.equal(passage(1000, 500, 1000), 0);
  assert.equal(passage(250, 500, 1000), 0.5);
  assert.equal(passage(-500, 500, 1000), 1);
  assert.equal(passage(3000, 500, 1000), 0);
});

test('numbers on the page match the README and the provider registry', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const rawPage = readFileSync(new URL('index.html', site), 'utf8');
  const page = rawPage.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
  // Source of truth for the provider count: every registered adapter in the
  // server registry. Adding a provider without updating the docs fails here.
  const registry = readFileSync(new URL('../server/src/providers/index.ts', import.meta.url), 'utf8');
  // Count top-level provider construction calls only: the registry file
  // registers adapters as `register(new <ClassName>(...));` at column 0.
  const providerCount = [...registry.matchAll(/^register\(new [A-Z][A-Za-z0-9_]*\(/gm)].length;
  assert.ok(providerCount > 0, 'found registered providers');
  const claims = ['108 models', '15 providers', `${providerCount} providers`];
  for (const claim of claims) {
    assert.ok(readme.includes(claim), `README: ${claim}`);
    assert.ok(page.includes(claim), `page: ${claim}`);
  }
  assert.ok(readme.includes(`adapters for ${providerCount}`), `README adapters: ${providerCount}`);
  assert.ok(rawPage.includes(`data-count="${providerCount}"`), `page data-count: ${providerCount}`);

  // Translated READMEs must pin the same counts as the source of truth (#297).
  const translations = readdirSync(new URL('../', import.meta.url))
    .filter(name => /^README\..+\.md$/.test(name))
    .sort();
  assert.ok(translations.length >= 11, `found translated READMEs (${translations.length})`);
  for (const file of translations) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const claim of ['108', '15', `${providerCount}`]) {
      assert.ok(text.includes(claim), `${file}: ${claim}`);
    }
    // No translated README may keep the stale pre-#283 provider count.
    assert.doesNotMatch(text, /\b129\b/, `${file}: stale provider count 129`);
  }
});

test('every local image exists and stays under 400 KB', () => {
  const images = [...readFileSync(new URL('index.html', site), 'utf8').matchAll(/(?:src|srcset)="(img\/[^"]+)"/g)].map(m => m[1]);
  assert.ok(images.length >= 10, `only ${images.length} images`);
  for (const image of images) assert.ok(statSync(new URL(image, site)).size < 400_000, image);
});

test('the page works under the Content-Security-Policy it is served with', () => {
  assert.match(readFileSync(new URL('_headers', site), 'utf8'), /Content-Security-Policy: default-src 'self'/);
  const page = readFileSync(new URL('index.html', site), 'utf8');
  assert.doesNotMatch(page, /\sstyle=|<style|\son\w+=/, 'inline styles and handlers are blocked');
  assert.doesNotMatch(page, /<script(?![^>]*\ssrc=)/, 'inline scripts are blocked');
});

test('quick start repeats every hero command, so step 1 works on its own', () => {
  const page = readFileSync(new URL('index.html', site), 'utf8');
  const [hero, step] = [...page.matchAll(/<code data-commands>([\s\S]*?)<\/code>/g)].map(m => m[1].trim());
  assert.ok(step, 'step 1 has no copyable commands');
  assert.equal(step, hero);
});

test('Mac visitors get the npm command, at the top and in step 1', () => {
  const [top, rest] = readFileSync(new URL('index.html', site), 'utf8').split('id="start"');
  const [step1] = rest.split('</li>');
  for (const part of [top, step1]) assert.match(part, /On a Mac.*?npx librepool@latest start/s);
});

test('phones get their own readable screenshots', () => {
  const page = readFileSync(new URL('index.html', site), 'utf8');
  assert.equal([...page.matchAll(/<source media="\(max-width: 600px\)" srcset="img\//g)].length, 4);
});

test('the route-line background is local art that stays behind the page', () => {
  const css = readFileSync(new URL('styles.css', site), 'utf8');
  const art = [...css.matchAll(/url\("(img\/[^"]+)"\)/g)].map(m => m[1]);
  assert.ok(art.includes('img/routes.svg'), 'no route art');
  for (const file of art) assert.ok(statSync(new URL(file, site)).size < 20_000, file);
  // Sized from the margin beside the 1120px column, so it can never run behind the text.
  assert.match(css, /mask-size: min\(200px, calc\(\(100% - 1120px\) \/ 2 - 10px\)\)/);
  assert.match(css, /@media \(min-width: 1260px\)/, 'thinner margins turn the art into scratches');
  assert.match(css, /@supports \(mask-repeat:/, 'without mask support the layer would tint the whole page');
  assert.match(css, /body::before\s*\{[^}]*z-index:\s*-1[^}]*pointer-events:\s*none/s);
});

test('faded hero buttons stop taking clicks, and take them again on the way back', async () => {
  // Just enough of a page for main.js to run; only the hero moves.
  const element = (extra = {}) => {
    const vars = new Map();
    return {
      classList: { toggle() {} },
      style: { setProperty: (name, value) => vars.set(name, value), removeProperty: name => vars.delete(name), getPropertyValue: name => vars.get(name) ?? '' },
      dataset: {}, offsetTop: 0, offsetHeight: 600,
      addEventListener() {},
      getBoundingClientRect: () => ({ top: 0, height: 100 }),
      ...extra,
    };
  };
  let scrolled = 0;
  const hero = element({ dataset: { scene: '' }, getBoundingClientRect: () => ({ top: -scrolled, height: 2400 }) });
  const intro = element();
  const handlers = {};
  const page = {
    innerWidth: 1280, innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (name, handler) => { handlers[name] = handler; },
    requestAnimationFrame: run => run(),
    IntersectionObserver: class { observe() {} },
    localStorage: { getItem: () => null },
    document: {
      documentElement: element(),
      querySelector: selector => ({ '.hero': hero, '.hero-copy': intro })[selector] ?? element({ dataset: { count: '129' } }),
      querySelectorAll: selector => (selector === '[data-scene], [data-drift]' ? [hero] : []),
    },
  };
  for (const [name, value] of Object.entries(page)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  await load('\n// a second copy, started with a page');

  const scrollPage = y => { scrolled = y; handlers.scroll(); };
  scrollPage(640); // 40% of the way: the copy has faded to nothing
  assert.equal(intro.style.pointerEvents, 'none');
  scrollPage(0);
  assert.equal(intro.style.pointerEvents, '');
});


test('every librepool.com page referenced from docs or installer shims exists in site/', () => {
  const root = new URL('../', import.meta.url);
  const docs = new URL('docs/', root);
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const url = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir);
      if (entry.isDirectory()) walk(url);
      else if (/\.(?:md|sh|ps1)$/.test(entry.name)) files.push(url);
    }
  };
  walk(docs);
  for (const name of readdirSync(root)) {
    if (/^README.*\.md$/.test(name)) files.push(new URL(name, root));
  }

  const refs = /https?:\/\/(?:www\.)?librepool\.com(?:\/[^\s)>"'`]*)?/g;
  let checked = 0;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(refs)) {
      const raw = match[0].replace(/[.,;:]+$/, '');
      const pathname = decodeURIComponent(new URL(raw).pathname).replace(/^\/+/, '');
      const candidates = pathname === ''
        ? ['index.html']
        : [pathname, `${pathname.replace(/\/$/, '')}.html`, `${pathname.replace(/\/$/, '')}/index.html`];
      const found = candidates.some(candidate => {
        try { return statSync(new URL(candidate, site)).isFile(); } catch { return false; }
      });
      assert.ok(found, `${file.pathname.replace(root.pathname, '')} references ${raw}, which has no file under site/`);
      checked++;
    }
  }
  assert.ok(checked > 0, 'found librepool.com references to check');
});
