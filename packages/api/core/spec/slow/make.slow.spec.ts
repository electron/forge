import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { IForgeResolvableMaker } from '@electron-forge/shared-types';
import {
  ensureTestDirIsNonexistent,
  updatePackageJSON,
} from '@electron-forge/test-utils';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { api } from '../../src/api/index';

type EntryKind = 'file' | 'dir' | `symlink -> ${string}`;

/**
 * Maps every path under `root` to its type, and each symlink to its target,
 * without following links.
 */
async function describeTree(root: string): Promise<Record<string, EntryKind>> {
  const tree: Record<string, EntryKind> = {};
  const walk = async (rel: string) => {
    const full = path.join(root, rel);
    const stat = await fs.promises.lstat(full);
    if (stat.isSymbolicLink()) {
      tree[rel] = `symlink -> ${await fs.promises.readlink(full)}`;
    } else if (stat.isDirectory()) {
      if (rel) tree[rel] = 'dir';
      for (const name of await fs.promises.readdir(full)) {
        await walk(rel ? path.join(rel, name) : name);
      }
    } else {
      tree[rel] = 'file';
    }
  };
  await walk('');
  return tree;
}

/**
 * Extracts with the platform's own tool, so the check doesn't rely on the
 * code that made the archive.
 */
function extractZip(zipPath: string, dest: string) {
  if (process.platform === 'darwin') {
    execFileSync('ditto', ['-x', '-k', zipPath, dest]);
  } else if (process.platform === 'win32') {
    // Windows' bsdtar reads zips; Git's GNU tar on PATH does not
    const tar = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'tar.exe',
    );
    execFileSync(tar, ['-xf', zipPath, '-C', dest]);
  } else {
    execFileSync('unzip', ['-q', zipPath, '-d', dest]);
  }
}

