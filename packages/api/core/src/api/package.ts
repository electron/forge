import fs, { glob } from 'node:fs/promises';
import path from 'node:path';
import { styleText } from 'node:util';

import { getHostArch } from '@electron/get';
import {
  FinalizePackageTargetsHookFunction,
  packager,
  HookFunction as PackagerHookFunction,
  Options as PackagerOptions,
  serialHooks,
  TargetDefinition,
} from '@electron/packager';
import {
  getElectronVersion,
  listrCompatibleRebuildHook,
  writeJson,
} from '@electron-forge/core-utils';
import {
  ForgeArch,
  ForgeListrTask,
  ForgeListrTaskDefinition,
  ForgeListrTaskFn,
  ForgePackageResult,
  ForgePlatform,
  ResolvedForgeConfig,
} from '@electron-forge/shared-types';
import { autoTrace, delayTraceTillSignal } from '@electron-forge/tracer';
import debug from 'debug';
import { Listr, PRESET_TIMER } from 'listr2';

import { withInstalledElectronChecksums } from '../util/electron-checksums.js';
import getForgeConfig from '../util/forge-config.js';
import { getHookListrTasks, runHook } from '../util/hook.js';
import { importSearch } from '../util/import-search.js';
import { warn } from '../util/messages.js';
import getCurrentOutDir from '../util/out-dir.js';
import parseArchs from '../util/parse-archs.js';
import { readMutatedPackageJson } from '../util/read-package-json.js';
import resolveDir from '../util/resolve-dir.js';

const d = debug('electron-forge:packager');

/**
 * Resolves hooks if they are a path to a file (instead of a `Function`).
 */
async function resolveHooks<F = PackagerHookFunction>(
  hooks: (string | F)[] | undefined,
  dir: string,
): Promise<Awaited<F>[]> {
  if (hooks) {
    const hooksOrNull = await Promise.all(
      hooks.map(async (hook) =>
        typeof hook === 'string' ? await importSearch<F>(dir, [hook]) : hook,
      ),
    );
    return hooksOrNull.filter((hook): hook is Awaited<F> => hook !== null);
  }

  return [];
}

type PackageContext = {
  dir: string;
  forgeConfig: ResolvedForgeConfig;
  packageJSON: any;
  calculatedOutDir: string;
  packagerPromise: Promise<string[]>;
  targets: InternalTargetDefinition[];
};

type InternalTargetDefinition = TargetDefinition & {
  forUniversal?: boolean;
};

type PackageResult = ForgePackageResult;

export interface PackageOptions {
  /**
   * The path to the app to package
   */
  dir?: string;
  /**
   * Whether to use sensible defaults or prompt the user visually
   */
  interactive?: boolean;
  /**
   * The target arch
   */
  arch?: ForgeArch;
  /**
   * The target platform.
   */
  platform?: ForgePlatform;
  /**
   * The path to the output directory for packaged apps
   */
  outDir?: string;
}

/**
 * Options for the internal package runner. Callers that have already resolved
 * the Forge config (e.g. `make`) pass it through so the plugin lifecycle
 * (`init`, `resolveForgeConfig`) runs once per command instead of once per
 * nested runner.
 *
 * @internal
 */
export type ListrPackageOptions = PackageOptions & {
  forgeConfig?: ResolvedForgeConfig;
};

