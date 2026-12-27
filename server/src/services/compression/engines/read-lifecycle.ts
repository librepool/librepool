import { z } from 'zod';
import { registerEngine } from '../registry.js';
import { textContent, withTextContent } from '../helpers.js';
import type { CompressionEngine, ToolCallOrigin } from '../types.js';

const READ_TOOLS = new Set(['read', 'read_file', 'view', 'cat', 'open_file', 'get_file']);
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'str_replace_editor', 'apply_patch', 'replace']);
const PATH_KEYS = ['path', 'file_path', 'filepath', 'file', 'target'];
// Arguments that limit a read to part of a file (Claude Code `Read` uses
// offset/limit, `str_replace_editor` view uses view_range).
const RANGE_KEYS = ['offset', 'limit', 'start_line', 'end_line', 'line_start', 'line_end', 'view_range', 'lines', 'range'];

// A shell read's flags sit between the command and its path (`head -n 20 f`,
// `head -n20 f`, `head -c100 f`, `head --lines=20 f`, `cat -n f`,
// `sed -n '1,3p' f`); they are consumed here so the captured group is the
// path, never `-n file` or `20 file`. A bare `-n`/`-c`/`-m`/`-e` takes a value
// only when the next token is a number or a quoted script — `cat -n f` keeps f.
// An unquoted sed script (`sed -n 1,10p f`) is digit-led and contains no
// whitespace or leading dash — consumed too; `cat -n f` keeps f, which does not
// look like a script.
const READ_FLAGS = String.raw`(?:\s+(?:-[ncm]\s+(?:'[^']*'|"[^"]*"|\d[\w,.$/~]*)|--?[a-zA-Z0-9][\w-]*(?:=\S+)?|--))*`;

// sed reads with -n (suppressed auto-print); `sed 's/a/b/' f` and `sed -i … f`
// are transforms, not reads, and their first operand is the script, not a path.
// The flag cluster is consumed here (`-n`, `-rn`, `-En`), followed by the
// script operand (quoted, or digit-led when unquoted), so the captured group is
// the file.
const SED_READ = String.raw`sed(?=\s+-[a-zA-Z]*n)(?:\s+-[a-zA-Z0-9-]+)*\s+(?:'[^']*'|"[^"]*"|\d[^\s]*)`;

// The operand run after the flags runs up to the next command separator, so it
// holds every file of `cat a b`, `cat "a" "b"` and `cat a "b c"` alike; the run
// is tokenized afterwards because quotes (not the regex) decide the operands.
// A newline separates commands exactly like `;` (`cat a\ncat b` reads two
// files), so it starts a new match rather than joining one run.
const READ_COMMAND = new RegExp(
  String.raw`(?:^|[;&|\n]\s*)(?:cat|head|tail|${SED_READ})${READ_FLAGS}\s+([^|;&\n]+)`,
  'g',
);

/** Split an operand run into shell words, honouring single and double quotes. */
function shellWords(run: string): string[] {
  const words: string[] = [];
  let word = '';
  let started = false;
  let quote: string | null = null;
  for (const char of run) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) words.push(word);
      word = '';
      started = false;
    } else {
      word += char;
      started = true;
    }
  }
  if (started) words.push(word);
  return words;
}

/** Every file operand of every cat/head/tail/sed read in a shell command. */
function commandPaths(command: string): string[] {
  const paths: string[] = [];
  for (const match of command.matchAll(READ_COMMAND)) {
    for (const word of shellWords(match[1])) {
      // A redirection ends the operand list (`cat f > out`, `cat f 2>/dev/null`);
      // `out` is not read, and the tokens after it are not files.
      if (/^\d*[<>]/.test(word)) break;
      if (word) paths.push(word);
    }
  }
  return paths;
}

function commandPath(command: string): string | null {
  const paths = [...new Set(commandPaths(command))];
  // A command that reads more than one file returns the combined content, so
  // no single path owns the result; attributing it to the first file would let
  // a later re-read of that file drop the other files (#1142).
  return paths.length === 1 ? paths[0] : null;
}

interface OriginInfo {
  kind: 'read' | 'write';
  path: string;
  /** Which part of the file a read returned; '' for the whole file. */
  range: string;
}

function readRange(args: Record<string, unknown>, explicitPath: string | undefined, command: string): string {
  const parts = RANGE_KEYS.filter(key => args[key] !== undefined && args[key] !== null)
    .map(key => `${key}=${JSON.stringify(args[key])}`);
  if (parts.length > 0) return parts.join('&');
  // A shell read through sed/head/tail returns part of the file; plain cat
  // returns all of it.
  if (!explicitPath && /\b(?:sed|head|tail)\b/.test(command)) return command.replace(/\s+/g, ' ').trim();
  return '';
}

function originInfo(origin: ToolCallOrigin): OriginInfo | null {
  const name = origin.name.toLowerCase();
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(origin.arguments);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    // Shell tools often carry a plain command string.
  }
  const explicitPath = PATH_KEYS.map(key => args[key]).find(value => typeof value === 'string') as string | undefined;
  const command = typeof args.command === 'string' ? args.command : origin.arguments;
  const path = explicitPath ?? commandPath(command);
  if (!path) return null;
  const range = readRange(args, explicitPath, command);
  if (READ_TOOLS.has(name)) return { kind: 'read', path, range };
  // str_replace_editor reads a file with its `view` command.
  if (name === 'str_replace_editor' && args.command === 'view') return { kind: 'read', path, range };
  // Named write tools before the shell heuristic: their arguments carry file
  // content that may mention cat/sed/head/tail (#495).
  if (WRITE_TOOLS.has(name)) return { kind: 'write', path, range: '' };
  if (/\b(?:cat|sed|head|tail)\b/.test(command)) return { kind: 'read', path, range };
  return null;
}

const readLifecycleEngine: CompressionEngine = {
  id: 'read-lifecycle',
  priority: 6,
  lossless: false,
  targets: ['tool-results'],
  configSchema: z.object({ enabled: z.boolean() }).passthrough(),
  apply({ messages, context }) {
    const resultIndexes = new Map<string, number>();
    messages.forEach((message, index) => {
      if (message.role === 'tool' && message.tool_call_id) resultIndexes.set(message.tool_call_id, index);
    });
    const events = [...context.toolCallOrigins.values()]
      .map(origin => ({ origin, info: originInfo(origin), resultIndex: resultIndexes.get(origin.id) }))
      .filter((event): event is typeof event & { info: NonNullable<typeof event.info>; resultIndex: number } =>
        event.info != null && event.resultIndex != null)
      .sort((a, b) => a.origin.messageIndex - b.origin.messageIndex);

    const superseded = new Map<number, string>();
    events.forEach((event, index) => {
      if (event.info.kind !== 'read') return;
      // A write makes every earlier read stale. A later read replaces an
      // earlier one only when it returned at least the same part of the file:
      // reading lines 50-100 says nothing new about lines 1-50.
      const later = events.slice(index + 1).find(candidate =>
        candidate.info.path === event.info.path
        && (candidate.info.kind === 'write'
          || candidate.info.range === ''
          || candidate.info.range === event.info.range));
      if (later) superseded.set(event.resultIndex, event.info.path);
    });

    let readsSuperseded = 0;
    const output = messages.map((message, index) => {
      const path = superseded.get(index);
      const content = textContent(message);
      if (!path || content == null || context.frozenMessageIndexes.has(index)) return message;
      readsSuperseded += 1;
      return withTextContent(message, `[read superseded — "${path}" was re-read or modified later]`);
    });
    return { messages: output, details: { readsSuperseded } };
  },
};

registerEngine(readLifecycleEngine);
