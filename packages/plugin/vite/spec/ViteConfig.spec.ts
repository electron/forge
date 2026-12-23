import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { external } from '../src/config/vite.base.config';
import ViteConfigGenerator from '../src/ViteConfig';

import type { VitePluginConfig } from '../src/Config';
import type { Plugin } from 'vite';

const configRoot = path.join(import.meta.dirname, 'fixtures/vite-configs');

describe('ViteConfigGenerator', () => {
  it('getBuildConfigs:main', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(configRoot, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.root).toEqual(configRoot);
    expect(buildConfig.mode).toEqual('production');
    expect(buildConfig.build?.emptyOutDir).toBe(false);
    expect(buildConfig.build?.outDir).toEqual('.vite/build');
    expect(buildConfig.build?.watch).toBeNull();
    expect(buildConfig.build?.minify).toBe(true);
    expect(buildConfig.build?.lib && buildConfig.build.lib.entry).toEqual(
      'src/main.js',
    );
    expect(
      buildConfig.build?.lib &&
        (buildConfig.build.lib.fileName as () => string)(),
    ).toEqual('[name].cjs');
    expect(buildConfig.build?.lib && buildConfig.build.lib.formats).toEqual([
      'cjs',
    ]);
    expect(buildConfig.build?.rollupOptions?.external).toEqual([
      ...external,
      'electron/main',
    ]);
    expect(buildConfig.clearScreen).toBe(false);
    // Hot restart is opt-in, so by default the main config only carries the
    // config validator and the plugin that names entries the way a library
    // build would.
    expect(
      buildConfig.plugins?.map((plugin) => (plugin as Plugin).name),
    ).toEqual([
      '@electron-forge/plugin-vite:asset-import-meta-url',
      '@electron-forge/plugin-vite:validate-main',
      '@electron-forge/plugin-vite:lib-entry-names',
    ]);
    // Only the `process.env` self-defines, since this fixture has no renderers.
    expect(buildConfig.define).toEqual({
      'process.env': 'process.env',
      'global.process.env': 'global.process.env',
      'globalThis.process.env': 'globalThis.process.env',
    });
    // Node resolution now comes from the `ssr` environment's defaults, so the
    // top-level `resolve` (which only configures the `client` environment) is
    // left untouched.
    expect(buildConfig.resolve).toBeUndefined();
  });

  it('getBuildConfigs:main builds as a Node (SSR) target', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(configRoot, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.build?.ssr).toBe(true);
    expect(buildConfig.build?.ssrEmitAssets).toBe(true);
    expect(buildConfig.build?.modulePreload).toBe(false);
    // Everything but `electron` and the Node builtins stays bundled.
    expect(buildConfig.ssr?.noExternal).toBe(true);
    // The `ssr` environment already resolves Node-first, so nothing to override.
    expect(buildConfig.ssr?.resolve).toBeUndefined();
  });

  it('getBuildConfigs:main with type module', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(configRoot, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
      outputFormat: 'es',
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.build?.lib && buildConfig.build.lib.formats).toEqual([
      'es',
    ]);
    expect(
      buildConfig.build?.lib &&
        (buildConfig.build.lib.fileName as () => string)(),
    ).toEqual('[name].mjs');
  });

  it('getBuildConfigs:main adds the hot restart plugin when hotRestart is enabled', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(configRoot, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
      hotRestart: true,
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(
      buildConfig.plugins?.map((plugin) => (plugin as Plugin).name),
    ).toEqual([
      '@electron-forge/plugin-vite:hot-restart',
      '@electron-forge/plugin-vite:asset-import-meta-url',
      '@electron-forge/plugin-vite:validate-main',
      '@electron-forge/plugin-vite:lib-entry-names',
    ]);
  });

  it('getBuildConfigs:main keeps the Node-first lists ahead of a top-level resolve', async () => {
    // Forge used to set `resolve.conditions: ['node']` and Vite appended a
    // user's own list, so carrying a user's list over to `ssr.resolve` keeps
    // that order.
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(
            import.meta.dirname,
            'fixtures/subprocess-build/vite.main.conditions.config.mjs',
          ),
          target: 'main',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.ssr?.resolve?.conditions).toEqual(['node', 'custom']);
  });

  it('getBuildConfigs:preload', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/preload.js',
          config: path.join(configRoot, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.root).toEqual(configRoot);
    expect(buildConfig.mode).toEqual('production');
    expect(buildConfig.build?.emptyOutDir).toBe(false);
    expect(buildConfig.build?.outDir).toEqual('.vite/build');
    expect(buildConfig.build?.watch).toBeNull();
    expect(buildConfig.build?.minify).toBe(true);
    expect(buildConfig.build?.rollupOptions?.external).toEqual([
      ...external,
      'electron/renderer',
    ]);
    expect(buildConfig.build?.rollupOptions?.input).toEqual('src/preload.js');
    expect(buildConfig.build?.rollupOptions?.output).toEqual({
      format: 'cjs',
      codeSplitting: false,
      entryFileNames: '[name].cjs',
      chunkFileNames: '[name].cjs',
      assetFileNames: '[name].[ext]',
    });
    expect(buildConfig.clearScreen).toBe(false);
    // Preload scripts are reloaded, never restarted, regardless of `hotRestart`.
    expect(
      buildConfig.plugins?.map((plugin) => (plugin as Plugin).name),
    ).toEqual([
      '@electron-forge/plugin-vite:hot-reload',
      '@electron-forge/plugin-vite:asset-import-meta-url',
      '@electron-forge/plugin-vite:validate-preload',
    ]);
  });

  it('getBuildConfigs:preload builds as a Node (SSR) target that resolves browser entries', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/preload.js',
          config: path.join(configRoot, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.build?.ssr).toBe(true);
    expect(buildConfig.build?.ssrEmitAssets).toBe(true);
    expect(buildConfig.build?.modulePreload).toBe(false);
    expect(buildConfig.ssr?.noExternal).toBe(true);
    expect(buildConfig.define).toEqual({
      'process.env': 'process.env',
      'global.process.env': 'global.process.env',
      'globalThis.process.env': 'globalThis.process.env',
      'process.env.NODE_ENV': JSON.stringify('production'),
      'global.process.env.NODE_ENV': JSON.stringify('production'),
      'globalThis.process.env.NODE_ENV': JSON.stringify('production'),
      'import.meta.url':
        '(typeof __filename === "string" ? require("url").pathToFileURL(__filename).href : undefined)',
      'import.meta.filename':
        '(typeof __filename === "string" ? __filename : undefined)',
      'import.meta.dirname':
        '(typeof __dirname === "string" ? __dirname : undefined)',
    });
    // Preload scripts are a hybrid environment, so the Node-first defaults of
    // the `ssr` environment are replaced with Vite's browser-first lists.
    expect(buildConfig.ssr?.resolve).toEqual({
      conditions: ['module', 'browser', 'development|production'],
      mainFields: ['browser', 'module', 'jsnext:main', 'jsnext'],
    });
    expect(buildConfig.resolve).toBeUndefined();
  });

  it('getBuildConfigs:preload with type module', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/preload.js',
          config: path.join(configRoot, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
      outputFormat: 'es',
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.build?.rollupOptions?.output).toEqual({
      format: 'es',
      codeSplitting: false,
      entryFileNames: '[name].mjs',
      chunkFileNames: '[name].mjs',
      assetFileNames: '[name].[ext]',
    });
  });

  it('getRendererConfig:renderer', async () => {
    const forgeConfig = {
      build: [],
      renderer: [
        {
          name: 'main_window',
          config: path.join(configRoot, 'vite.renderer.config.mjs'),
        },
      ],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const rendererConfig = (await generator.getRendererConfig())[0];

    expect(rendererConfig.root).toEqual(configRoot);
    expect(rendererConfig.mode).toEqual('production');
    expect(rendererConfig.base).toEqual('./');
    expect(rendererConfig.build?.outDir).toEqual('.vite/renderer/main_window');
    expect(
      rendererConfig.plugins?.map((plugin) => (plugin as Plugin).name),
    ).toEqual([
      '@electron-forge/plugin-vite:expose-renderer',
      '@electron-forge/plugin-vite:validate-renderer',
    ]);
    expect(rendererConfig.resolve).toEqual({ preserveSymlinks: true });
    expect(rendererConfig.clearScreen).toBe(false);
  });
});
