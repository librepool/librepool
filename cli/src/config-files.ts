import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  applyEdits,
  modify,
  parse,
  type ParseError,
} from 'jsonc-parser';
import { Document, isMap, isSeq, parseDocument } from 'yaml';
import type { GeneratedFile, JsonArrayMerge } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value)
    && typeof value === 'object'
    && !Array.isArray(value);
}

function mergeJsonArray(current: unknown[], next: unknown[], rule: JsonArrayMerge): unknown[] {
  if ('union' in rule) {
    return [...current, ...next.filter(item => !current.some(existing => JSON.stringify(existing) === JSON.stringify(item)))];
  }
  const owned = (item: unknown) => isRecord(item)
    && Object.entries(rule.ownedBy).every(([field, expected]) => item[field] === expected);
  return [...current.filter(item => !owned(item)), ...next];
}

// jsonc-parser reports a comment-only or blank document as a parse error at
// EOF (it expects a value), so the text has to be classified before parsing.
// Those documents are an empty object, not a broken file: the comments below
// the base survive because `modify` edits the raw text in place (#1204).
function isBlankOrCommentsOnly(text: string): boolean {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim() === '';
}

function mergeJson(existing: string, value: Record<string, unknown>, arrays: Record<string, JsonArrayMerge> = {}): string {
  const blankOrCommentsOnly = isBlankOrCommentsOnly(existing);
  let rendered = blankOrCommentsOnly ? '{}\n' : existing;
  // Keep the comments of a comment-only document above the object they become.
  const comments = blankOrCommentsOnly && existing.trim() ? existing.replace(/\s*$/, '\n') : '';
  const errors: ParseError[] = [];
  const parsed = parse(rendered, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length || !isRecord(parsed)) {
    throw new Error('Existing JSON/JSONC cannot be parsed safely');
  }
  const base = parsed;

  const formattingOptions = {
    insertSpaces: true,
    tabSize: 2,
    eol: '\n',
  };
  const applyPatch = (
    base: Record<string, unknown>,
    patch: Record<string, unknown>,
    parentPath: (string | number)[] = [],
  ) => {
    for (const [key, next] of Object.entries(patch)) {
      const current = base[key];
      const propertyPath = [...parentPath, key];
      if (isRecord(current) && isRecord(next)) {
        applyPatch(current, next, propertyPath);
        continue;
      }
      const arrayRule = arrays[propertyPath.join('.')];
      const merged = arrayRule && Array.isArray(current) && Array.isArray(next)
        ? mergeJsonArray(current, next, arrayRule)
        : next;
      rendered = applyEdits(rendered, modify(
        rendered,
        propertyPath,
        merged,
        { formattingOptions },
      ));
    }
  };
  applyPatch(base, value);
  if (comments) rendered = `${comments}${rendered}`;
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

// Structural YAML merge, the `mergeJson` rule applied to a YAML document:
// nested objects recurse, everything else (scalars, arrays) is replaced at
// that path, and an explicit `undefined` deletes the key (a generator's way
// to retire a sibling the new value makes stale). Editing the parsed
// Document rather than re-rendering from a plain object keeps the user's
// comments, key order, and quoting for every node the patch does not touch —
// a settings.yaml shared with other providers (DeepSeek Harness keeps every
// route under one `llm-pi-ai` key) must not lose its siblings just because
// ours changed.
function mergeYamlDocument(existing: string, value: Record<string, unknown>, entries = false): string {
  // Cordis patch files hold an ordered list of {id, config} overlays. Keep
  // unrelated entries (including insert/remove operations) in their order.
  const freshValue = entries ? Object.entries(value).map(([id, config]) => ({ id, config })) : value;
  if (!existing.trim()) {
    const fresh = new Document(JSON.parse(JSON.stringify(freshValue)));
    return fresh.toString({ lineWidth: 0 });
  }
  const doc: Document = parseDocument(existing);
  if (doc.errors.length) {
    throw new Error(`Existing YAML cannot be parsed safely: ${doc.errors[0].message}`);
  }
  if (doc.contents === null) doc.contents = doc.createNode(entries ? [] : {});
  if (entries ? !isSeq(doc.contents) : !isMap(doc.contents)) {
    throw new Error(entries ? 'Expected a YAML patch sequence' : 'Existing YAML is not a mapping at the top level');
  }
  const applyPatch = (patch: Record<string, unknown>, parentPath: (string | number)[] = []) => {
    for (const [key, next] of Object.entries(patch)) {
      const propertyPath = [...parentPath, key];
      if (next === undefined) {
        doc.deleteIn(propertyPath);
        continue;
      }
      const current = doc.getIn(propertyPath, true);
      if (isRecord(next) && isMap(current)) {
        applyPatch(next, propertyPath);
        continue;
      }
      doc.setIn(propertyPath, next);
    }
  };
  if (entries && isSeq(doc.contents)) {
    for (const [id, config] of Object.entries(value)) {
      const index = doc.contents.items.map(item => isMap(item) ? item.get('id') : undefined).lastIndexOf(id);
      if (index < 0) doc.add(JSON.parse(JSON.stringify({ id, config })));
      else applyPatch({ config }, [index]);
    }
  } else {
    applyPatch(value);
  }
  const rendered = doc.toString({ lineWidth: 0 });
  return rendered.endsWith('\n') ? rendered : `${rendered}\n`;
}

function markerPattern(): RegExp {
  return new RegExp(
    `^[ \\t]*(?:#|//) librepool:start[\\s\\S]*?^[ \\t]*(?:#|//) librepool:end\\s*`,
    'm',
  );
}

function mergeMarked(existing: string, generated: string): string {
  const start = generated.match(/^[ \t]*(?:#|\/\/) librepool:start$/m)?.[0];
  const end = generated.match(/^[ \t]*(?:#|\/\/) librepool:end$/m)?.[0];
  if (!start || !end) return generated;
  const marked = markerPattern();
  if (marked.test(existing)) {
    return existing.replace(marked, `${generated.trimEnd()}\n`);
  }
  const separator = existing.length && !existing.endsWith('\n') ? '\n' : '';
  return `${existing}${separator}${existing.trim() ? '\n' : ''}${generated}`;
}

function topLevelYamlKey(line: string): string | undefined {
  return line.match(/^([A-Za-z0-9_-]+):(?:\s|$)/)?.[1];
}

function generatedYamlKeys(generated: string): Set<string> {
  return new Set(generated.split(/\r?\n/)
    .map(topLevelYamlKey)
    .filter((key): key is string => Boolean(key)));
}

function removeYamlKeys(existing: string, keys: Set<string>): string {
  const lines = existing.split(/\r?\n/);
  const output: string[] = [];
  for (let index = 0; index < lines.length;) {
    const key = topLevelYamlKey(lines[index]);
    if (!key || !keys.has(key)) {
      output.push(lines[index]);
      index += 1;
      continue;
    }
    index += 1;
    while (index < lines.length && !topLevelYamlKey(lines[index])) index += 1;
  }
  return output.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function continueModelLines(generated: string): string[] {
  const lines = generated.split(/\r?\n/);
  const modelsIndex = lines.findIndex(line => line === 'models:');
  const endIndex = lines.findIndex(
    (line, index) => index > modelsIndex && line === '# librepool:end',
  );
  return lines.slice(modelsIndex + 1, endIndex < 0 ? undefined : endIndex);
}

function mergeContinueYaml(existing: string, generated: string): string {
  const generatedLines = generated.split(/\r?\n/);
  const missingHeader = ['name', 'version', 'schema']
    .filter(key => !existing.split(/\r?\n/).some(line => topLevelYamlKey(line) === key))
    .map(key => generatedLines.find(line => topLevelYamlKey(line) === key)!)
    .filter(Boolean);
  let lines = existing.split(/\r?\n/);
  const modelsIndex = lines.findIndex(line => topLevelYamlKey(line) === 'models');
  const modelLines = continueModelLines(generated);

  if (modelsIndex < 0) {
    const prefix = missingHeader.length ? `${missingHeader.join('\n')}\n` : '';
    const separator = existing.trim() ? '\n\n' : '';
    return `${prefix}${existing.trimEnd()}${separator}models:\n${modelLines.join('\n')}\n`;
  }

  // An empty list written on the `models:` line takes no block entries after it.
  lines[modelsIndex] = lines[modelsIndex]
    .replace(/^models:[ \t]*(?:\[[ \t]*\]|~|null)(?=[ \t]*(?:#|$))/, 'models:');
  let modelsEnd = modelsIndex + 1;
  while (modelsEnd < lines.length && !topLevelYamlKey(lines[modelsEnd])) modelsEnd += 1;
  // Our entry has to sit at the user's indentation, or the list no longer parses.
  const indent = lines.slice(modelsIndex + 1, modelsEnd)
    .map(line => line.match(/^([ \t]*)-(?:\s|$)/)?.[1])
    .find(found => found !== undefined) ?? '  ';
  const entryLines = modelLines.map(line => line.replace(/^ {2}/, indent));
  const nextEntry = new RegExp(`^${indent}-\\s`);
  const ownEntry = new RegExp(`^${indent}-\\s+name:\\s+["']?LibrePool["']?\\s*$`);
  const entryStart = lines.findIndex(
    (line, index) => index > modelsIndex && index < modelsEnd && ownEntry.test(line),
  );
  if (entryStart >= 0) {
    let entryEnd = entryStart + 1;
    while (
      entryEnd < modelsEnd
      && !nextEntry.test(lines[entryEnd])
      && !topLevelYamlKey(lines[entryEnd])
    ) {
      entryEnd += 1;
    }
    lines.splice(entryStart, entryEnd - entryStart, ...entryLines);
  } else {
    lines.splice(modelsEnd, 0, ...entryLines);
  }
  if (missingHeader.length) lines = [...missingHeader, ...lines];
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

function mergeYaml(existing: string, generated: string): string {
  if (/^name: LibrePool$/m.test(generated) && /^models:$/m.test(generated)) {
    const withoutOldBlock = existing.replace(markerPattern(), '').trimEnd();
    const merged = mergeContinueYaml(withoutOldBlock, generated);
    // A layout the line merge does not understand must keep the user's file, not break it.
    if (parseDocument(merged).errors.length) {
      throw new Error('Existing Continue config cannot be merged safely');
    }
    return merged;
  }
  if (!existing.trim()) return generated;
  if (/^# librepool:start$/m.test(existing)) return mergeMarked(existing, generated);
  const withoutConflicts = removeYamlKeys(existing, generatedYamlKeys(generated));
  return mergeMarked(withoutConflicts, generated);
}

// Codex users add keys to this table (headers, query parameters), so a re-run
// keeps them. Every other generated table is replaced whole.
const USER_EXTENDED_TABLE = 'model_providers.librepool';

// A header names the same table with or without padding, quotes or a comment.
export function tomlHeaderName(name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const segments: string[] = [];
  let current = '';
  let quote = '';
  for (const ch of name) {
    if (quote) {
      if (ch === quote) quote = '';
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      segments.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  segments.push(current.trim());
  return segments.join('.');
}

export function tomlTableHeader(line: string): string | undefined {
  return tomlHeaderName(line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/)?.[1]);
}

export function tomlArrayHeader(line: string): string | undefined {
  return tomlHeaderName(line.match(/^\s*\[\[([^\]]+)\]\]\s*(?:#.*)?$/)?.[1]);
}

function isTomlHeader(line: string): boolean {
  return tomlTableHeader(line) !== undefined || tomlArrayHeader(line) !== undefined;
}

// An array-of-tables entry (`[[providers]]`) has no name of its own; the
// `name = "..."` key inside it is what tools use to tell entries apart.
function tomlEntryName(lines: string[]): string | undefined {
  const continued = tomlContinuations(lines);
  for (const [index, line] of lines.entries()) {
    const value = continued[index] ? null : line.match(/^\s*name\s*=\s*(?:"([^"]*)"|'([^']*)')/);
    if (value) return value[1] ?? value[2];
  }
  return undefined;
}

// Marks the lines that continue a multi-line string, array or inline table:
// whatever they look like, they are part of a value, not a header or a key.
export function tomlContinuations(lines: string[]): boolean[] {
  const token = /#.*|"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|[[{\]}]/g;
  const closing: Record<string, RegExp> = { '"""': /(?:\\.|[^\\])*?"""/y, "'''": /.*?'''/y };
  let quote = '';
  let depth = 0;
  return lines.map((line) => {
    const continued = quote !== '' || depth > 0;
    let at = 0;
    while (at < line.length) {
      if (quote) {
        closing[quote].lastIndex = at;
        if (!closing[quote].test(line)) break;
        at = closing[quote].lastIndex;
        quote = '';
        continue;
      }
      token.lastIndex = at;
      const found = token.exec(line)?.[0];
      if (!found) break;
      at = token.lastIndex;
      if (found === '"""' || found === "'''") quote = found;
      else if (found === '[' || found === '{') depth += 1;
      else if (found === ']' || found === '}') depth -= 1;
    }
    return continued;
  });
}

// Splits a document into its root region and one block per header, each block
// running up to the next header.
export function tomlBlocks(lines: string[]): string[][] {
  const continued = tomlContinuations(lines);
  const blocks: string[][] = [[]];
  lines.forEach((line, index) => {
    if (!continued[index] && isTomlHeader(line)) blocks.push([]);
    blocks[blocks.length - 1].push(line);
  });
  return blocks;
}

function isTomlMarkerLine(line: string): boolean {
  return /^[ \t]*# librepool:(?:start|end)$/.test(line);
}

function trimBlankEdges(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  return lines.slice(start, end);
}

interface TomlSections {
  root: string[];
  tables: string[];
}

function splitTomlSections(generated: string): TomlSections {
  const lines = generated.split(/\r?\n/).filter(line => !isTomlMarkerLine(line));
  const firstTable = lines.findIndex(isTomlHeader);
  if (firstTable < 0) return { root: trimBlankEdges(lines), tables: [] };
  return {
    root: trimBlankEdges(lines.slice(0, firstTable)),
    tables: trimBlankEdges(lines.slice(firstTable)),
  };
}

// The first segment of the key a line assigns, whether bare, quoted or dotted.
function tomlLineKey(line: string): string | undefined {
  const found = line.match(/^\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_-]+))\s*[.=]/);
  return found ? found[1] ?? found[2] ?? found[3] : undefined;
}

// The keys some lines assign, leaving out whatever sits inside a value.
function tomlKeys(lines: string[]): Set<string> {
  const continued = tomlContinuations(lines);
  return new Set(lines.flatMap((line, index) => (continued[index] ? [] : tomlLineKey(line) ?? [])));
}

// What setup does not write itself, and so must keep. The later lines of a
// multi-line value follow the key that opens it.
function tomlUserLines(lines: string[], ownKeys: Set<string>): string[] {
  const continued = tomlContinuations(lines);
  let own = false;
  return trimBlankEdges(lines.filter((line, index) => {
    if (!continued[index]) {
      if (/^\s*(#.*)?$/.test(line)) return true;
      own = ownKeys.has(tomlLineKey(line) ?? '');
    }
    return !own;
  }));
}

// TOML keys written after a `[table]` header belong to that table, so
// generated root-level keys must be inserted BEFORE the first table header of
// the existing file, never appended after it. Generated tables are appended at
// the end, and only root keys that the generated ROOT REGION sets are removed
// from the existing root region. An existing `[[array]]` entry is replaced only
// when a generated entry of the same array carries the same `name` — together
// with the `[array.sub]` tables that belong to it — so the user's other entries
// in that array stay put.
function mergeToml(existing: string, generated: string): string {
  if (!existing.trim() || existing === generated) return generated;
  const { root: generatedRoot, tables: generatedTables } = splitTomlSections(generated);
  const rootKeys = tomlKeys(generatedRoot);
  const tableNames = new Set(generatedTables
    .map(tomlTableHeader)
    .filter((name): name is string => Boolean(name)));
  const arrayEntries = new Set(tomlBlocks(generatedTables)
    .filter(block => block.length && tomlArrayHeader(block[0]))
    .map(block => `${tomlArrayHeader(block[0])}\0${tomlEntryName(block)}`));

  const tail: string[] = [];
  let droppedArray: string | undefined;
  const [existingRoot, ...existingBlocks] = tomlBlocks(
    existing.split(/\r?\n/).filter(line => !isTomlMarkerLine(line)),
  );
  const head = tomlUserLines(existingRoot, rootKeys);
  const generatedBlocks = tomlBlocks(generatedTables).filter(block => block.length);
  const isExtended = (block: string[]): boolean => tomlTableHeader(block[0]) === USER_EXTENDED_TABLE;
  const ownKeys = tomlKeys(generatedBlocks.find(isExtended) ?? []);
  const userLines: string[] = [];
  for (const block of existingBlocks) {
    const table = tomlTableHeader(block[0]);
    const array = tomlArrayHeader(block[0]);
    const name = table ?? array ?? '';
    if (droppedArray && name.startsWith(`${droppedArray}.`)) continue;
    droppedArray = undefined;
    if (table && tableNames.has(table)) {
      if (table === USER_EXTENDED_TABLE) userLines.push(...tomlUserLines(block.slice(1), ownKeys));
      continue;
    }
    if (array && arrayEntries.has(`${array}\0${tomlEntryName(block)}`)) {
      droppedArray = array;
      continue;
    }
    tail.push(...block);
  }

  const wrap = (lines: string[]): string[] => (lines.length
    ? ['# librepool:start', ...lines, '# librepool:end']
    : []);
  const tables = generatedBlocks.flatMap(block => (
    isExtended(block) ? [...trimBlankEdges(block), ...userLines, ''] : block
  ));
  const sections = [head, wrap(generatedRoot), tail, wrap(trimBlankEdges(tables))]
    .map(lines => trimBlankEdges(lines).join('\n').replace(/\n{3,}/g, '\n\n'))
    .filter(Boolean);
  return `${sections.join('\n\n')}\n`;
}

// Normalize an env line the way the server's parseDotEnv does (#640): trim
// leading whitespace, strip a leading `export `, and trim the key around `=`.
// Returns null for blank/comment/valueless lines so they pass through.
function envLineKey(line: string): string | null {
  const trimmed = line.trimStart();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const separator = trimmed.indexOf('=');
  if (separator < 1) return null;
  let key = trimmed.slice(0, separator).trim();
  if (/^export\s/.test(key)) key = key.slice(6).trim();
  return key || null;
}

function mergeEnv(existing: string, generated: string): string {
  const replacements = new Map<string, string>();
  for (const line of generated.split(/\r?\n/)) {
    const key = envLineKey(line);
    if (key) replacements.set(key, line);
  }
  // An absent or empty file has no lines: splitting '' yields [''] and that
  // empty line survived as a blank first line in every freshly written .env.
  // Trailing blank lines go too, or an appended key lands after a gap.
  const lines = existing.trim() ? existing.replace(/(?:\r?\n)+$/, '').split(/\r?\n/) : [];
  const seen = new Set<string>();
  const output = lines.map(line => {
    const key = envLineKey(line);
    if (!key) return line;
    const replacement = replacements.get(key);
    if (!replacement) return line;
    seen.add(key);
    // Keep an existing `export ` prefix so a sourced .env still exports the
    // updated key to child processes.
    return /^\s*export\s/.test(line) ? `export ${replacement}` : replacement;
  });
  for (const [key, line] of replacements) {
    if (!seen.has(key)) output.push(line);
  }
  return `${output.filter((line, index) => line || index < output.length - 1).join('\n')}\n`;
}

export function renderFile(file: GeneratedFile, existing = ''): string {
  // A UTF-8 BOM is not part of any document, but every parser here treats it as
  // content: jsonc-parser sees a stray token, and the line-based YAML merges no
  // longer recognise a key on the first line, so they append a duplicate
  // (#1204). Strip it once for every format; the written file has no BOM.
  const source = existing.charCodeAt(0) === 0xfeff ? existing.slice(1) : existing;
  if (file.format === 'json') return mergeJson(source, file.value ?? {}, file.arrays);
  if (file.format === 'env') return mergeEnv(source, file.content ?? '');
  if (file.format === 'yaml-entries') return mergeYamlDocument(source, file.value ?? {}, true);
  if (file.format === 'yaml') {
    return file.value
      ? mergeYamlDocument(source, file.value)
      : mergeYaml(source, file.content ?? '');
  }
  return mergeToml(source, file.content ?? '');
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export interface ApplyResult {
  path: string;
  changed: boolean;
  backupPath?: string;
  rendered: string;
  previous: string;
}

interface PlannedWrite extends ApplyResult {
  file: GeneratedFile;
  /** Whether `destination` exists: a dangling symlink's target does not yet. */
  destinationExists: boolean;
  /** Path actually written to: the symlink target when `path` is a link. */
  destination: string;
}

// A dangling symlink has existsSync() === false but must still be written
// through, so dotfiles setups that link first and let the tool create the
// target keep their link (#1203). Relative link targets resolve against the
// link's directory, and chains are followed hop by hop so a link to a link to
// a file updates the final target instead of replacing an intermediate link.
const MAX_SYMLINK_HOPS = 40;

function resolveDestination(filePath: string): string {
  const seen = new Set<string>();
  let current = filePath;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    let stats: fs.Stats;
    try {
      stats = fs.lstatSync(current);
    } catch {
      // Missing target: write here so the link keeps pointing at it.
      return current;
    }
    if (!stats.isSymbolicLink()) return current;
    if (seen.has(current)) {
      // Nothing can be written through a cycle, and renaming over one of its
      // links would destroy the user's setup, so refuse instead (#1203).
      throw new Error(`Cannot write ${filePath}: symlink cycle through ${current}`);
    }
    seen.add(current);
    let target: string;
    try {
      target = fs.readlinkSync(current);
    } catch (error) {
      // `current` was just confirmed to be a link, so a failing readlink leaves
      // an unresolved link; never return one as a write destination.
      throw new Error(`Cannot write ${filePath}: cannot read symlink ${current}: ${(error as Error).message}`);
    }
    current = path.resolve(path.dirname(current), target);
  }
  // A chain this long is pathological and `current` is still a link, so refuse
  // as for a cycle instead of renaming over it (#1203).
  throw new Error(`Cannot write ${filePath}: symlink chain longer than ${MAX_SYMLINK_HOPS} hops at ${current}`);
}

function planGeneratedFile(file: GeneratedFile): PlannedWrite {
  const destination = resolveDestination(file.path);
  const destinationExists = destination === file.path ? fs.existsSync(file.path) : fs.existsSync(destination);
  const previous = destinationExists ? fs.readFileSync(destination, 'utf8') : '';
  const rendered = renderFile(file, previous);
  return {
    file,
    destinationExists,
    destination,
    path: file.path,
    changed: rendered !== previous,
    rendered,
    previous,
  };
}

interface StagedWrite {
  plan: PlannedWrite;
  destination: string;
  temporary: string;
  mode: number;
  backup?: string;
}

// Stage every file before replacing any. A locked destination on Windows can
// still fail at rename time, so restore earlier writes in reverse order.
export function applyGeneratedFiles(files: GeneratedFile[], dryRun: boolean): ApplyResult[] {
  const plans = files.map(planGeneratedFile);
  const staged: StagedWrite[] = [];
  const committed: StagedWrite[] = [];
  try {
    for (const plan of plans) {
      if (dryRun || !plan.changed) continue;
      // Preserve symlinked dotfiles (including dangling ones, #1203) and the
      // permission mode of existing files.
      const destination = plan.destination;
      const mode = plan.file.sensitive ? 0o600 : plan.destinationExists ? fs.statSync(destination).mode & 0o777 : 0o644;
      fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
      const temporary = destination + '.librepool-' + randomUUID() + '.tmp';
      const write: StagedWrite = { plan, destination, temporary, mode };
      staged.push(write);
      fs.writeFileSync(temporary, plan.rendered, { flag: 'wx', mode });
      if (plan.destinationExists) {
        const backup = plan.path + '.backup-' + timestamp() + '-' + randomUUID().slice(0, 8);
        fs.copyFileSync(destination, backup, fs.constants.COPYFILE_EXCL);
        write.backup = backup;
        if (plan.file.sensitive) fs.chmodSync(backup, 0o600);
      }
    }
    for (const write of staged) {
      const { plan, destination } = write;
      if (plan.destinationExists ? fs.readFileSync(destination, 'utf8') !== plan.previous : fs.existsSync(destination)) {
        throw new Error('Configuration changed during setup: ' + plan.path);
      }
      fs.renameSync(write.temporary, destination);
      committed.push(write);
      plan.backupPath = write.backup;
    }
    return plans.map(({ file: _file, destination: _destination, destinationExists: _destinationExists, ...result }) => result);
  } catch (error) {
    const rollbackFailures: string[] = [];
    for (const { plan, destination, temporary, mode, backup } of committed.reverse()) {
      try {
        // Leave a concurrent external edit intact, along with the recovery backup.
        if (fs.readFileSync(destination, 'utf8') !== plan.rendered) continue;
        if (backup) {
          fs.copyFileSync(backup, temporary);
          // copyFileSync creates a fresh temporary with default umask perms; the
          // backup was staged at the destination's mode (0600 for sensitive
          // files), and a restore must not loosen it (#664).
          fs.chmodSync(temporary, mode);
          fs.renameSync(temporary, destination);
        } else {
          fs.unlinkSync(destination);
        }
      } catch (rollbackError) {
        // A destination that vanished, is locked or unreadable must not mask
        // the original failure or abandon the rest of the rollback (#277).
        // Keep its recovery backup (if any) and report the path below.
        const reason = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        rollbackFailures.push(`${plan.path}${backup ? ` (backup kept at ${backup})` : ''}: ${reason}`);
      }
    }
    if (rollbackFailures.length && error instanceof Error) {
      error.message += `; rollback failed for ${rollbackFailures.join('; ')}`;
    }
    throw error;
  } finally {
    for (const { temporary } of staged) fs.rmSync(temporary, { force: true });
  }
}

export function applyGeneratedFile(file: GeneratedFile, dryRun: boolean): ApplyResult {
  return applyGeneratedFiles([file], dryRun)[0];
}

export function printDryRunDiff(result: ApplyResult): string {
  const oldLines = result.previous.split(/\r?\n/);
  const newLines = result.rendered.split(/\r?\n/);
  const lines = [`--- ${result.path}`, `+++ ${result.path}`];
  if (!result.previous) {
    lines.push(...newLines.map(line => `+${line}`));
    return lines.join('\n');
  }
  const prefix = oldLines.findIndex((line, index) => line !== newLines[index]);
  const changedAt = prefix < 0 ? oldLines.length : prefix;
  lines.push(`@@ line ${changedAt + 1} @@`);
  lines.push(...oldLines.slice(changedAt).map(line => `-${line}`));
  lines.push(...newLines.slice(changedAt).map(line => `+${line}`));
  return lines.join('\n');
}
