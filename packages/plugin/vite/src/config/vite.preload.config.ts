import { type ConfigEnv, mergeConfig, type UserConfig } from 'vite';

import {
  external,
  getBuildConfig,
  pluginHotRestart,
} from './vite.base.config.js';
import { pluginValidateConfig } from './vite.validate.config.js';

export function getConfig(
  forgeEnv: ConfigEnv<'build'>,
  userConfig: UserConfig = {},
): UserConfig {
  const { forgeConfigSelf, forgeConfig } = forgeEnv;
  const isEsm = forgeConfig.outputFormat === 'es';
  const config: UserConfig = {
    build: {
      copyPublicDir: false,
      rollupOptions: {
        external: [...external, 'electron/renderer'],
        // Preload scripts may contain Web assets, so use the `build.rollupOptions.input` instead `build.lib.entry`.
        input: forgeConfigSelf.entry,
        output: {
          format: isEsm ? 'es' : 'cjs',
          // Preload scripts require a single entrypoint.
          codeSplitting: false,
          entryFileNames: isEsm ? '[name].mjs' : '[name].cjs',
          chunkFileNames: isEsm ? '[name].mjs' : '[name].cjs',
          assetFileNames: '[name].[ext]',
        },
      },
    },
    plugins: [
      pluginHotRestart('reload'),
      pluginValidateConfig('preload', forgeEnv),
    ],
  };
  const buildConfig = getBuildConfig(forgeEnv);

  return mergeConfig(mergeConfig(buildConfig, config), userConfig);
}
