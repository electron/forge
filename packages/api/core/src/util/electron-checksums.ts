import path from 'node:path';

import { ElectronDownloadRequestOptions } from '@electron/get';
import {
  getElectronModulePath,
  pathExists,
  readJson,
} from '@electron-forge/core-utils';
import debug from 'debug';

const d = debug('electron-forge:electron-checksums');

// The environment variables that @electron/get reads in place of
// `mirrorOptions` (from the environment, `.npmrc` or package.json config).
const MIRROR_ENV_VAR =
  /^(?:npm_config_|npm_package_config_)?electron_(?:mirror|nightly_?mirror|custom_?dir|custom_?filename|custom_?version)$/i;

function hasMirrorEnv(): boolean {
  return Object.entries(process.env).some(
    ([name, value]) => !!value && MIRROR_ENV_VAR.test(name),
  );
}

/**
 * Fill in `download.checksums` from the `checksums.json` file that ships in
 * the installed `electron` package, so that `@electron/get` does not have to
 * fetch `SHASUMS256.txt` from GitHub every time it packages, even when the
 * Electron zip is already in its cache. This matches what the `electron`
 * package's own install script does.
 *
 * Nothing changes when the user already set `checksums` or
 * `unsafelyDisableChecksums`, when `electron_use_remote_checksums` is set
 * (the same opt-out that `electron`'s install script honours), when the
 * installed package is not the version being packaged or cannot be found,
 * or when a mirror is configured through `mirrorOptions` or the environment,
 * since a mirror can serve custom builds whose zips do not match the
 * upstream checksums.
 */
export async function withInstalledElectronChecksums(
  download: ElectronDownloadRequestOptions | undefined,
  dir: string,
  packageJSON: Parameters<typeof getElectronModulePath>[1],
  electronVersion: string,
): Promise<ElectronDownloadRequestOptions | undefined> {
  if (
    download?.checksums ||
    download?.unsafelyDisableChecksums ||
    download?.mirrorOptions ||
    hasMirrorEnv() ||
    process.env.electron_use_remote_checksums ||
    process.env.npm_config_electron_use_remote_checksums
  ) {
    return download;
  }

  let modulePath: string | undefined;
  try {
    modulePath = await getElectronModulePath(dir, packageJSON);
  } catch (err) {
    d('could not find the installed Electron package', err);
  }
  if (!modulePath) {
    return download;
  }

  const checksumsPath = path.join(modulePath, 'checksums.json');
  if (!(await pathExists(checksumsPath))) {
    d('no checksums.json in', modulePath);
    return download;
  }

  const { version } = await readJson(path.join(modulePath, 'package.json'));
  if (version !== electronVersion) {
    d(
      `installed Electron is ${version}, packaging ${electronVersion}; not using its checksums`,
    );
    return download;
  }

  const checksums: Record<string, string> = await readJson(checksumsPath);
  d('using checksums from', checksumsPath);
  return { ...download, checksums };
}
