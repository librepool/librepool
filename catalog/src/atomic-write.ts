import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Write UTF-8 text atomically: a sibling temp file is written first and
 *  renamed over the target, so a crash or full disk mid-write leaves either
 *  the previous complete file or the new complete file — never a prefix. */
export function writeTextFileAtomic(filePath: string, contents: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`,
  );
  try {
    fs.writeFileSync(tmpPath, contents, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* best effort */
    }
    throw err;
  }
}
