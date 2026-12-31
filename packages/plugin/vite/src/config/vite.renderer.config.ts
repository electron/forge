import { type ConfigEnv, mergeConfig, type UserConfig } from 'vite';

import { pluginExposeRenderer } from './vite.base.config.js';
import { pluginRendererBuiltins } from './vite.renderer.builtins.js';
import { pluginValidateConfig } from './vite.validate.config.js';

// https://vitejs.dev/config
export function getConfig(
  forgeEnv: ConfigEnv<'renderer'>,
  userConfig: UserConfig = {},
) {
  const { root, mode, forgeConfigSelf } = forgeEnv;
  const name = forgeConfigSelf.name ?? '';

  const config: UserConfig = {
    root,
    mode,
    base: './',
    build: {
      copyPublicDir: true,
      outDir: `.vite/renderer/${name}`,
    },
    plugins: [
      pluginExposeRenderer(name),
      pluginValidateConfig('renderer', forgeEnv),
    ],
    resolve: {
      preserveSymlinks: true,
    },
    clearScreen: false,
  };

  if (forgeConfigSelf.nodeIntegration) {
    config.plugins!.push(pluginRendererBuiltins(forgeEnv.command === 'serve'));
    config.environments = { client: { keepProcessEnv: true } };
    // Don't share pre-bundled modules with a sandboxed renderer in the same app.
    config.cacheDir = `node_modules/.vite/forge-${name}`;
    // Vite pre-bundles dependencies separately from the application. A
    // dependency's require('fs') needs the same treatment as a direct import.
    config.optimizeDeps = {
      rolldownOptions: { plugins: [pluginRendererBuiltins(false)] },
    };
  }

  return mergeConfig(config, userConfig);
}
