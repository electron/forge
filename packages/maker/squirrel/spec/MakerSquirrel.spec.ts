import path from 'node:path';

import { MakerOptions } from '@electron-forge/maker-base';
import { ForgeArch } from '@electron-forge/shared-types';
import { createWindowsInstaller } from 'electron-winstaller';
import { describe, expect, it, vi } from 'vitest';

import { MakerSquirrel, MakerSquirrelConfig } from '../src/MakerSquirrel';

type MakeFunction = (opts: Partial<MakerOptions>) => Promise<string[]>;

vi.mock(import('electron-winstaller'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    createWindowsInstaller: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock(import('node:fs/promises'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    default: {
      ...mod.default,
      mkdtemp: vi.fn().mockResolvedValue('/tmp/squirrel-maker-mock'),
      cp: vi.fn(),
      rm: vi.fn(),
    },
  };
});

vi.mock(import('@electron-forge/core-utils'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    pathExists: vi.fn().mockResolvedValue(false),
  };
});

// A NuGet package ID: word characters, optionally separated by single dots or
// hyphens. Squirrel additionally can't handle hyphens in the ID.
const VALID_SQUIRREL_ID = /^\w+(\.\w+)*$/;

describe('MakerSquirrel', () => {
  const dir = '/my/test/dir/out';
  const makeDir = path.resolve('/my/test/dir/make');
  const appName = 'My Test App';
  const targetArch: ForgeArch = 'x64';
  const outPath = path.resolve(makeDir, 'squirrel.windows', targetArch);
  const version = '1.2.3';

  async function make(name: string, config: MakerSquirrelConfig = {}) {
    const maker = new MakerSquirrel(config, []);
    maker.ensureDirectory = vi.fn();
    const artifacts = await (maker.make as MakeFunction)({
      dir,
      makeDir,
      appName,
      targetArch,
      packageJSON: { name, version },
      forgeConfig: { packagerConfig: {} } as MakerOptions['forgeConfig'],
    });
    expect(vi.mocked(createWindowsInstaller)).toHaveBeenCalledOnce();
    const winstallerConfig = vi.mocked(createWindowsInstaller).mock.calls[0][0];
    return { artifacts, winstallerConfig };
  }

  it.each([
    ['@scope/app', 'scope_app'],
    ['@my-org/my-app', 'my_org_my_app'],
  ])(
    'should derive a valid NuGet package ID from the scoped name %s',
    async (name, expected) => {
      const { winstallerConfig } = await make(name);

      expect(winstallerConfig.name).toEqual(expected);
      expect(winstallerConfig.name).not.toMatch(/[@/\\]/);
      expect(winstallerConfig.name).toMatch(VALID_SQUIRREL_ID);
    },
  );

  it('should replace hyphens in an unscoped name', async () => {
    const { winstallerConfig } = await make('my-app');

    expect(winstallerConfig.name).toEqual('my_app');
  });

  it('should let a name in the maker config override the default', async () => {
    const { winstallerConfig } = await make('@scope/app', {
      name: 'CustomName',
    });

    expect(winstallerConfig.name).toEqual('CustomName');
  });

  it.each(['my-app', '@scope/app'])(
    'should return artifact paths in the output directory that use the package ID for %s',
    async (name) => {
      const { artifacts, winstallerConfig } = await make(name);

      expect(artifacts).toEqual([
        path.resolve(outPath, 'RELEASES'),
        path.resolve(outPath, `${appName}-${version} Setup.exe`),
        path.resolve(outPath, `${winstallerConfig.name}-${version}-full.nupkg`),
      ]);
      for (const artifact of artifacts) {
        expect(path.dirname(artifact)).toEqual(outPath);
      }
    },
  );
});
