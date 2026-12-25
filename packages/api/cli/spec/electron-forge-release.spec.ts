import { api } from '@electron-forge/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runRelease } from '../src/electron-forge-release';

vi.mock(import('@electron-forge/core'), () => ({
  api: { release: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock(import('@electron/get'), () => ({ initializeProxy: vi.fn() }));
vi.mock(import('../src/util/terminate'), () => ({}));

describe('electron-forge-release', () => {
  const originalArgv = process.argv;
  const dir = import.meta.dirname;

  afterEach(() => {
    process.argv = originalArgv;
    vi.clearAllMocks();
  });

  it.each(['before', 'after'])(
    'uses one project when make options appear %s the directory',
    async (order) => {
      const flags = [
        '--from-package',
        '--arch',
        'arm64',
        '--platform',
        'darwin',
        '--targets',
        'zip,dmg',
        '--target',
        'github',
      ];
      process.argv = [
        'node',
        'electron-forge-release.js',
        ...(order === 'before' ? [...flags, dir] : [dir, ...flags]),
      ];
      await runRelease();

      expect(api.release).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          dir,
          publishTargets: ['github'],
          makeOptions: expect.objectContaining({
            dir,
            fromPackage: true,
            arch: 'arm64',
            platform: 'darwin',
            overrideTargets: ['zip', 'dmg'],
          }),
        }),
      );
    },
  );

  it('keeps the current directory and make defaults when resuming a release', async () => {
    process.argv = ['node', 'electron-forge-release.js', '--from-make'];
    await runRelease();

    expect(api.release).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        dir: process.cwd(),
        fromMake: true,
        makeOptions: {
          dir: process.cwd(),
          interactive: true,
          fromPackage: false,
          arch: process.arch,
          platform: process.platform,
        },
      }),
    );
  });
});
