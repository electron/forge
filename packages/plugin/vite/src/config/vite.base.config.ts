import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { styleText } from 'node:util';

import { requestAppRestart } from '@electron-forge/core-utils/restart';

import type { AddressInfo } from 'node:net';
import type { ConfigEnv, Plugin, UserConfig, ViteDevServer } from 'vite';

export const external = [
  'electron',
  'electron/common',
  ...builtinModules.map((m) => [m, `node:${m}`]).flat(),
];

// Used for hot reload after preload scripts.
const viteDevServers: Record<string, ViteDevServer> = {};
export const viteDevServerUrls: Record<string, string> = {};

export function getBuildConfig(env: ConfigEnv<'build'>): UserConfig {
  const { root, mode, command } = env;

  return {
    root,
    mode,
    build: {
      // Prevent multiple builds from interfering with each other.
      emptyOutDir: false,
      // 🚧 Multiple builds may conflict.
      outDir: '.vite/build',
      watch: command === 'serve' ? { exclude: '**/.git/**' } : null,
      minify: command === 'build',
    },
    clearScreen: false,
  };
}

/**
 * The output options a user config gives. Vite 8 reads `build.rolldownOptions`
 * and treats `build.rollupOptions` as its deprecated alias, ignoring the alias
 * when both are set.
 */
export function getUserOutput(userConfig: UserConfig) {
  const build = userConfig.build;
  return (build?.rolldownOptions ?? build?.rollupOptions)?.output;
}

/**
 * Main and preload are built in Vite's `ssr` environment, which reads
 * `ssr.resolve` and ignores the top-level `resolve`. Carry a user's top-level
 * `conditions` / `mainFields` over so configs written for the old browser
 * builds keep resolving the same way, unless they set `ssr.resolve` already.
 * `previous` holds the lists Forge itself used to put before the user's.
 */
export function carryResolveToSsr(
  config: UserConfig,
  userConfig: UserConfig,
  previous: { conditions?: string[]; mainFields?: string[] } = {},
) {
  for (const key of ['conditions', 'mainFields'] as const) {
    const value = userConfig.resolve?.[key];
    if (value && userConfig.ssr?.resolve?.[key] == null) {
      config.ssr ??= {};
      config.ssr.resolve = {
        ...config.ssr.resolve,
        [key]: [...(previous[key] ?? []), ...value],
      };
    }
  }
}

export function getDefineKeys(names: string[]) {
  const define: { [name: string]: VitePluginRuntimeKeys } = {};

  // change name from kebab case to upper snake case to agree with vite:define plugin
  // this allows the VitePluginRendererConfig entries to contain names with dashes

  return names.reduce((acc, name) => {
    const NAME = name.toUpperCase().replaceAll('-', '_');
    const keys: VitePluginRuntimeKeys = {
      VITE_DEV_SERVER_URL: `${NAME}_VITE_DEV_SERVER_URL`,
      VITE_NAME: `${NAME}_VITE_NAME`,
    };

    return { ...acc, [name]: keys };
  }, define);
}

export function getBuildDefine(env: ConfigEnv<'build'>) {
  const { command, forgeConfig } = env;
  const names = forgeConfig.renderer
    .filter(({ name }) => name != null)
    .map(({ name }) => name!);
  const defineKeys = getDefineKeys(names);
  const define = Object.entries(defineKeys).reduce(
    (acc, [name, keys]) => {
      const { VITE_DEV_SERVER_URL, VITE_NAME } = keys;
      const def = {
        [VITE_DEV_SERVER_URL]:
          command === 'serve'
            ? JSON.stringify(viteDevServerUrls[VITE_DEV_SERVER_URL])
            : undefined,
        [VITE_NAME]: JSON.stringify(name),
      };
      return { ...acc, ...def };
    },
    {} as Record<string, any>,
  );

  return define;
}

/**
 * Resolve the host to use in the dev server URL exposed to the main process.
 * Wildcard hosts (`true`, `0.0.0.0`, `::`) are mapped to `localhost` since the
 * main process runs on the same machine and wildcard addresses are not
 * reliably loadable in Chromium.
 */
function resolveDevHost(host: string | boolean | undefined): string {
  if (typeof host !== 'string' || host === '0.0.0.0' || host === '::') {
    return 'localhost';
  }
  // IPv6 literals must be bracketed in URLs.
  return host.includes(':') ? `[${host}]` : host;
}

