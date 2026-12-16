/**
 * @module VitePlugin
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { styleText } from 'node:util';

import { readJson, writeJson } from '@electron-forge/core-utils';
import { ensureSharedLogger } from '@electron-forge/multi-logger';
import { namedHookWithTaskFn, PluginBase } from '@electron-forge/plugin-base';
import debug from 'debug';
import { Listr, PRESET_TIMER } from 'listr2';
import * as vite from 'vite';

import { viteDevServerUrls } from './config/vite.base.config.js';
import {
  buildTabName,
  createTabLogger,
  createUniqueTab,
  entryToDisplay,
  rendererTabName,
} from './logging.js';
import ViteConfigGenerator from './ViteConfig.js';
import { statusFromWorkerMessage } from './worker-messages.js';

import type { VitePluginConfig } from './Config.js';
import type { WorkerMessage } from './worker-messages.js';
import type Logger from '@electron-forge/multi-logger';
import type { Tab } from '@electron-forge/multi-logger';
import type {
  ForgeListrTask,
  ForgeMultiHookMap,
  ResolvedForgeConfig,
} from '@electron-forge/shared-types';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';

const d = debug('electron-forge:plugin:vite');

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Main and preload bundles are emitted with a `.cjs` extension so that Electron
 * parses them as CommonJS even when the project's `package.json` has
 * `"type": "module"`. Projects created before that change still point `main`
 * at the old `.js` filename, so fail with a precise message instead of letting
 * Electron fail with "Cannot find module".
 */
async function assertMainEntryExists(dir: string, main: string): Promise<void> {
  if (await exists(path.resolve(dir, main))) return;

  const cjsMain = main.replace(/\.js$/, '.cjs');
  if (cjsMain !== main && (await exists(path.resolve(dir, cjsMain)))) {
    throw new Error(
      `The "main" entry point in "package.json" is ${JSON.stringify(main)}, but the Vite plugin now emits
the main process bundle as ${JSON.stringify(cjsMain)}. Update "main" in "package.json" to
${JSON.stringify(cjsMain)}, and any preload script paths in your main process code to end in ".cjs".`,
    );
  }
}

const subprocessWorkerPath = path.resolve(
  import.meta.dirname,
  'subprocess-worker.js',
);

function spawnViteBuild(
  pluginConfig: Pick<VitePluginConfig, 'build' | 'renderer'>,
  kind: 'build' | 'renderer',
  index: number,
  projectDir: string,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [subprocessWorkerPath], {
      cwd: projectDir,
      env: {
        ...process.env,
        FORGE_VITE_PROJECT_DIR: projectDir,
        FORGE_VITE_KIND: kind,
        FORGE_VITE_INDEX: String(index),
        FORGE_VITE_CONFIG: JSON.stringify(pluginConfig),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });

    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) {
        // Pass on warnings, such as the config validator's, that a successful
        // build would otherwise swallow.
        if (stderr) process.stderr.write(stderr);
        resolve();
      } else {
        const output = [stdout, stderr].filter(Boolean).join('\n');
        const reason = signal
          ? `killed by signal ${signal}`
          : `exited with code ${code}`;
        reject(
          new Error(
            `Vite build subprocess ${reason}${output ? `:\n${output}` : ''}`,
          ),
        );
      }
    });
  });
}

