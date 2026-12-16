import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';

import { writeJson } from '@electron-forge/core-utils';
import type { MakerOptions } from '@electron-forge/maker-base';
import { ForgeArch } from '@electron-forge/shared-types';
import { zip } from 'cross-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MakerZIP } from '../src/MakerZIP';

vi.mock(import('cross-zip'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    // We pass the cross-zip functions through util.promisify, so we need to implement
    // a dummy callback call so that the promise resolves.
    zip: vi.fn().mockImplementation((_in, _out, callback) => {
      callback();
    }),
  };
});

vi.mock(import('@electron-forge/core-utils'), async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    writeJson: vi.fn(),
  };
});

describe('MakerZip', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const dir = path.resolve(import.meta.dirname, 'fixture', 'fake-app');
  const darwinDir = path.resolve(
    import.meta.dirname,
    'fixture',
    'fake-darwin-app',
  );
  const makeDir = path.resolve(os.tmpdir(), 'forge-zip-test');
  const appName = 'My Test App';
  const targetArch = process.arch as ForgeArch;
  const packageJSON = { version: '1.2.3' };

  it.each([['win32', 'linux'] as const])(
    `should generate a zip file for a %s app`,
    async (platform) => {
      const maker = new MakerZIP({}, []);
      maker.ensureFile = vi.fn();
      const output = await maker.make({
        dir,
        makeDir,
        appName,
        targetArch,
        targetPlatform: platform,
        packageJSON,
        forgeConfig: null as any,
      });

      expect(output).toHaveLength(1);
      expect(zip).toHaveBeenCalledOnce();
      expect(zip).toHaveBeenCalledWith(
        dir,
        path.join(makeDir, 'zip', platform, targetArch, 'fake-app-1.2.3.zip'),
        expect.anything(),
      );
    },
  );

  it.each([['darwin', 'mas'] as const])(
    `should generate a zip file for a %s app`,
    async (platform) => {
      const maker = new MakerZIP(
        {
          macUpdateManifestBaseUrl: undefined,
        },
        [],
      );
      maker.prepareConfig(targetArch);
      maker.ensureFile = vi.fn();
      const output = await maker.make({
        dir: darwinDir,
        makeDir,
        appName,
        targetArch,
        targetPlatform: platform,
        packageJSON,
        forgeConfig: null as any,
      });

      expect(output).toHaveLength(1);
      expect(zip).toHaveBeenCalledOnce();
      expect(zip).toHaveBeenCalledWith(
        path.join(darwinDir, 'My Test App.app'),
        path.join(
          makeDir,
          'zip',
          platform,
          targetArch,
          'fake-darwin-app-1.2.3.zip',
        ),
        expect.anything(),
      );
    },
  );

  it.each(['darwin', 'mas'] as const)(
    'uses cross-zip to preserve symlinks in a %s app',
    async (platform) => {
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'forge-zip-link-'));
      try {
        const zipDir = path.join(tempDir, appName + '.app');
        const linkedDir = path.join(zipDir, 'Versions', 'A');
        await mkdir(linkedDir, { recursive: true });
        await symlink(
          linkedDir,
          path.join(zipDir, 'Versions', 'Current'),
          process.platform === 'win32' ? 'junction' : 'dir',
        );

        const maker = new MakerZIP({}, []);
        maker.ensureFile = vi.fn();
        const [output] = await maker.make({
          dir: tempDir,
          makeDir,
          appName,
          targetArch,
          targetPlatform: platform,
          packageJSON,
          forgeConfig: {} as MakerOptions['forgeConfig'],
        });

        expect(zip).toHaveBeenCalledWith(zipDir, output, expect.anything());
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );

  it('requires the zip binary except on Windows', () => {
    const maker = new MakerZIP({}, []);
    expect(maker.requiredExternalBinaries).toEqual(
      process.platform === 'win32' ? [] : ['zip'],
    );
  });

  describe('macUpdateManifestBaseUrl', () => {
    it.each([['win32', 'mas', 'linux'] as const])(
      'should not make a network request on $platform',
      async (platform) => {
        const maker = new MakerZIP(
          {
            macUpdateManifestBaseUrl: 'https://electronjs.org',
          },
          [],
        );
        maker.prepareConfig(targetArch);
        maker.ensureFile = vi.fn();
        const output = await maker.make({
          dir: darwinDir,
          makeDir,
          appName,
          targetArch,
          targetPlatform: platform,
          packageJSON,
          forgeConfig: null as any,
        });

        expect(output).toHaveLength(1);
        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    describe('when making for the darwin platform', () => {
      it('should fetch the current RELEASES.json and write it to disk', async () => {
        const maker = new MakerZIP(
          {
            macUpdateManifestBaseUrl: 'fake://test/foo',
          },
          [],
        );
        maker.prepareConfig(targetArch);
        maker.ensureFile = vi.fn();
        mockFetch.mockResolvedValue(new Response('{}', { status: 200 }));
        await maker.make({
          dir: darwinDir,
          makeDir,
          appName,
          targetArch,
          targetPlatform: 'darwin',
          packageJSON,
          forgeConfig: null as any,
        });

        expect(mockFetch).toHaveBeenCalledOnce();
        expect(writeJson).toHaveBeenCalledWith(expect.anything(), {
          currentRelease: '1.2.3',
          releases: [
            {
              updateTo: {
                name: 'My Test App v1.2.3',
                notes: '',
                pub_date: expect.anything(),
                url: 'fake://test/foo/fake-darwin-app-1.2.3.zip',
                version: '1.2.3',
              },
              version: '1.2.3',
            },
          ],
        });
      });

      it('should generate a valid RELEASES.json manifest with no current file', async () => {
        const maker = new MakerZIP(
          {
            macUpdateManifestBaseUrl: 'fake://test/foo',
          },
          [],
        );
        maker.prepareConfig(targetArch);
        maker.ensureFile = vi.fn();
        mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
        await maker.make({
          dir: darwinDir,
          makeDir,
          appName,
          targetArch,
          targetPlatform: 'darwin',
          packageJSON,
          forgeConfig: null as any,
        });

        expect(mockFetch).toHaveBeenCalledOnce();
        expect(writeJson).toHaveBeenCalledWith(expect.anything(), {
          currentRelease: '1.2.3',
          releases: [
            {
              updateTo: {
                name: 'My Test App v1.2.3',
                notes: '',
                pub_date: expect.anything(),
                url: 'fake://test/foo/fake-darwin-app-1.2.3.zip',
                version: '1.2.3',
              },
              version: '1.2.3',
            },
          ],
        });
      });

      it('should extend the current RELEASES.json manifest if it exists', async () => {
        const maker = new MakerZIP(
          {
            macUpdateManifestBaseUrl: 'fake://test/foo',
            macUpdateReleaseNotes: 'my-notes',
          },
          [],
        );
        maker.prepareConfig(targetArch);
        maker.ensureFile = vi.fn();
        const oneOneOneRelease = {
          version: '1.1.1',
          updateTo: {
            version: '1.1.1',
            name: 'Fun 1.1.1 Release',
            url: 'fake://test/bar',
          },
        };
        mockFetch.mockResolvedValue(
          new Response(
            JSON.stringify({
              currentRelease: '1.1.1',
              releases: [oneOneOneRelease],
            }),
            { status: 200 },
          ),
        );
        await maker.make({
          dir: darwinDir,
          makeDir,
          appName,
          targetArch,
          targetPlatform: 'darwin',
          packageJSON,
          forgeConfig: null as any,
        });

        expect(vi.mocked(writeJson)).toHaveBeenCalledWith(expect.anything(), {
          currentRelease: '1.2.3',
          releases: [
            oneOneOneRelease,
            {
              version: '1.2.3',
              updateTo: {
                version: '1.2.3',
                name: 'My Test App v1.2.3',
                url: 'fake://test/foo/fake-darwin-app-1.2.3.zip',
                notes: 'my-notes',
                pub_date: expect.anything(),
              },
            },
          ],
        });
      });
    });
  });
});
