import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { external } from '../src/config/vite.base.config';
import ViteConfigGenerator from '../src/ViteConfig';

import type { VitePluginConfig } from '../src/Config';
import type { Plugin } from 'vite';

const configRoot = path.join(import.meta.dirname, 'fixtures/vite-configs');
// Same Vite config files, but in a project whose package.json pins Electron 38.
const electronConfigRoot = path.join(
  import.meta.dirname,
  'fixtures/vite-configs-electron',
);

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
    // Hot restart is opt-in, so the validator is the only default plugin.
    expect(
      buildConfig.plugins?.map((plugin) => (plugin as Plugin).name),
    ).toEqual(['@electron-forge/plugin-vite:validate-main']);
    expect(buildConfig.define).toEqual({});
    expect(buildConfig.resolve).toEqual({
      conditions: ['node'],
      mainFields: ['module', 'jsnext:main', 'jsnext'],
    });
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
      '@electron-forge/plugin-vite:validate-main',
    ]);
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
      '@electron-forge/plugin-vite:validate-preload',
    ]);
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

  it('getBuildConfigs:main derives build.target from the installed Electron version', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(electronConfigRoot, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(
      forgeConfig,
      electronConfigRoot,
      true,
    );
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.build?.target).toEqual('node22.18');
  });

  it('getBuildConfigs:preload derives the Chrome build.target from the installed Electron version', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/preload.js',
          config: path.join(electronConfigRoot, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };
    const generator = new ViteConfigGenerator(
      forgeConfig,
      electronConfigRoot,
      true,
    );
    const buildConfig = (await generator.getBuildConfigs())[0];

    expect(buildConfig.build?.target).toEqual('chrome140');
  });

  it('getRendererConfig:renderer derives build.target from the installed Electron version', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [],
      renderer: [
        {
          name: 'main_window',
          config: path.join(electronConfigRoot, 'vite.renderer.config.mjs'),
        },
      ],
    };
    const generator = new ViteConfigGenerator(
      forgeConfig,
      electronConfigRoot,
      true,
    );
    const rendererConfig = (await generator.getRendererConfig())[0];

    expect(rendererConfig.build?.target).toEqual('chrome140');
  });

  it('leaves build.target unset when the Electron version cannot be resolved', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(configRoot, 'vite.main.config.mjs'),
          target: 'main',
        },
        {
          entry: 'src/preload.js',
          config: path.join(configRoot, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: path.join(configRoot, 'vite.renderer.config.mjs'),
        },
      ],
    };
    const generator = new ViteConfigGenerator(forgeConfig, configRoot, true);
    const [mainConfig, preloadConfig] = await generator.getBuildConfigs();
    const rendererConfig = (await generator.getRendererConfig())[0];

    expect(mainConfig.build).not.toHaveProperty('target');
    expect(preloadConfig.build).not.toHaveProperty('target');
    expect(rendererConfig.build).not.toHaveProperty('target');
  });

  it('lets the user Vite config override the derived build.target', async () => {
    const forgeConfig: VitePluginConfig = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(electronConfigRoot, 'vite.main.config.target.mjs'),
          target: 'main',
        },
        {
          entry: 'src/preload.js',
          config: path.join(
            electronConfigRoot,
            'vite.preload.config.target.mjs',
          ),
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: path.join(
            electronConfigRoot,
            'vite.renderer.config.target.mjs',
          ),
        },
      ],
    };
    const generator = new ViteConfigGenerator(
      forgeConfig,
      electronConfigRoot,
      true,
    );
    const [mainConfig, preloadConfig] = await generator.getBuildConfigs();
    const rendererConfig = (await generator.getRendererConfig())[0];

    expect(mainConfig.build?.target).toEqual('node20');
    expect(preloadConfig.build?.target).toEqual('node20');
    expect(rendererConfig.build?.target).toEqual('chrome100');
  });
});
