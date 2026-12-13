/**
 * Test support: the entry of a separate Node process that runs a whole CFS app (AppModule, as main.ts boots it) on a
 * port of its own (see cfsProcessWorker.ts). A routing spec forks two or more of them to put real CFS processes, each
 * with its own tournament locks, ownership grants and caches, behind the router.
 *
 * As in storageProcess.mjs, the server's TypeScript is compiled on load by the swc the test runner already uses and
 * `src/...` imports resolve as the build maps them, so the process runs the source under test with nothing built.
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

createRequire(import.meta.url)('./cfsProcessWorker.ts');