export function pluginExposeRenderer(name: string): Plugin {
  const { VITE_DEV_SERVER_URL } = getDefineKeys([name])[name];

  return {
    name: '@electron-forge/plugin-vite:expose-renderer',
    configureServer(server) {
      // Expose server for preload scripts hot reload.
      viteDevServers[name] = server;

      server.httpServer?.once('listening', () => {
        const addressInfo = server.httpServer?.address() as AddressInfo;
        // Expose env constant for main process use.
        viteDevServerUrls[VITE_DEV_SERVER_URL] =
          `http://${resolveDevHost(server.config.server.host)}:${addressInfo?.port}`;
      });
    },
  };
}

export function pluginHotRestart(command: 'reload' | 'restart'): Plugin {
  let builtOnce = false;

  return {
    name: `@electron-forge/plugin-vite:hot-${command}`,
    closeBundle(error) {
      const isRebuild = builtOnce;
      builtOnce = true;

      // Rollup passes the build error here before rethrowing it. The bundle on
      // disk is stale in that case, so reloading or restarting would silently
      // run the previous build's code.
      if (error) return;

      if (command === 'reload') {
        for (const server of Object.values(viteDevServers)) {
          // Preload scripts hot reload.
          server.ws.send({ type: 'full-reload' });
        }
      } else if (command === 'restart' && !requestAppRestart() && isRebuild) {
        // The first build finishes before the app is spawned, so only a rebuild
        // that fails to reach it is worth warning about.
        console.warn(
          styleText(
            'yellow',
            '[@electron-forge/plugin-vite] Rebuilt the main process bundle, but the running app was not restarted, so it is still running the previous code.',
          ),
        );
      }
    },
  };
}

const ASSET_MIME_TYPES: Record<string, string> = {
  '.apng': 'image/apng',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.icns': 'image/icns',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.otf': 'font/otf',
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.wasm': 'application/wasm',
};

// Matches `new URL('./file', import.meta.url)` with a plain string literal,
// the pattern Vite documents for importing assets by URL.
const ASSET_IMPORT_META_URL_RE =
  /\bnew\s+URL\s*\(\s*('[^'\n]+'|"[^"\n]+"|`[^`$\n]+`)\s*,\s*import\.meta\.url\s*(?:,\s*)?\)/g;

/**
 * Main and preload targets build in Vite's `ssr` environment, where Vite's own
 * `new URL(..., import.meta.url)` asset handling does not run (it only applies
 * to client environments). Left alone, the expression would point next to the
 * bundle at a file that was never written. Inline the asset as a `data:` URL
 * instead, as the library builds these targets used to be built with did. A
 * `data:` URL also works in sandboxed preloads, which have no file path to
 * resolve against.
 */
export function pluginAssetImportMetaUrl(): Plugin {
  return {
    name: '@electron-forge/plugin-vite:asset-import-meta-url',
    async transform(code, id) {
      if (!code.includes('new URL') || !code.includes('import.meta.url')) {
        return null;
      }
      const importer = id.split('?')[0];
      let result = '';
      let last = 0;
      for (const match of code.matchAll(ASSET_IMPORT_META_URL_RE)) {
        const url = match[1].slice(1, -1);
        // Leave absolute URLs (`data:`, `https:`, `file:`...) alone.
        if (/^[a-z][a-z\d+.-]*:/i.test(url)) continue;
        const filePath = url.split(/[?#]/)[0];
        // Read the URL the way the browser would, as a file relative to the
        // importer, with no index, package.json or extension lookup, so
        // `new URL('.', import.meta.url)` keeps naming the directory. Only an
        // alias or root-relative path that names no such file goes through
        // Vite's resolver.
        if (filePath === '' || filePath.endsWith('/')) continue;
        let file: string | undefined = path.resolve(
          path.dirname(importer),
          filePath,
        );
        if (!fs.existsSync(file) && !/^\.\.?(\/|$)/.test(filePath)) {
          file = (await this.resolve(filePath, importer))?.id.split('?')[0];
        }
        if (!file || !path.isAbsolute(file)) continue;
        if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
        this.addWatchFile(file);
        const mime =
          ASSET_MIME_TYPES[path.extname(file).toLowerCase()] ??
          'application/octet-stream';
        const data = fs.readFileSync(file).toString('base64');
        result +=
          code.slice(last, match.index) +
          `new URL(${JSON.stringify(`data:${mime};base64,${data}`)})`;
        last = match.index + match[0].length;
      }
      if (last === 0) return null;
      return { code: result + code.slice(last), map: null };
    },
  };
}
