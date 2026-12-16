import * as zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { Writable } from 'node:stream';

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

vi.mock(import('node:fs'), async (importOriginal) => {
  const mod = await importOriginal();

  return {
    ...mod,
    createWriteStream: vi.fn().mockImplementation(() => {
      return new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
    }),
  };
});

const zlibMock = vi.hoisted(() => ({
  zipFilesEnabled: true,
  zipFiles: vi.fn(),
}));

vi.mock('node:zlib', async (importOriginal) => {
  const mod = await importOriginal();
  const { Readable } = await import('node:stream');

  zlibMock.zipFiles.mockImplementation(() =>
    Readable.from(['fake-zip-content']),
  );

  return {
    ...mod,
    get zipFiles() {
      return zlibMock.zipFilesEnabled ? zlibMock.zipFiles : undefined;
    },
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
    zlibMock.zipFilesEnabled = true;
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
    `should generate a zip file for a %s app using cross-zip`,
    async (platform) => {
      zlibMock.zipFilesEnabled = false;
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
      expect(zlibMock.zipFiles).not.toHaveBeenCalled();
      expect(zip).toHaveBeenCalledOnce();
      expect(zip).toHaveBeenCalledWith(
        dir,
        path.join(makeDir, 'zip', platform, targetArch, 'fake-app-1.2.3.zip'),
        expect.anything(),
      );
    },
  );

  it.each([['win32', 'linux'] as const])(
    `should generate a zip file for a %s app using zipFiles`,
    async (platform) => {
      zlibMock.zipFilesEnabled = true;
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

      expect(zip).not.toHaveBeenCalled();
      expect(zlibMock.zipFiles).toHaveBeenCalledOnce();
      const files = vi.mocked(zlib.zipFiles).mock.calls[0][0];

      expect(files).toContainEqual([dir, path.basename(dir)]);

      expect(files).toContainEqual([
        path.join(dir, 'index.js'),
        `${path.basename(dir)}/index.js`,
      ]);

      expect(output).toEqual([
        path.join(makeDir, 'zip', platform, targetArch, 'fake-app-1.2.3.zip'),
      ]);
    },
  );

  it.each([['darwin', 'mas'] as const])(
    `should generate a zip file for a %s app using cross-zip`,
    async (platform) => {
      zlibMock.zipFilesEnabled = false;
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
      expect(zlibMock.zipFiles).not.toHaveBeenCalled();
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

  it.each([['darwin', 'mas'] as const])(
    `should generate a zip file for a %s app using zipFiles`,
    async (platform) => {
      zlibMock.zipFilesEnabled = true;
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

      expect(zip).not.toHaveBeenCalled();
      expect(zlibMock.zipFiles).toHaveBeenCalledOnce();
      const files = vi.mocked(zlib.zipFiles).mock.calls[0][0];

      const zipDir = path.join(darwinDir, 'My Test App.app');

      expect(files).toContainEqual([zipDir, path.basename(zipDir)]);

      expect(files).toContainEqual([
        path.join(zipDir, 'index.js'),
        `${path.basename(zipDir)}/index.js`,
      ]);

      expect(output).toEqual([
        path.join(
          makeDir,
          'zip',
          platform,
          targetArch,
          'fake-darwin-app-1.2.3.zip',
        ),
      ]);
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

        expect(zlibMock.zipFiles).not.toHaveBeenCalled();
        expect(zip).toHaveBeenCalledWith(zipDir, output, expect.anything());
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  );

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