describe('Make', () => {
  const dir = path.resolve(import.meta.dirname, '..', 'fixture', 'api-tester');
  let outDir: string;
  let makeDir: string;

  beforeAll(async () => {
    outDir = await ensureTestDirIsNonexistent();
    makeDir = path.join(outDir, 'make');
    await api.package({ dir, outDir });

    return async () => {
      await fs.promises.rm(outDir, { recursive: true, force: true });
    };
  });

  afterEach(async () => {
    await fs.promises.rm(makeDir, { recursive: true, force: true });
  });

  it('makes from a custom outDir without errors', async () => {
    await api.make({ dir, fromPackage: true, outDir });

    // out/make/zip/darwin/arm64/api-tester-darwin-arm64-1.0.0.zip
    const artifactPath = path.join(
      outDir,
      'make',
      'zip',
      process.platform,
      process.arch,
      `api-tester-${process.platform}-${process.arch}-1.0.0.zip`,
    );

    expect(fs.existsSync(artifactPath)).toBe(true);

    // spot check that the zip archive is greater than 50MB
    const { size } = await fs.promises.stat(artifactPath);
    expect(size).toBeGreaterThan(50 * 1024 * 1024);
  });

  it('makes a zip that extracts to the packaged app, symlinks included', async () => {
    const [result] = await api.make({
      dir,
      fromPackage: true,
      outDir,
    });
    const zipPath = result.artifacts.find((a) => a.endsWith('.zip'));
    expect(zipPath).toBeDefined();

    const packagedDir = path.join(
      outDir,
      `api-tester-${process.platform}-${process.arch}`,
    );
    // maker-zip zips the .app bundle on macOS and the whole folder elsewhere
    let zipRoot = packagedDir;
    if (process.platform === 'darwin') {
      const [app] = (await fs.promises.readdir(packagedDir)).filter((name) =>
        name.endsWith('.app'),
      );
      zipRoot = path.join(packagedDir, app);
    }

    const extractDir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'forge-zip-roundtrip-'),
    );
    try {
      extractZip(zipPath!, extractDir);
      // `zip -r -y` stores the base folder; on Windows, cross-zip's
      // ZipFile.CreateFromDirectory stores only the folder's contents
      const extracted =
        process.platform === 'win32'
          ? extractDir
          : path.join(extractDir, path.basename(zipRoot));

      if (process.platform === 'darwin') {
        const current = path.join(
          extracted,
          'Contents',
          'Frameworks',
          'Electron Framework.framework',
          'Versions',
          'Current',
        );
        expect(
          (await fs.promises.lstat(current)).isSymbolicLink(),
          'Electron Framework.framework/Versions/Current should be a symlink',
        ).toBe(true);
      }

      expect(await describeTree(extracted)).toEqual(
        await describeTree(zipRoot),
      );
    } finally {
      await fs.promises.rm(extractDir, { recursive: true, force: true });
    }
  });

  it('throws an error when given an unrecognized platform', async () => {
    // @ts-expect-error - we're testing an unrecognized platform
    await expect(api.make({ dir, platform: 'dos' })).rejects.toThrow(
      /invalid platform/,
    );
  });

  it("throws an error when the specified maker doesn't implement isSupportedOnCurrentPlatform()", async () => {
    const makerPath = path.resolve(
      import.meta.dirname,
      '../fixture/maker-incompatible',
    );
    await expect(
      api.make({
        dir,
        overrideTargets: [
          {
            name: makerPath,
          } as IForgeResolvableMaker,
        ],
        fromPackage: true,
      }),
    ).rejects.toThrow(/incompatible with this version/);
  });

  it('throws an error when no makers are configured for the given platform', async () => {
    await expect(
      api.make({
        dir,
        overrideTargets: [
          {
            name: path.resolve(
              import.meta.dirname,
              '../fixture/maker-wrong-platform',
            ),
          } as IForgeResolvableMaker,
        ],
        platform: 'linux',
        fromPackage: true,
      }),
    ).rejects.toThrow(
      'Could not find any make targets configured for the "linux" platform.',
    );
  });

  it.runIf(process.platform === 'darwin')(
    'makes Mac App Store targets',
    async () => {
      await expect(
        api.make({
          dir,
          outDir,
          overrideTargets: [
            import.meta.resolve('@electron-forge/maker-zip'),
            import.meta.resolve('@electron-forge/maker-dmg'),
          ],
          platform: 'mas',
        }),
      ).resolves.toHaveLength(2);
    },
  );

  describe('with Makers', async () => {
    if (process.platform !== 'win32') {
      process.env.DISABLE_SQUIRREL_TEST = 'true';
    }

    const allMakerNames = [
      '@electron-forge/maker-appx',
      '@electron-forge/maker-deb',
      '@electron-forge/maker-dmg',
      '@electron-forge/maker-flatpak',
      '@electron-forge/maker-msix',
      '@electron-forge/maker-rpm',
      '@electron-forge/maker-snap',
      '@electron-forge/maker-squirrel',
      '@electron-forge/maker-wix',
      '@electron-forge/maker-zip',
    ];

    const allMakers = await Promise.all(
      allMakerNames.map(async (name) => ({
        path: import.meta.resolve(name),
        module: await import(name),
      })),
    );

    function getMakers(good: boolean) {
      return allMakers
        .filter(({ module }) => {
          const maker = new module.default();
          return (
            maker.isSupportedOnCurrentPlatform() === good &&
            maker.externalBinariesExist() === good
          );
        })
        .map(({ path: makerPath }) => () => {
          const makerDefinition = {
            name: makerPath,
            platforms: [process.platform],
            config: {},
          };

          if (process.platform === 'win32') {
            (
              makerDefinition.config as Record<string, unknown>
            ).makeVersionWinStoreCompatible = true;
          }

          return makerDefinition;
        });
    }

    const goodMakers = getMakers(true);
    const badMakers = getMakers(false);

    const testMakeTarget = function (
      target: () => { name: string },
      shouldPass: boolean,
    ) {
      describe(`${path.basename(target().name)}`, async () => {
        beforeAll(async () => {
          const original = await updatePackageJSON(dir, async (packageJSON) => {
            return {
              ...packageJSON,
              config: {
                forge: {
                  packagerConfig: {
                    executableName: 'api-tester',
                  },
                  makers: [target() as IForgeResolvableMaker],
                },
              },
            };
          });

          return async () => {
            await updatePackageJSON(dir, (_packageJSON) => {
              return original;
            });
          };
        });

        if (shouldPass) {
          it(`makes the correct artifact`, async () => {
            const outputs = await api.make({ dir, outDir, fromPackage: true });
            for (const outputResult of outputs) {
              for (const output of outputResult.artifacts) {
                expect(fs.existsSync(output)).toEqual(true);
                expect(output).toContain(path.resolve(outDir, 'make'));
              }
            }
          });
        } else {
          it(`fails`, async () => {
            await expect(
              api.make({ dir, outDir, fromPackage: true }),
            ).rejects.toThrow();
          });
        }
      });
    };

    for (const maker of goodMakers) {
      testMakeTarget(maker, true);
    }

    for (const maker of badMakers) {
      testMakeTarget(maker, false);
    }
  });
});