function spawnViteBuildWatch(
  pluginConfig: Pick<VitePluginConfig, 'build' | 'renderer'>,
  index: number,
  projectDir: string,
  devServerUrls: Record<string, string>,
  onReloadRenderers: () => void,
  logger: Logger,
  tab: Tab,
): { child: ChildProcess; firstBuild: Promise<void> } {
  const child = spawn(process.execPath, [subprocessWorkerPath], {
    cwd: projectDir,
    env: {
      ...process.env,
      FORGE_VITE_PROJECT_DIR: projectDir,
      FORGE_VITE_KIND: 'build',
      FORGE_VITE_INDEX: String(index),
      FORGE_VITE_CONFIG: JSON.stringify(pluginConfig),
      FORGE_VITE_WATCH: '1',
      FORGE_VITE_DEV_SERVER_URLS: JSON.stringify(devServerUrls),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  // The worker's output lands in the target's tab. Keep a copy of stderr
  // too, so a worker that dies before its first build can report why.
  logger.attachProcess(child, tab.name);
  tab.setStatus({ state: 'building' });

  let settled = false;
  let stderr = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => {
    if (!settled) stderr += chunk;
  });

  const firstBuild = new Promise<void>((resolve, reject) => {
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      stderr = '';
      fn();
    };

    child.on('message', (msg: WorkerMessage) => {
      const status = statusFromWorkerMessage(msg, tab.status);
      if (status) tab.setStatus(status);

      if (msg.type === 'first-build-done') {
        settle(resolve);
      } else if (msg.type === 'first-build-error') {
        settle(() => reject(new Error(msg.message)));
      } else if (msg.type === 'reload-renderers') {
        onReloadRenderers();
      }
    });
    child.on('error', (err) => settle(() => reject(err)));
    child.on('close', (code, signal) => {
      const reason = signal
        ? `killed by signal ${signal}`
        : `exited with code ${code}`;
      settle(() =>
        reject(
          new Error(
            `Vite watch subprocess ${reason} before first build completed${stderr ? `:\n${stderr}` : ''}`,
          ),
        ),
      );
    });
  });

  return { child, firstBuild };
}

export default class VitePlugin extends PluginBase<VitePluginConfig> {
  private static alreadyStarted = false;

  public name = 'vite';

  private isProd = false;

  /**
   * Path to the root of the Electron app
   */
  private projectDir!: string;

  /**
   * Path where Vite output is generated. Usually `${projectDir}/.vite`
   */
  private baseDir!: string;

  private configGeneratorCache!: ViteConfigGenerator;

  private watchChildren: ChildProcess[] = [];

  private servers: vite.ViteDevServer[] = [];

  init = (dir: string): void => {
    this.setDirectories(dir);

    d('hooking process events');
    process.on('exit', (_code) => {
      this.exitHandler({ cleanup: true });
    });
    process.on('SIGINT' as NodeJS.Signals, (_signal) => {
      this.exitHandler({ exit: true });
    });
  };

  public setDirectories(dir: string): void {
    this.projectDir = dir;
    this.baseDir = path.join(dir, '.vite');
  }

  private get configGenerator(): ViteConfigGenerator {
    return (this.configGeneratorCache ??= new ViteConfigGenerator(
      this.config,
      this.projectDir,
      this.isProd,
    ));
  }

  getHooks = (): ForgeMultiHookMap => {
    return {
      preStart: [
        namedHookWithTaskFn<'preStart'>(async (task) => {
          if (VitePlugin.alreadyStarted) return;
          VitePlugin.alreadyStarted = true;

          d(`preStart: removing old content from ${this.baseDir}`);
          await fs.rm(this.baseDir, { recursive: true, force: true });

          return task?.newListr(
            [
              {
                title:
                  'Launching Vite dev servers for renderer process code...',
                task: async (_ctx, task) => {
                  const result = await this.launchRendererDevServers(task);
                  task.title =
                    'Launched Vite dev servers for renderer process code';
                  return result;
                },
                rendererOptions: {
                  persistentOutput: true,
                  timer: { ...PRESET_TIMER },
                },
              },
              // The main process depends on the `server.port` of the renderer process, so the renderer process is run first.
              {
                title: 'Building main process and preload bundles...',
                task: async (_ctx, task) => {
                  const result = await this.build(task);
                  task.title = 'Built main process and preload bundles';
                  task.output = styleText(
                    'dim',
                    'Vite output will render in this terminal once the app launches\n',
                  );
                  return result;
                },
                rendererOptions: {
                  persistentOutput: true,
                  timer: { ...PRESET_TIMER },
                },
              },
            ],
            { concurrent: false },
          );
        }, 'Preparing Vite bundles'),
        async () => {
          const pj = await readJson(
            path.resolve(this.projectDir, 'package.json'),
          );
          if (typeof pj.main === 'string') {
            await assertMainEntryExists(this.projectDir, pj.main);
          }
        },
      ],
      prePackage: [
        namedHookWithTaskFn<'prePackage'>(async (task) => {
          this.isProd = true;
          await fs.rm(this.baseDir, { recursive: true, force: true });

          return task?.newListr(
            [
              {
                title: 'Building main and preload targets...',
                task: async (_ctx, subtask) => {
                  const results = await this.build(subtask);
                  return results;
                },
              },
              {
                title: 'Building renderer targets...',
                task: async (_ctx, subtask) => {
                  const results = await this.buildRenderer(subtask);
                  return results;
                },
              },
            ],
            { concurrent: true },
          );
        }, 'Building production Vite bundles'),
      ],
      postStart: async (_config, child) => {
        d('hooking electron process exit');
        child.on('exit', () => {
          if (child.restarted) return;
          this.exitHandler({ cleanup: true, exit: true });
        });
      },
      resolveForgeConfig: this.resolveForgeConfig,
      packageAfterCopy: this.packageAfterCopy,
    };
  };

  resolveForgeConfig = async (
    forgeConfig: ResolvedForgeConfig,
  ): Promise<ResolvedForgeConfig> => {
    forgeConfig.packagerConfig ??= {};

    if (forgeConfig.packagerConfig.ignore) {
      if (typeof forgeConfig.packagerConfig.ignore !== 'function') {
        console.error(
          styleText(
            'yellow',
            `You have set packagerConfig.ignore, the Electron Forge Vite plugin normally sets this automatically.

Your packaged app may be larger than expected if you dont ignore everything other than the '.vite' folder`,
          ),
        );
      }
      return forgeConfig;
    }

    forgeConfig.packagerConfig.ignore = (file: string) => {
      if (!file) return false;

      // `file` always starts with `/`
      // @see - https://github.com/electron/packager/blob/v18.1.3/src/copy-filter.ts#L89-L93

      // Collect the files built by Vite
      return !file.startsWith('/.vite');
    };
    return forgeConfig;
  };

  packageAfterCopy = async (
    _forgeConfig: ResolvedForgeConfig,
    buildPath: string,
  ): Promise<void> => {
    const pj = await readJson(path.resolve(this.projectDir, 'package.json'));

    if (!pj.main?.includes('.vite/')) {
      throw new Error(`Electron Forge is configured to use the Vite plugin. The plugin expects the
"main" entry point in "package.json" to be ".vite/*" (where the plugin outputs
the generated files). Instead, it is ${JSON.stringify(pj.main)}.`);
    }

    await assertMainEntryExists(buildPath, pj.main);

    if (pj.config) {
      delete pj.config.forge;
    }

    await writeJson(path.resolve(buildPath, 'package.json'), pj, {
      spaces: 2,
    });
  };

  /**
   * Serializable snapshot of the plugin config to pass to subprocess workers.
   * We only include build[] and renderer[] — the worker needs the full renderer
   * list for defines even when building a single main target. `hotRestart` is
   * moot here: workers only run when packaging.
   */
  private get serializableConfig(): Pick<
    VitePluginConfig,
    'build' | 'renderer'
  > {
    return {
      build: this.config.build,
      renderer: this.config.renderer,
    };
  }

  // Main process, Preload scripts and Worker process, etc.
  build = async (task?: ForgeListrTask<null>): Promise<Listr | void> => {
    const targets = this.config.build
      .map((spec, index) => ({ spec, index }))
      .filter(({ spec }) => spec.config);

    if (this.isProd) {
      return task?.newListr(
        targets.map(({ spec, index }) => ({
          title: `Building ${styleText('green', entryToDisplay(spec.entry))}`,
          task: async (_ctx, subtask) => {
            await spawnViteBuild(
              this.serializableConfig,
              'build',
              index,
              this.projectDir,
            );
            subtask.title = `Built target ${styleText('dim', entryToDisplay(spec.entry))}`;
          },
        })),
        {
          concurrent: this.config.concurrent ?? true,
          exitOnError: true,
        },
      );
    }

    // Each target's output goes to a tab of the terminal UI that `start`
    // renders once the app launches; until then it is buffered.
    const logger = ensureSharedLogger();
    return task?.newListr(
      targets.map(({ spec, index }) => {
        const tab = createUniqueTab(logger, buildTabName(spec));
        return {
          title: `Building ${styleText('green', entryToDisplay(spec.entry))} target`,
          task: async () => {
            const { child, firstBuild } = spawnViteBuildWatch(
              this.serializableConfig,
              index,
              this.projectDir,
              viteDevServerUrls,
              () => {
                for (const server of this.servers) {
                  server.ws.send({ type: 'full-reload' });
                }
              },
              logger,
              tab,
            );
            this.watchChildren.push(child);
            await firstBuild;
          },
        };
      }),
      {
        concurrent: this.config.concurrent ?? true,
        exitOnError: false,
      },
    );
  };

  // Renderer process
  buildRenderer = async (task?: ForgeListrTask<null>) => {
    if (this.isProd) {
      const targets = this.config.renderer
        .map((spec, index) => ({ spec, index }))
        .filter(({ spec }) => spec.config);
      return task?.newListr(
        targets.map(({ spec, index }) => ({
          title: `Building ${styleText('green', spec.name)}`,
          task: async (_ctx, subtask) => {
            await spawnViteBuild(
              this.serializableConfig,
              'renderer',
              index,
              this.projectDir,
            );
            subtask.title = `Built target ${styleText('dim', spec.name)}`;
          },
        })),
        {
          concurrent: this.config.concurrent ?? true,
          exitOnError: true,
        },
      );
    }

    const rendererConfigs = await this.configGenerator.getRendererConfig();
    return task?.newListr(
      rendererConfigs.map((userConfig) => ({
        task: async (_ctx, subtask) => {
          await vite.build({
            configFile: false,
            logLevel: 'error',
            ...userConfig,
          });
          subtask.title = `Built target ${styleText('dim', path.basename(userConfig.build?.outDir ?? ''))}`;
        },
      })),
      {
        concurrent: this.config.concurrent ?? true,
      },
    );
  };

  launchRendererDevServers = async (task?: ForgeListrTask<null>) => {
    const rendererConfigs = await this.configGenerator.getRendererConfig();
    const logger = ensureSharedLogger();
    return task?.newListr(
      rendererConfigs.map((userConfig) => ({
        title: `Target ${styleText('cyan', path.basename(userConfig.build?.outDir ?? ''))}`,
        task: async (_ctx, subtask) => {
          const tab = createUniqueTab(logger, rendererTabName(userConfig));
          tab.setStatus({ state: 'building' });
          const viteDevServer = await vite.createServer({
            configFile: false,
            // Vite's request, HMR and error output goes to the tab, unless
            // the renderer's own config already routes it elsewhere.
            customLogger: createTabLogger(tab, userConfig.logLevel),
            ...userConfig,
          });

          await viteDevServer.listen();
          const urls = getServerURLs(viteDevServer.resolvedUrls!);
          subtask.output = urls;
          tab.log(urls);
          tab.setStatus({ state: 'success' });

          this.servers.push(viteDevServer);

          if (viteDevServer.httpServer) {
            // Make sure that `getDefines` in VitePlugin.ts gets the correct `server.port`. (#3198)
            const addressInfo = viteDevServer.httpServer.address();
            const isAddressInfo = (
              x: AddressInfo | string | null,
            ): x is AddressInfo =>
              typeof x === 'object' ? typeof x?.address === 'string' : false;

            if (isAddressInfo(addressInfo)) {
              userConfig.server ??= {};
              userConfig.server.port = addressInfo.port;
            }
          }
        },
        rendererOptions: {
          persistentOutput: true,
        },
      })),
    );
  };

  exitHandler = (
    options: { cleanup?: boolean; exit?: boolean },
    err?: Error,
  ): void => {
    d('handling process exit with:', options);
    if (options.cleanup) {
      for (const child of this.watchChildren) {
        d('killing vite watch subprocess');
        child.kill();
      }
      this.watchChildren = [];

      for (const server of this.servers) {
        d('cleaning http server');
        server.close();
      }
      this.servers = [];
    }
    if (err) console.error(err.stack);
    if (options.exit) process.exit(0);
  };
}

/**
 * Get a string for Vite's printServerUrls function without actually printing it.
 * Allows us to set `task.output` to that value without having to pass a custom logger into Vite.
 * @see https://github.com/vitejs/vite/blob/42233d39674be808a6a1a79f1a6e44ed23ba0d61/packages/vite/src/node/logger.ts#L168-L188
 */
function getServerURLs(urls: vite.ResolvedServerUrls) {
  let output = '';
  const colorUrl = (url: string) =>
    styleText(
      'cyan',
      url.replace(/:(\d+)\//, (_, port) => `:${styleText('bold', port)}/`),
    );
  for (const url of urls.local) {
    output += `  ${styleText('green', '➜')}  ${styleText('bold', 'Local')}:   ${colorUrl(url)}`;
  }
  for (const url of urls.network) {
    output += `  \n${styleText('green', '➜')}  ${styleText('bold', 'Network')}: ${colorUrl(url)}`;
  }
  if (urls.network.length === 0) {
    output +=
      styleText(
        'dim',
        `  \n${styleText('green', '➜')}  ${styleText('bold', 'Network')}: use `,
      ) +
      styleText('bold', '--host') +
      styleText('dim', ' to expose');
  }

  return output;
}

export { VitePlugin, VitePluginConfig };
export type {
  VitePluginBuildConfig,
  VitePluginRendererConfig,
} from './Config.ts';
