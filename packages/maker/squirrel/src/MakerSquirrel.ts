import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { pathExists } from '@electron-forge/core-utils';
import { MakerBase, MakerOptions } from '@electron-forge/maker-base';
import { ForgePlatform } from '@electron-forge/shared-types';
import {
  convertVersion,
  createWindowsInstaller,
  Options as ElectronWinstallerOptions,
} from 'electron-winstaller';

export interface MakerSquirrelConfig extends Omit<
  ElectronWinstallerOptions,
  'appDirectory' | 'outputDirectory'
> {}

/**
 * Convert a `package.json` name into a package ID that NuGet and Squirrel accept.
 *
 * NuGet rejects the `@` and `/` of scoped names, so `@scope/my-app` becomes
 * `scope_my_app`. Hyphens are replaced as well, since Squirrel can't handle them.
 */
function toSquirrelPackageId(name: string): string {
  return name.replace(/^@/, '').replace(/\//g, '_').replace(/-/g, '_');
}

export default class MakerSquirrel extends MakerBase<MakerSquirrelConfig> {
  name = 'squirrel';

  defaultPlatforms: ForgePlatform[] = ['win32'];

  isSupportedOnCurrentPlatform(): boolean {
    return (
      this.isInstalled('electron-winstaller') &&
      !process.env.DISABLE_SQUIRREL_TEST
    );
  }

  async make({
    dir,
    makeDir,
    targetArch,
    packageJSON,
    appName,
    forgeConfig,
  }: MakerOptions): Promise<string[]> {
    const outPath = path.resolve(makeDir, `squirrel.windows/${targetArch}`);
    await this.ensureDirectory(outPath);

    const tmpFolder = await fs.mkdtemp(
      path.resolve(os.tmpdir(), 'squirrel-maker-'),
    );

    await fs.cp(dir, tmpFolder, { recursive: true });

    try {
      const winstallerConfig: ElectronWinstallerOptions = {
        name:
          typeof packageJSON.name === 'string'
            ? toSquirrelPackageId(packageJSON.name)
            : undefined,
        title: appName,
        noMsi: true,
        exe: `${forgeConfig.packagerConfig.executableName || appName}.exe`,
        setupExe: `${appName}-${packageJSON.version} Setup.exe`,
        ...this.config,
        appDirectory: tmpFolder,
        outputDirectory: outPath,
      };

      await createWindowsInstaller(winstallerConfig);

      const nupkgVersion = convertVersion(packageJSON.version);

      const artifacts = [
        path.resolve(outPath, 'RELEASES'),
        path.resolve(
          outPath,
          winstallerConfig.setupExe || `${appName}Setup.exe`,
        ),
        path.resolve(
          outPath,
          `${winstallerConfig.name}-${nupkgVersion}-full.nupkg`,
        ),
      ];
      const deltaPath = path.resolve(
        outPath,
        `${winstallerConfig.name}-${nupkgVersion}-delta.nupkg`,
      );
      if (
        winstallerConfig.remoteReleases &&
        !winstallerConfig.noDelta &&
        (await pathExists(deltaPath))
      ) {
        artifacts.push(deltaPath);
      }
      const msiPath = path.resolve(
        outPath,
        winstallerConfig.setupMsi || `${appName}Setup.msi`,
      );
      if (!winstallerConfig.noMsi && (await pathExists(msiPath))) {
        artifacts.push(msiPath);
      }
      return artifacts;
    } finally {
      await fs.rm(tmpFolder, { recursive: true, force: true });
    }
  }
}

export { MakerSquirrel };
