import type { Request, Response } from 'express';

// Client-supplied JSON is breadth-capped by the express.json limit, but never
// depth-capped by JSON.parse. V8 parses 50,000-deep input happily while
// recursive walkers and JSON.stringify overflow the stack around ~5,000
// (#366). Bound deep recursion in the walkers themselves, and reject
// pathologically deep request bodies once at the parser boundary so values
// that survive into new walkers cannot reach the stack limit either.

/** Recursion budget for schema/message walkers. Real-world payloads sit well
 *  under 20; the ceiling only has to be far below V8's stack limit. */
export const MAX_JSON_WALK_DEPTH = 64;

/** Request-body nesting ceiling, applied iteratively in the parser verify
 *  hook. Generous on purpose: a normal client request sits under 10, and
 *  depth-100 bodies still reach routing (they are bounded by the walkers). */
export const MAX_REQUEST_JSON_DEPTH = 256;

/**
 * Scan raw JSON text for nesting deeper than `maxDepth` without parsing it.
 * Iterative and string-aware, so braces inside string values never count and
 * a 25 MB body does not allocate another object graph. Malformed JSON simply
 * passes through to body-parser's normal parse-error path unless its bracket
 * nesting itself is over the ceiling.
 */
export function jsonNestingExceedsLimit(text: string, maxDepth = MAX_REQUEST_JSON_DEPTH): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (code === 92 /* \ */) escaped = true;
      else if (code === 34 /* " */) inString = false;
      continue;
    }
    if (code === 34) { inString = true; continue; }
    if (code === 123 /* { */ || code === 91 /* [ */) {
      depth += 1;
      if (depth > maxDepth) return true;
    } else if (code === 125 /* } */ || code === 93 /* ] */) {
      if (depth > 0) depth -= 1;
    }
  }
  return false;
}

/**
 * body-parser `verify` hook: reject a too-deep JSON body before JSON.parse.
 * Throws an error shaped like body-parser's own parse failures so the global
 * error handler turns it into the normalized 400 contract.
 */
export function verifyJsonBodyDepth(
  _req: Request,
  _res: Response,
  buf: Buffer,
  encoding: BufferEncoding,
): void {
  const text = buf.toString(encoding || 'utf8');
  if (!jsonNestingExceedsLimit(text)) return;
  const err = Object.assign(new Error('Request body is nested too deeply'), {
    status: 400,
    statusCode: 400,
    type: 'entity.depth.exceeded',
    expose: true,
  });
  throw err;
}

/** Minimal stack-safe JSON writer used only when JSON.stringify overflows on a
 *  pathologically deep value. Values come from JSON.parse, so plain objects,
 *  arrays and primitives cover the graph (no toJSON / Date edge cases). */
function stringifyJsonIterative(root: unknown): string {
  const out: string[] = [];
  type Frame = { kind: 'text'; text: string } | { kind: 'value'; value: unknown };
  const stack: Frame[] = [{ kind: 'value', value: root }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'text') {
      out.push(frame.text);
      continue;
    }
    const value = frame.value;
    if (value === null || value === undefined) { out.push('null'); continue; }
    if (typeof value === 'string') { out.push(JSON.stringify(value)); continue; }
    if (typeof value === 'number') { out.push(Number.isFinite(value) ? String(value) : 'null'); continue; }
    if (typeof value === 'boolean') { out.push(value ? 'true' : 'false'); continue; }
    if (Array.isArray(value)) {
      out.push('[');
      stack.push({ kind: 'text', text: ']' });
      for (let i = value.length - 1; i >= 0; i--) {
        if (i < value.length - 1) stack.push({ kind: 'text', text: ',' });
        stack.push({ kind: 'value', value: value[i] });
      }
      continue;
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => {
        const child = obj[k];
        return child !== undefined && typeof child !== 'function' && typeof child !== 'symbol';
      });
      out.push('{');
      stack.push({ kind: 'text', text: '}' });
      for (let i = keys.length - 1; i >= 0; i--) {
        const key = keys[i]!;
        if (i < keys.length - 1) stack.push({ kind: 'text', text: ',' });
        stack.push({ kind: 'value', value: obj[key] });
        stack.push({ kind: 'text', text: `${JSON.stringify(key)}:` });
      }
      continue;
    }
    out.push('null');
  }
  return out.join('');
}

/**
 * JSON.stringify with a stack-safe fallback for too-deep values. Returns the
 * fallback string for other serialization failures (circular, BigInt) so
 * request paths never turn a client value into an unhandled throw.
 */
export function stringifyJsonSafe(value: unknown, fallback = ''): string {
  try {
    return JSON.stringify(value) ?? fallback;
  } catch (err) {
    if (err instanceof RangeError) {
      try {
        return stringifyJsonIterative(value);
      } catch {
        return fallback;
      }
    }
    return fallback;
  }
}
