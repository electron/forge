import { existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';

import { getPackageInfo } from './utils';

/**
 * Filters out non-unique items in an array.
 */
function filterDupes<T>(arr: readonly T[]): T[] {
  return Array.from(new Set(arr));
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
  // type-checked by `yarn build` and editors pick up the right options.
  const specDirs = packages
    .map((pkg) => path.join(pkg.path, 'spec'))
    .filter((specDir) => existsSync(specDir));

  // packages/tsconfig.json builds the packages. The spec projects reference
  // it as a whole, so it can't reference them back; the root tsconfig.json
  // builds both.
  const solution = (dir: string, projectPaths: string[]) => ({
    files: [],
    references: projectPaths.map((projectPath) => ({
      path: path.relative(dir, projectPath),
    })),
  });

  await Promise.all([
    fs.writeFile(
      path.join(PACKAGES_DIR, 'tsconfig.json'),
      JSON.stringify(
        {
          // A referenced project must be composite, even one with no files.
          compilerOptions: { composite: true },
          ...solution(
            PACKAGES_DIR,
            packages.map((pkg) => pkg.path),
          ),
        },
        null,
        2,
      ),
    ),
    fs.writeFile(
      path.join(ROOT_DIR, 'tsconfig.json'),
      JSON.stringify(solution(ROOT_DIR, [PACKAGES_DIR, ...specDirs]), null, 2),
    ),
  ]);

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
      const tsRefs = refs.map((depPkg) => ({
        path: path.relative(pkg.path, depPkg.path),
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
        references: tsRefs,
      };

      // Write the typescript config to the package dir
      const writes = [
        fs.writeFile(
          path.join(pkg.path, 'tsconfig.json'),
          JSON.stringify(tsConfig, undefined, 2),
        ),
      ];

      const specDir = path.join(pkg.path, 'spec');
      if (specDirs.includes(specDir)) {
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
          // Specs import their own package's ../src, other packages' src/
          // by relative path, and other packages by name. Referencing every
          // package makes all of those resolve to build output instead of
          // re-checking src/ with the spec options.
          references: [{ path: path.relative(specDir, PACKAGES_DIR) }],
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