export const listrPackage = (
  childTrace: typeof autoTrace,
  {
    dir: providedDir = process.cwd(),
    interactive = false,
    arch = getHostArch() as ForgeArch,
    platform = process.platform as ForgePlatform,
    outDir,
    forgeConfig: providedForgeConfig,
  }: ListrPackageOptions,
) => {
  const runner = new Listr<PackageContext>(
    [
      {
        title: 'Preparing to package application',
        task: childTrace<Parameters<ForgeListrTaskFn<PackageContext>>>(
          { name: 'package-prepare', category: '@electron-forge/core' },
          async (_, ctx) => {
            const resolvedDir = await resolveDir(providedDir);
            if (!resolvedDir) {
              throw new Error(
                'Failed to locate compilable Electron application',
              );
            }
            ctx.dir = resolvedDir;

            ctx.forgeConfig =
              providedForgeConfig ?? (await getForgeConfig(resolvedDir));
            ctx.packageJSON = await readMutatedPackageJson(
              resolvedDir,
              ctx.forgeConfig,
            );

            if (!ctx.packageJSON.main) {
              throw new Error(
                'packageJSON.main must be set to a valid entry point for your Electron app',
              );
            }

            ctx.calculatedOutDir =
              outDir || getCurrentOutDir(resolvedDir, ctx.forgeConfig);
          },
        ),
      },
      {
        title: 'Running packaging hooks',
        task: childTrace<Parameters<ForgeListrTaskFn<PackageContext>>>(
          { name: 'run-packaging-hooks', category: '@electron-forge/core' },
          async (childTrace, { forgeConfig }, task) => {
            return delayTraceTillSignal(
              childTrace,
              task.newListr([
                {
                  title: `Running ${styleText('yellow', 'generateAssets')} hook`,
                  task: childTrace<Parameters<ForgeListrTaskFn>>(
                    {
                      name: 'run-generateAssets-hook',
                      category: '@electron-forge/core',
                    },
                    async (childTrace, _, task) => {
                      return delayTraceTillSignal(
                        childTrace,
                        task.newListr(
                          await getHookListrTasks(
                            childTrace,
                            forgeConfig,
                            'generateAssets',
                            platform,
                            arch,
                          ),
                        ),
                        'run',
                      );
                    },
                  ),
                },
                {
                  title: `Running ${styleText('yellow', 'prePackage')} hook`,
                  task: childTrace<Parameters<ForgeListrTaskFn>>(
                    {
                      name: 'run-prePackage-hook',
                      category: '@electron-forge/core',
                    },
                    async (childTrace, _, task) => {
                      return delayTraceTillSignal(
                        childTrace,
                        task.newListr(
                          await getHookListrTasks(
                            childTrace,
                            forgeConfig,
                            'prePackage',
                            platform,
                            arch,
                          ),
                        ),
                        'run',
                      );
                    },
                  ),
                },
              ]),
              'run',
            );
          },
        ),
      },
      {
        title: 'Packaging application',
        task: childTrace<Parameters<ForgeListrTaskFn<PackageContext>>>(
          { name: 'packaging-application', category: '@electron-forge/core' },
          async (childTrace, ctx, task) => {
            const { calculatedOutDir, forgeConfig, packageJSON } = ctx;
            const getTargetKey = (target: TargetDefinition) =>
              `${target.platform}/${target.arch}`;

            task.output = 'Determining targets...';

            type StepDoneSignalMap = Map<string, (() => void)[]>;
            const signalCopyDone: StepDoneSignalMap = new Map();
            const signalRebuildDone: StepDoneSignalMap = new Map();
            const signalPackageDone: StepDoneSignalMap = new Map();
            const rejects: ((err: any) => void)[] = [];
            const signalDone = (
              map: StepDoneSignalMap,
              target: TargetDefinition,
            ) => {
              map.get(getTargetKey(target))?.pop()?.();
            };
            const addSignalAndWait = async (
              map: StepDoneSignalMap,
              target: TargetDefinition,
            ) => {
              const targetKey = getTargetKey(target);
              await new Promise<void>((resolve, reject) => {
                rejects.push(reject);
                map.set(
                  targetKey,
                  (map.get(targetKey) || []).concat([resolve]),
                );
              });
            };

            let provideTargets: (targets: TargetDefinition[]) => void;
            const targetsPromise = new Promise<InternalTargetDefinition[]>(
              (resolve, reject) => {
                provideTargets = resolve;
                rejects.push(reject);
              },
            );

            const rebuildTasks = new Map<
              string,
              Promise<ForgeListrTask<never>>[]
            >();
            const signalRebuildStart = new Map<
              string,
              ((task: ForgeListrTask<never>) => void)[]
            >();
            const afterFinalizePackageTargetsHooks: FinalizePackageTargetsHookFunction[] =
              [
                (targets) => {
                  provideTargets(targets);
                },
                ...(await resolveHooks(
                  forgeConfig.packagerConfig.afterFinalizePackageTargets,
                  ctx.dir,
                )),
              ];

            const pruneEnabled =
              !('prune' in forgeConfig.packagerConfig) ||
              forgeConfig.packagerConfig.prune;

            const afterCopyHooks: PackagerHookFunction[] = [
              async ({ platform, arch }) => {
                signalDone(signalCopyDone, { platform, arch });
              },
              async ({ buildPath }) => {
                const bins = glob('**/node_modules/.bin/**/*', {
                  cwd: buildPath,
                });
                for await (const bin of bins) {
                  await fs.rm(path.join(buildPath, bin), {
                    recursive: true,
                    force: true,
                  });
                }
              },
              async ({ buildPath, electronVersion, platform, arch }) => {
                await runHook(
                  forgeConfig,
                  'packageAfterCopy',
                  buildPath,
                  electronVersion,
                  platform,
                  arch,
                );
              },
              async ({ buildPath, electronVersion, platform, arch }) => {
                const targetKey = getTargetKey({
                  platform,
                  arch,
                });
                await listrCompatibleRebuildHook(
                  buildPath,
                  electronVersion,
                  platform,
                  arch,
                  forgeConfig.rebuildConfig,
                  // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
                  await rebuildTasks.get(targetKey)!.pop()!,
                );
                signalRebuildDone.get(targetKey)?.pop()?.();
              },
              async ({ buildPath }) => {
                const copiedPackageJSON = await readMutatedPackageJson(
                  buildPath,
                  forgeConfig,
                );
                if (
                  copiedPackageJSON.config &&
                  copiedPackageJSON.config.forge
                ) {
                  delete copiedPackageJSON.config.forge;
                }
                await writeJson(
                  path.resolve(buildPath, 'package.json'),
                  copiedPackageJSON,
                  { spaces: 2 },
                );
              },
              ...(await resolveHooks(
                forgeConfig.packagerConfig.afterCopy,
                ctx.dir,
              )),
            ];

            const afterCompleteHooks: PackagerHookFunction[] = [
              async ({ platform, arch }) => {
                signalPackageDone
                  .get(getTargetKey({ platform, arch }))
                  ?.pop()?.();
              },
              ...(await resolveHooks(
                forgeConfig.packagerConfig.afterComplete,
                ctx.dir,
              )),
            ];

            const afterPruneHooks: PackagerHookFunction[] = [];

            if (pruneEnabled) {
              afterPruneHooks.push(
                ...(await resolveHooks(
                  forgeConfig.packagerConfig.afterPrune,
                  ctx.dir,
                )),
              );
            }

            afterPruneHooks.push(
              async ({ buildPath, electronVersion, platform, arch }) => {
                await runHook(
                  forgeConfig,
                  'packageAfterPrune',
                  buildPath,
                  electronVersion,
                  platform,
                  arch,
                );
              },
            );

            const afterExtractHooks: PackagerHookFunction[] = [
              async ({ buildPath, electronVersion, platform, arch }) => {
                await runHook(
                  forgeConfig,
                  'packageAfterExtract',
                  buildPath,
                  electronVersion,
                  platform,
                  arch,
                );
              },
            ];

            afterExtractHooks.push(
              ...(await resolveHooks(
                forgeConfig.packagerConfig.afterExtract,
                ctx.dir,
              )),
            );

            const electronVersion = await getElectronVersion(
              ctx.dir,
              packageJSON,
            );

            // Expand `--arch=all` in Forge (rather than deferring to
            // @electron/packager) so that architectures that this Electron
            // version no longer publishes are filtered out of the expansion,
            // and explicit requests for them fail with a descriptive error
            // instead of an opaque download 404.
            const targetArchs = parseArchs(platform, arch, electronVersion);

            const packageOpts: PackagerOptions = {
              asar: false,
              overwrite: true,
              ignore: [/^\/out\//g],
              quiet: true,
              ...forgeConfig.packagerConfig,
              dir: ctx.dir,
              arch: targetArchs,
              platform,
              afterFinalizePackageTargets: serialHooks(
                afterFinalizePackageTargetsHooks,
              ),
              afterComplete: serialHooks(afterCompleteHooks),
              afterCopy: serialHooks(afterCopyHooks),
              afterExtract: serialHooks(afterExtractHooks),
              afterPrune: serialHooks(afterPruneHooks),
              out: calculatedOutDir,
              electronVersion,
            };

            packageOpts.download = await withInstalledElectronChecksums(
              packageOpts.download,
              ctx.dir,
              packageJSON,
              electronVersion,
            );

            if (packageOpts.all) {
              throw new Error(
                'config.forge.packagerConfig.all is not supported by Electron Forge',
              );
            }

            if (!packageJSON.version && !packageOpts.appVersion) {
              warn(
                interactive,
                styleText(
                  'yellow',
                  'Please set "version" or "config.forge.packagerConfig.appVersion" in your application\'s package.json so auto-updates work properly',
                ),
              );
            }

            if (packageOpts.prebuiltAsar) {
              throw new Error(
                'config.forge.packagerConfig.prebuiltAsar is not supported by Electron Forge',
              );
            }

            d('packaging with options', packageOpts);

            ctx.packagerPromise = packager(packageOpts);
            // Handle error by failing this task
            // rejects is populated by the reject handlers for every
            // signal based promise in every subtask
            ctx.packagerPromise.catch((err) => {
              for (const reject of rejects) {
                reject(err);
              }
            });

            const targets = await targetsPromise;
            // Copy the resolved targets into the context for later
            ctx.targets = [...targets];
            // If we are targetting a universal build we need to add the "fake"
            // x64 and arm64 builds into the list of targets so that we can
            // show progress for those
            for (const target of targets) {
              if (target.arch === 'universal') {
                targets.push(
                  {
                    platform: target.platform,
                    arch: 'x64',
                    forUniversal: true,
                  },
                  {
                    platform: target.platform,
                    arch: 'arm64',
                    forUniversal: true,
                  },
                );
              }
            }

            // Populate rebuildTasks with promises that resolve with the rebuild tasks
            // that will eventually run
            for (const target of targets) {
              // Skip universal tasks as they do not have rebuild sub-tasks
              if (target.arch === 'universal') continue;

              const targetKey = getTargetKey(target);
              rebuildTasks.set(
                targetKey,
                (rebuildTasks.get(targetKey) || []).concat([
                  new Promise((resolve) => {
                    signalRebuildStart.set(
                      targetKey,
                      (signalRebuildStart.get(targetKey) || []).concat([
                        resolve,
                      ]),
                    );
                  }),
                ]),
              );
            }
            d('targets:', targets);

            return delayTraceTillSignal(
              childTrace,
              task.newListr(
                targets.map((target): ForgeListrTaskDefinition =>
                  target.arch === 'universal'
                    ? {
                        title: `Stitching ${styleText('cyan', `${target.platform}/x64`)} and ${styleText('cyan', `${target.platform}/arm64`)} into a ${styleText(
                          'green',
                          `${target.platform}/universal`,
                        )} package`,
                        task: async () => {
                          await addSignalAndWait(signalPackageDone, target);
                        },
                        rendererOptions: {
                          timer: { ...PRESET_TIMER },
                        },
                      }
                    : {
                        title: `Packaging for ${styleText('cyan', target.arch)} on ${styleText('cyan', target.platform)}${
                          target.forUniversal
                            ? styleText('italic', ' (for universal package)')
                            : ''
                        }`,
                        task: childTrace<Parameters<ForgeListrTaskFn<never>>>(
                          {
                            name: `package-app-${target.platform}-${target.arch}${target.forUniversal ? '-universal-tmp' : ''}`,
                            category: '@electron-forge/core',
                            extraDetails: {
                              arch: target.arch,
                              platform: target.platform,
                            },
                            newRoot: true,
                          },
                          async (childTrace, _, task) => {
                            return delayTraceTillSignal(
                              childTrace,
                              task.newListr(
                                [
                                  {
                                    title: 'Copying files',
                                    task: childTrace(
                                      {
                                        name: 'copy-files',
                                        category: '@electron-forge/core',
                                      },
                                      async () => {
                                        await addSignalAndWait(
                                          signalCopyDone,
                                          target,
                                        );
                                      },
                                    ),
                                  },
                                  {
                                    title: 'Preparing native dependencies',
                                    task: childTrace(
                                      {
                                        name: 'prepare-native-dependencies',
                                        category: '@electron-forge/core',
                                      },
                                      async (_, __, task) => {
                                        signalRebuildStart
                                          .get(getTargetKey(target))
                                          ?.pop()?.(task);
                                        await addSignalAndWait(
                                          signalRebuildDone,
                                          target,
                                        );
                                      },
                                    ),
                                    rendererOptions: {
                                      persistentOutput: true,
                                      bottomBar: Infinity,
                                      timer: { ...PRESET_TIMER },
                                    },
                                  },
                                  {
                                    title: 'Finalizing package',
                                    task: childTrace(
                                      {
                                        name: 'finalize-package',
                                        category: '@electron-forge/core',
                                      },
                                      async () => {
                                        await addSignalAndWait(
                                          signalPackageDone,
                                          target,
                                        );
                                      },
                                    ),
                                  },
                                ],
                                {
                                  concurrent: false,
                                  rendererOptions: {
                                    collapseSubtasks: true,
                                    collapseErrors: false,
                                  },
                                },
                              ),
                              'run',
                            );
                          },
                        ),
                        rendererOptions: {
                          timer: { ...PRESET_TIMER },
                        },
                      },
                ),
                {
                  concurrent: true,
                  rendererOptions: {
                    collapseSubtasks: false,
                    collapseErrors: false,
                  },
                },
              ),
              'run',
            );
          },
        ),
      },
      {
        title: `Running ${styleText('yellow', 'postPackage')} hook`,
        task: childTrace<Parameters<ForgeListrTaskFn<PackageContext>>>(
          { name: 'run-postPackage-hook', category: '@electron-forge/core' },
          async (childTrace, { packagerPromise, forgeConfig }, task) => {
            const outputPaths = await packagerPromise;
            d('outputPaths:', outputPaths);
            return delayTraceTillSignal(
              childTrace,
              task.newListr(
                await getHookListrTasks(
                  childTrace,
                  forgeConfig,
                  'postPackage',
                  {
                    arch,
                    outputPaths,
                    platform,
                  },
                ),
              ),
              'run',
            );
          },
        ),
      },
    ],
    {
      concurrent: false,
      silentRendererCondition: !interactive,
      fallbackRendererCondition:
        Boolean(process.env.DEBUG) || Boolean(process.env.CI),
      rendererOptions: {
        collapseSubtasks: false,
        collapseErrors: false,
      },
      ctx: {} as PackageContext,
    },
  );

  return runner;
};

export default autoTrace(
  { name: 'package()', category: '@electron-forge/core' },
  async (childTrace, opts: PackageOptions): Promise<PackageResult[]> => {
    const runner = listrPackage(childTrace, opts);

    await runner.run();

    const outputPaths = await runner.ctx.packagerPromise;
    return runner.ctx.targets.map((target, index) => ({
      platform: target.platform,
      arch: target.arch,
      packagedPath: path.resolve(outputPaths[index]),
    }));
  },
);
