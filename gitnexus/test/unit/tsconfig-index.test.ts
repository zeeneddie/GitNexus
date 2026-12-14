/**
 * `tsconfig` loading for module resolution (#2953).
 *
 * The previous loader read three filenames at the repo root, required `paths`
 * to exist, and kept only `targets[0]`. Each arm here is one of the things that
 * made it unusable for resolution — and the `extends` arms are where the
 * subtlety is, because `baseUrl` and `paths` routinely live in different files.
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadTsconfigIndex,
  tsconfigFor,
} from '../../src/core/ingestion/languages/typescript/tsconfig.js';
import { resolveTsModule } from '../../src/core/ingestion/languages/typescript/module-resolution.js';

const roots: string[] = [];

function repo(files: Readonly<Record<string, string>>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-tsc-'));
  roots.push(root);
  for (const [rel, contents] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

describe('extends chains', () => {
  it('inherits `baseUrl` from the config it extends', async () => {
    const root = repo({
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      'tsconfig.json': JSON.stringify({ extends: './tsconfig.base.json' }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.baseUrl).toBe('src');
  });

  it('resolves own `paths` targets against the INHERITED baseUrl', async () => {
    // The subtle one. This config declares `paths` but no `baseUrl`, so the
    // effective base is the inherited `src`. Resolving the targets against this
    // config's own directory instead loads the right alias pattern and points
    // every target at the wrong place — an alias that silently resolves to
    // nothing, or worse to a same-named file one directory up.
    const root = repo({
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: { paths: { '@/*': ['./features/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.paths[0]?.targets).toEqual(['src/features/*']);
  });

  it('lets an own `baseUrl` win over the inherited one', async () => {
    const root = repo({
      'tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
      'tsconfig.json': JSON.stringify({
        extends: './tsconfig.base.json',
        compilerOptions: { baseUrl: 'app', paths: { '@/*': ['./features/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'app/main.ts');

    expect(scope?.baseUrl).toBe('app');
    expect(scope?.paths[0]?.targets).toEqual(['app/features/*']);
  });

  it('rebases a base config’s `baseUrl` to that config’s own directory', async () => {
    // `extends` does not rebase: `"baseUrl": "."` inside `configs/` means
    // `configs/`, even when extended from the repo root.
    const root = repo({
      'configs/tsconfig.base.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'tsconfig.json': JSON.stringify({ extends: './configs/tsconfig.base.json' }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.baseUrl).toBe('configs');
  });

  it('reads a package-form `extends` out of node_modules when it is installed', async () => {
    // `node_modules` is not INDEXED — it is dependency code, not the
    // repository's own — but that is different from not reading it. A shared
    // internal base is exactly where a monorepo puts the `paths` its packages
    // import through, so refusing to open it loses aliases the repository does
    // declare.
    const root = repo({
      'node_modules/@acme/tsconfig/tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: 'src', paths: { '~/*': ['./shared/*'] } },
      }),
      'tsconfig.json': JSON.stringify({ extends: '@acme/tsconfig' }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    // Resolved relative to the config that DECLARED them, which is tsc's rule
    // and not an artefact of reading from `node_modules`: `extends` never
    // rebases `baseUrl`. So a package base points at its own directory, and
    // that is worth pinning rather than wishing away — it is the reason a
    // published base config rarely contributes aliases a repo's own files
    // resolve through, and why the `@tsconfig/*` family (which sets `target`
    // and `lib`, never `paths`) is a no-op here either way.
    expect(scope?.baseUrl).toBe('node_modules/@acme/tsconfig/src');
    expect(scope?.paths[0]?.targets).toEqual(['node_modules/@acme/tsconfig/src/shared/*']);
  });

  // tsc 7.0.2 on these three trees: TS6053 (file 'pkg/cfg' not found) and nothing inherited for
  // the first, `cfg.json` read for the second, `cfg.json/tsconfig.json` read for the third.
  it.each([
    ['only a file with the name as written', 'pkg/cfg', { cfg: 'written' }, undefined],
    [
      'that file beside one ending in .json',
      'pkg/cfg',
      { cfg: 'written', 'cfg.json': 'json' },
      ['node_modules/pkg/json/*'],
    ],
    [
      'a directory whose name ends in .json',
      'pkg/cfg.json',
      { 'cfg.json/tsconfig.json': 'inside' },
      ['node_modules/pkg/cfg.json/inside/*'],
    ],
  ])('reads a package-form `extends` as tsc does: %s', async (_label, spec, files, expected) => {
    const aliasing = (dir: string) =>
      JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '~/*': [`./${dir}/*`] } } });
    const root = repo({
      ...Object.fromEntries(
        Object.entries(files).map(([file, dir]) => [`node_modules/pkg/${file}`, aliasing(dir)]),
      ),
      'tsconfig.json': JSON.stringify({ extends: spec }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.paths[0]?.targets).toEqual(expected);
  });

  it('keeps the extending config’s own options when the package is not installed', async () => {
    // An un-installed checkout is a shape a static analyser must expect and a
    // compiler may refuse. Degrading to fewer resolutions is correct; inventing
    // a base is not.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        extends: '@tsconfig/node20/tsconfig.json',
        compilerOptions: { baseUrl: 'src' },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');

    expect(scope?.baseUrl).toBe('src');
  });

  it('prefers an exact `paths` pattern over a wildcard that also matches', async () => {
    // `a` and `a*` both match `a` with the same literal prefix length, so
    // sorting on length alone left tsc's exact-wins rule to declaration order.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: { 'a*': ['./wild/*'], a: ['./exact'] },
        },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/main.ts');
    const exact = scope?.paths.find((mapping) => mapping.pattern === 'a');

    expect(exact?.targets).toEqual(['exact']);
  });
});

describe('which config governs a file', () => {
  it('prunes root artifact configs while keeping nested source directories', async () => {
    const root = repo({
      'generated/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'root-artifact' } }),
      'packages/api/generated/tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: 'src' },
      }),
    });
    const index = await loadTsconfigIndex(root);

    expect(tsconfigFor(index, 'generated/main.ts')).toBeNull();
    expect(tsconfigFor(index, 'packages/api/generated/main.ts')?.baseUrl).toBe(
      'packages/api/generated/src',
    );
  });

  it('lets a child config with no baseUrl shadow the root, rather than inheriting it', async () => {
    // The child project declares no `baseUrl`, which in TypeScript means its
    // non-relative specifiers are PACKAGE lookups. Dropping the empty child let
    // `tsconfigFor` fall through to the root and apply the root's aliases to
    // the child's files — inventing a resolution the child never declared.
    const root = repo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { strict: true } }),
    });
    const index = await loadTsconfigIndex(root);

    const child = tsconfigFor(index, 'apps/web/src/main.ts');
    expect(child?.dir).toBe('apps/web');
    expect(child?.baseUrl).toBeNull();
    expect(child?.paths).toEqual([]);

    // The root still governs everything outside that package.
    expect(tsconfigFor(index, 'tools/script.ts')?.baseUrl).toBe('');
  });

  it('takes the nearest config, not the root one', async () => {
    const root = repo({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
      'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: 'src' } }),
    });
    const index = await loadTsconfigIndex(root);

    // A monorepo's per-package config is what governs that package's files;
    // the root config governing them was the old loader's whole model.
    expect(tsconfigFor(index, 'apps/web/src/main.ts')?.baseUrl).toBe('apps/web/src');
    expect(tsconfigFor(index, 'tools/script.ts')?.baseUrl).toBe('');
  });
});

describe('parsing', () => {
  it('reads a config written as JSONC', async () => {
    const root = repo({
      'tsconfig.json': `{
        // the base for absolute imports
        "compilerOptions": {
          /* block */
          "baseUrl": "src",
        },
      }`,
    });

    expect(tsconfigFor(await loadTsconfigIndex(root), 'src/a.ts')?.baseUrl).toBe('src');
  });

  it('keeps every `paths` target, in order', async () => {
    // The old loader kept `targets[0]`, which silently mis-resolves the common
    // `["./src/*", "./generated/*"]` shape.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*', './generated/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/a.ts');

    expect(scope?.paths[0]?.targets).toEqual(['src/*', 'generated/*']);
  });

  it('encodes a repo-root target as the bare `*`', async () => {
    // `"*": ["./*"]` resolves to the repo root itself, so the repo-relative
    // prefix is empty and the suffix is the whole target. `/*` substitutes to
    // `/lib/date`, which `resolveFile` never matches — see the unit assertions
    // in `tsconfig-rebase-target.test.ts` for both path flavours.
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '*': ['./*'], '@/*': ['./src/*'] } },
      }),
    });

    const scope = tsconfigFor(await loadTsconfigIndex(root), 'src/a.ts');

    expect(scope?.paths.find((mapping) => mapping.pattern === '*')?.targets).toEqual(['*']);
    // The common alias is unaffected — only the empty-prefix case changes.
    expect(scope?.paths.find((mapping) => mapping.pattern === '@/*')?.targets).toEqual(['src/*']);
  });

  it('returns null for a repo with no config at all', async () => {
    expect(await loadTsconfigIndex(repo({ 'src/a.ts': '' }))).toBeNull();
  });
});

describe('solution-style tsconfig (references only)', () => {
  // The Vite template: `tsconfig.json` lists no files and only references the
  // real projects, and the alias lives in `tsconfig.app.json`. The nearest
  // config to `src/**` is the solution file, which includes nothing, so
  // resolving against it turned every `@/` import into a package lookup.
  // TypeScript resolves a file against the referenced project that includes it.
  const vite = {
    'frontend/tsconfig.json': JSON.stringify({
      files: [],
      references: [{ path: './tsconfig.app.json' }, { path: './tsconfig.node.json' }],
    }),
    'frontend/tsconfig.app.json': JSON.stringify({
      compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
      include: ['src'],
    }),
    'frontend/tsconfig.node.json': JSON.stringify({ include: ['vite.config.ts'] }),
  };
  const files = new Set([
    'frontend/src/pages/a.tsx',
    'frontend/src/lib/api.ts',
    'frontend/vite.config.ts',
  ]);
  const resolve = async (fromFile: string) =>
    resolveTsModule('@/lib/api', {
      fromFile,
      allFilePaths: files,
      tsconfigs: await loadTsconfigIndex(repo(vite)),
      workspacePackages: null,
    });

  it('resolves an alias through the referenced project that includes the file', async () => {
    expect(await resolve('frontend/src/pages/a.tsx')).toBe('frontend/src/lib/api.ts');
  });

  it('does not lend that alias to a file another referenced project includes', async () => {
    expect(await resolve('frontend/vite.config.ts')).toBeNull();
  });

  it('takes the first referenced project that includes the file, in declaration order', async () => {
    const root = repo({
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.one.json' }, { path: './tsconfig.two.json' }],
      }),
      'tsconfig.one.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '~/*': ['./one/*'] } },
        include: ['src'],
        exclude: ['src/skip'],
      }),
      'tsconfig.two.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '~/*': ['./two/*'] } },
        include: ['src'],
      }),
    });
    const tsconfigs = await loadTsconfigIndex(root);
    const allFilePaths = new Set(['src/a.ts', 'src/skip/b.ts', 'one/x.ts', 'two/x.ts']);
    const from = (fromFile: string) =>
      resolveTsModule('~/x', { fromFile, allFilePaths, tsconfigs, workspacePackages: null });
    expect(from('src/a.ts')).toBe('one/x.ts');
    // Excluded from the first project, so the second one governs it.
    expect(from('src/skip/b.ts')).toBe('two/x.ts');
  });

  it('follows a solution referenced by a solution', async () => {
    const root = repo({
      'tsconfig.json': JSON.stringify({ files: [], references: [{ path: './web' }] }),
      'web/tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }],
      }),
      'web/tsconfig.app.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
        include: ['src'],
      }),
    });
    expect(
      resolveTsModule('@/x', {
        fromFile: 'web/src/a.ts',
        allFilePaths: new Set(['web/src/a.ts', 'web/src/x.ts']),
        tsconfigs: await loadTsconfigIndex(root),
        workspacePackages: null,
      }),
    ).toBe('web/src/x.ts');
  });

  it('prefers a direct reference over one reached through a nested solution', async () => {
    const root = repo({
      'tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './nested' }, { path: './tsconfig.direct.json' }],
      }),
      'nested/tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.deep.json' }],
      }),
      'nested/tsconfig.deep.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '~/*': ['./deep/*'] } },
        include: ['../src'],
      }),
      'tsconfig.direct.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '~/*': ['./direct/*'] } },
        include: ['src'],
      }),
    });
    expect(
      resolveTsModule('~/x', {
        fromFile: 'src/a.ts',
        allFilePaths: new Set(['src/a.ts', 'direct/x.ts', 'nested/deep/x.ts']),
        tsconfigs: await loadTsconfigIndex(root),
        workspacePackages: null,
      }),
    ).toBe('direct/x.ts');
  });

  it('selects a referenced project without include in a directory with a dot', async () => {
    const root = repo({
      'apps/site.com/tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.app.json' }],
      }),
      'apps/site.com/tsconfig.app.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
      }),
    });
    expect(
      resolveTsModule('@/x', {
        fromFile: 'apps/site.com/src/a.ts',
        allFilePaths: new Set(['apps/site.com/src/a.ts', 'apps/site.com/src/x.ts']),
        tsconfigs: await loadTsconfigIndex(root),
        workspacePackages: null,
      }),
    ).toBe('apps/site.com/src/x.ts');
  });

  it('prefers its own reference over a sibling project that also includes the file', async () => {
    const root = repo({
      'packages/shared/tsconfig.json': JSON.stringify({
        files: [],
        references: [{ path: './tsconfig.lib.json' }],
      }),
      'packages/shared/tsconfig.lib.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '~/*': ['src/*'] } },
        include: ['src'],
      }),
      'packages/app-with-long-name/tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '~/*': ['src/*'] } },
        include: ['src', '../shared/src'],
      }),
    });
    expect(
      resolveTsModule('~/x', {
        fromFile: 'packages/shared/src/y.ts',
        allFilePaths: new Set([
          'packages/shared/src/x.ts',
          'packages/shared/src/y.ts',
          'packages/app-with-long-name/src/x.ts',
        ]),
        tsconfigs: await loadTsconfigIndex(root),
        workspacePackages: null,
      }),
    ).toBe('packages/shared/src/x.ts');
  });

  // Without a solution-style nearest config nothing changes: the nearest config
  // governs, also when its include or exclude leaves the file out.
  it.each([
    {
      name: 'monorepo test outside the package include',
      files: {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
        'packages/a/tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
          include: ['src'],
        }),
      },
      all: ['packages/a/src/x.ts', 'packages/a/test/x.test.ts'],
      from: 'packages/a/test/x.test.ts',
      specifier: '@/x',
      expected: 'packages/a/src/x.ts',
    },
    {
      name: 'directory name with a dot, no include',
      files: {
        'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.' } }),
        'apps/site.com/tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
        }),
      },
      all: ['apps/site.com/src/x.ts', 'apps/site.com/src/y.ts'],
      from: 'apps/site.com/src/y.ts',
      specifier: '@/x',
      expected: 'apps/site.com/src/x.ts',
    },
    {
      name: 'file excluded by the root config and included by another project',
      files: {
        'tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } },
          include: ['src'],
          exclude: ['src/**/*.test.ts'],
        }),
        'e2e/tsconfig.json': JSON.stringify({
          compilerOptions: { baseUrl: '.' },
          include: ['../src', '.'],
        }),
      },
      all: ['src/a.ts', 'src/a.test.ts'],
      from: 'src/a.test.ts',
      specifier: '@/a',
      expected: 'src/a.ts',
    },
  ])('keeps the nearest config: $name', async ({ files, all, from, specifier, expected }) => {
    expect(
      resolveTsModule(specifier, {
        fromFile: from,
        allFilePaths: new Set(all),
        tsconfigs: await loadTsconfigIndex(repo(files)),
        workspacePackages: null,
      }),
    ).toBe(expected);
  });

  it('keeps the nearest config when no other project includes the file', async () => {
    const root = repo({
      'tsconfig.json': JSON.stringify({
        compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'] } },
        include: ['src'],
      }),
    });
    const resolved = resolveTsModule('@/a', {
      fromFile: 'scripts/x.ts',
      allFilePaths: new Set(['src/a.ts', 'scripts/x.ts']),
      tsconfigs: await loadTsconfigIndex(root),
      workspacePackages: null,
    });
    expect(resolved).toBe('src/a.ts');
  });
});
