/**
 * Test support: the entry of a separate Node process that runs the server's own storage code (see
 * storageProcessWorker.ts). A spec forks it to get a second server process on the same database: its own pool, its
 * own shard body cache, nothing in memory shared with the spec or with another such process.
 *
 * The server's TypeScript (decorators included) is compiled on load by the swc the test runner already uses, and
 * `src/...` imports resolve as the build maps them. Nothing is built ahead of time, so the process always runs the
 * source under test.
 */
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { transformSync } from '@swc/core';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

// Extensionless relative and `src/` imports name a TypeScript file (or a directory's index.ts).
function typescriptFile(path) {
  for (const candidate of [path + '.ts', join(path, 'index.ts')]) if (existsSync(candidate)) return candidate;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parent = context.parentURL ? dirname(fileURLToPath(context.parentURL)) : root;
    const local = specifier.startsWith('src/')
      ? join(root, specifier)
      : specifier.startsWith('.')
        ? join(parent, specifier)
        : undefined;
    const file = local && typescriptFile(local);
    if (file) return { url: pathToFileURL(file).href, format: 'commonjs', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context);
    const filename = fileURLToPath(url);
    const { code } = transformSync(readFileSync(filename, 'utf8'), {
      filename,
      module: { type: 'commonjs' },
      jsc: {
        target: 'es2022',
        parser: { syntax: 'typescript', decorators: true },
        transform: { legacyDecorator: true, decoratorMetadata: true },
      },
    });
    return { format: 'commonjs', source: code, shortCircuit: true };
  },
});

createRequire(import.meta.url)('./storageProcessWorker.ts');
