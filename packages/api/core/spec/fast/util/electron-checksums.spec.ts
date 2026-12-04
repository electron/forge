import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withInstalledElectronChecksums } from '../../../src/util/electron-checksums.js';

describe('withInstalledElectronChecksums', () => {
  let dir: string;
  const packageJSON = { devDependencies: { electron: '^38.0.0' } };
  const checksums = { 'electron-v38.2.2-darwin-arm64.zip': 'abc123' };

  const installElectron = async (version: string, withChecksums = true) => {
    const moduleDir = path.join(dir, 'node_modules', 'electron');
    await fs.promises.mkdir(moduleDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(moduleDir, 'package.json'),
      JSON.stringify({ name: 'electron', version }),
    );
    if (withChecksums) {
      await fs.promises.writeFile(
        path.join(moduleDir, 'checksums.json'),
        JSON.stringify(checksums),
      );
    }
  };

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'forge-electron-checksums-'),
    );
    await fs.promises.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify(packageJSON),
    );
    vi.stubEnv('electron_use_remote_checksums', '');
    vi.stubEnv('npm_config_electron_use_remote_checksums', '');
    vi.stubEnv('ELECTRON_MIRROR', '');
    vi.stubEnv('npm_config_electron_mirror', '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('uses the checksums shipped with the installed electron package', async () => {
    await installElectron('38.2.2');
    await expect(
      withInstalledElectronChecksums(
        { cacheRoot: '/cache' },
        dir,
        packageJSON,
        '38.2.2',
      ),
    ).resolves.toEqual({ cacheRoot: '/cache', checksums });
  });

  it('keeps checksums the user provided', async () => {
    await installElectron('38.2.2');
    const download = { checksums: { 'other.zip': 'def456' } };
    await expect(
      withInstalledElectronChecksums(download, dir, packageJSON, '38.2.2'),
    ).resolves.toBe(download);
  });

  it('does nothing when checksums are disabled', async () => {
    await installElectron('38.2.2');
    const download = { unsafelyDisableChecksums: true };
    await expect(
      withInstalledElectronChecksums(download, dir, packageJSON, '38.2.2'),
    ).resolves.toBe(download);
  });

  it('does nothing when a mirror is configured', async () => {
    await installElectron('38.2.2');
    const download = {
      mirrorOptions: { mirror: 'https://example.com/electron/' },
    };
    await expect(
      withInstalledElectronChecksums(download, dir, packageJSON, '38.2.2'),
    ).resolves.toBe(download);
  });

  it.each(['ELECTRON_MIRROR', 'npm_config_electron_custom_dir'])(
    'does nothing when %s is set',
    async (name) => {
      await installElectron('38.2.2');
      vi.stubEnv(name, 'https://example.com/electron/');
      await expect(
        withInstalledElectronChecksums(undefined, dir, packageJSON, '38.2.2'),
      ).resolves.toBeUndefined();
    },
  );

  it('does nothing when the electron package is not installed', async () => {
    await expect(
      withInstalledElectronChecksums(undefined, dir, packageJSON, '38.2.2'),
    ).resolves.toBeUndefined();
  });

  it('does nothing when electron_use_remote_checksums is set', async () => {
    await installElectron('38.2.2');
    vi.stubEnv('electron_use_remote_checksums', '1');
    await expect(
      withInstalledElectronChecksums(undefined, dir, packageJSON, '38.2.2'),
    ).resolves.toBeUndefined();
  });

  it('does nothing when the installed version is not the one being packaged', async () => {
    await installElectron('38.2.1');
    await expect(
      withInstalledElectronChecksums(undefined, dir, packageJSON, '38.2.2'),
    ).resolves.toBeUndefined();
  });

  it('does nothing when the installed package has no checksums.json', async () => {
    await installElectron('38.2.2', false);
    await expect(
      withInstalledElectronChecksums(undefined, dir, packageJSON, '38.2.2'),
    ).resolves.toBeUndefined();
  });
});
