import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';

import { getPackageInfo, type Package } from './utils';

/**
 * Filters out non-unique items in an array.
 */
function filterDupes<T>(arr: readonly T[]): T[] {
  return Array.from(new Set(arr));
}

const SPEC_SOURCE_EXT = /\.(?:[cm]?ts|tsx)$/;
// Module specifiers in `from '…'`, `import '…'`, `import('…')`,
// `require('…')` and `vi.mock('…')`.
const SPECIFIER_RE = /\b(?:from|import|require|mock)\s*\(?\s*['"]([^'"]+)['"]/g;

/**
 * Lists the TypeScript files under a spec dir, skipping fixture node_modules.
 */
async function listSpecSources(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        return entry.name === 'node_modules' ? [] : listSpecSources(entryPath);
      }
      return SPEC_SOURCE_EXT.test(entry.name) ? [entryPath] : [];
    }),
  );
  return nested.flat();
}

(async () => {
  const BASE_TS_CONFIG = JSON.parse(
    await fs.readFile(
      path.resolve(import.meta.dirname, '../tsconfig.base.json'),
      'utf-8',
    ),
  );
  const packages = await getPackageInfo();
  const ROOT_DIR = path.resolve(import.meta.dirname, '..');
  const PACKAGES_DIR = path.resolve(ROOT_DIR, 'packages');

  // Packages with a spec/ dir get a spec/tsconfig.json too, so specs are
  // type-checked by `tsc -b packages` and editors pick up the right options.
  const specPackages = packages.filter((pkg) =>
    existsSync(path.join(pkg.path, 'spec')),
  );

  // Generate a root tsconfig.json for project references. The spec projects
  // come last: they read other packages' build output.
  const rootPackagesConfig = {
    files: [],
    references: [
      ...packages.map((pkg) => pkg.path),
      ...specPackages.map((pkg) => path.join(pkg.path, 'spec')),
    ].map((projectPath) => ({
      path: path.relative(PACKAGES_DIR, projectPath),
    })),
  };

  fs.writeFile(
    path.resolve(import.meta.dirname, '../packages/tsconfig.json'),
    JSON.stringify(rootPackagesConfig, null, 2),
  );

  // Do each package in parallel
  await Promise.all(
    packages.map(async (pkg) => {
      // Carve out a subset of types on the package manifest object
      const pkgManifest = pkg.manifest as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };

      // Figure out which other local packages this package references
      const pkgDeps = [
        pkgManifest.dependencies,
        pkgManifest.devDependencies,
      ].flatMap((deps) => (deps === undefined ? [] : Object.keys(deps)));
      const refs = filterDupes(
        pkgDeps.flatMap((depName) => {
          const depPkg = packages.find(
            (maybeDepPkg) => maybeDepPkg.name === depName,
          );
          return depPkg === undefined ? [] : [depPkg];
        }),
      );

      // Map each package this package references to a typescript project reference
      const tsRefs = (fromDir: string, refPkgs: Package[]) =>
        refPkgs.map((depPkg) => ({
          path: path.relative(fromDir, depPkg.path),
        }));
      const typeRoots = (fromDir: string) => [
        path.relative(fromDir, path.resolve(ROOT_DIR, 'typings')),
        path.relative(
          fromDir,
          path.resolve(ROOT_DIR, 'node_modules', '@types'),
        ),
      ];

      // Create the typescript config object
      const tsConfig = {
        ...BASE_TS_CONFIG,
        compilerOptions: {
          ...BASE_TS_CONFIG.compilerOptions,
          typeRoots: typeRoots(pkg.path),
        },
        references: tsRefs(pkg.path, refs),
      };

      // Write the typescript config to the package dir
      const writes = [
        fs.writeFile(
          path.join(pkg.path, 'tsconfig.json'),
          JSON.stringify(tsConfig, undefined, 2),
        ),
      ];

      if (specPackages.includes(pkg)) {
        const specDir = path.join(pkg.path, 'spec');
        // Specs also import other workspace packages, by name or through a
        // relative path into their src/. Reference those too, so build mode
        // orders them first and maps their sources to build output.
        const specRefs: Package[] = [];
        for (const file of await listSpecSources(specDir)) {
          const source = await fs.readFile(file, 'utf-8');
          for (const [, specifier] of source.matchAll(SPECIFIER_RE)) {
            const target = specifier.startsWith('.')
              ? packages.find((p) =>
                  path
                    .resolve(path.dirname(file), specifier)
                    .startsWith(p.path + path.sep),
                )
              : packages.find(
                  (p) =>
                    specifier === p.name || specifier.startsWith(`${p.name}/`),
                );
            if (target !== undefined && target !== pkg) {
              specRefs.push(target);
            }
          }
        }
        const { exclude: _exclude, ...baseWithoutExclude } = BASE_TS_CONFIG;
        const specTsConfig = {
          ...baseWithoutExclude,
          compilerOptions: {
            ...BASE_TS_CONFIG.compilerOptions,
            // Specs import ../src without file extensions, which node16
            // resolution rejects in ESM packages. Vitest resolves them like
            // a bundler does.
            module: 'preserve',
            moduleResolution: 'bundler',
            rootDir: '.',
            // Type-check only. Build mode still writes a tsconfig.tsbuildinfo
            // into outDir, so keep that out of the package and its dist/.
            noEmit: true,
            outDir: path.relative(
              specDir,
              path.join(
                ROOT_DIR,
                'node_modules',
                '.cache',
                'forge-spec-tsc',
                path.relative(PACKAGES_DIR, pkg.path),
              ),
            ),
            typeRoots: typeRoots(specDir),
          },
          // Package-root declaration files, such as the vite plugin's
          // forge-vite-env.d.ts, aren't part of the package's src/ project.
          include: ['**/*', '../*.d.ts'],
          // Referencing the package makes ../src imports resolve to its build
          // output instead of re-checking src/ with the spec options.
          references: [
            { path: '..' },
            ...tsRefs(specDir, filterDupes([...refs, ...specRefs])),
          ],
        };
        writes.push(
          fs.writeFile(
            path.join(specDir, 'tsconfig.json'),
            JSON.stringify(specTsConfig, undefined, 2),
          ),
        );
      }

      return Promise.all(writes);
    }),
  );
})().catch(console.error);
