/**
 * Sign a catalog JSON document (mirrors the upstream layout the router's
 * export script references: catalog/src/scripts/sign-catalog.ts).
 *
 * Usage: node scripts/sign-catalog.ts --in <catalog.json> [--out <signed.json>]
 *   --key <private-key-pem>   (defaults to CATALOG_SIGNING_KEY_PATH or
 *                              ./dev-keys/signing-private.pem)
 * With --out, writes the document plus its base64 signature to a sidecar
 * JSON { document, signature }; without it, prints the signature to stdout.
 * The live service signs the exact bytes it serves at request time — this
 * script is for offline/batched signing and verification checks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadPrivateKey, signBytes } from '../src/signing.ts';
import { UsageError, isEntryPoint, parseArgs } from './cli-args.ts';

function usage(): void {
  console.error(
    'Usage: node scripts/sign-catalog.ts --in <catalog.json> [--out <signed.json>] [--key <private-key-pem>]',
  );
}

function main(): void {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), { values: ['in', 'out', 'key'] });
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`error: ${err.message}`);
      usage();
      process.exit(2);
    }
    throw err;
  }
  const inPath = args.value('in');
  if (!inPath) {
    usage();
    process.exit(2);
  }
  const keyPath = args.value('key');
  if (keyPath) process.env.CATALOG_SIGNING_KEY_PATH = path.resolve(keyPath);
  const bytes = fs.readFileSync(inPath);
  const privateKey = loadPrivateKey();
  const signature = signBytes(privateKey, bytes);
  const outPath = args.value('out');
  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        { document: JSON.parse(bytes.toString('utf8')), signature },
        null,
        2,
      ) + '\n',
    );
    console.log(`Signed ${inPath} -> ${outPath}`);
  } else {
    console.log(signature);
  }
}

// Run only as the entry point; the realpath comparison in isEntryPoint keeps
// a symlinked invocation working.
if (isEntryPoint(import.meta.url)) main();
