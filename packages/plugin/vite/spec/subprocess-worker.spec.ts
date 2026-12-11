import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

import { afterEach, describe, expect, it } from 'vitest';

import type { VitePluginConfig } from '../src/Config';
import type { WorkerMessage } from '../src/worker-messages';

const projectDir = path.join(
  import.meta.dirname,
  'fixtures',
  'subprocess-build',
);
const workerPath = path.resolve(
  import.meta.dirname,
  '..',
  'dist',
  'subprocess-worker.js',
);

function runWorker(
  kind: 'build' | 'renderer',
  index: number,
  config: Pick<VitePluginConfig, 'build' | 'renderer'>,
) {
  return new Promise<{ code: number | null; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [workerPath], {
        cwd: projectDir,
        env: {
          ...process.env,
          FORGE_VITE_PROJECT_DIR: projectDir,
          FORGE_VITE_KIND: kind,
          FORGE_VITE_INDEX: String(index),
          FORGE_VITE_CONFIG: JSON.stringify(config),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    },
  );
}

interface WatchWorkerOutput {
  messages: WorkerMessage[];
  stderr: string;
}

/**
 * Runs the worker in watch mode, collecting its IPC messages and stderr until
 * `until` is satisfied (or the worker exits), then kills it. The condition is
 * re-checked on every message and every stderr chunk: stdio pipes are
 * asynchronous on Windows, so output printed right before a message may only
 * arrive after it, and killing the worker too early would drop it.
 */
function runWatchWorker(
  index: number,
  config: Pick<VitePluginConfig, 'build' | 'renderer'>,
  until: (output: WatchWorkerOutput) => boolean,
) {
  return new Promise<WatchWorkerOutput>((resolve, reject) => {
    const child = spawn(process.execPath, [workerPath], {
      cwd: projectDir,
      env: {
        ...process.env,
        FORGE_VITE_PROJECT_DIR: projectDir,
        FORGE_VITE_KIND: 'build',
        FORGE_VITE_INDEX: String(index),
        FORGE_VITE_CONFIG: JSON.stringify(config),
        FORGE_VITE_WATCH: '1',
        FORGE_VITE_DEV_SERVER_URLS: '{}',
      },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    const output: WatchWorkerOutput = { messages: [], stderr: '' };
    let killed = false;
    const check = () => {
      if (!killed && until(output)) {
        killed = true;
        child.kill();
      }
    };
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => {
      output.stderr += chunk;
      check();
    });
    child.on('message', (msg: WorkerMessage) => {
      output.messages.push(msg);
      check();
    });
    child.on('error', reject);
    child.on('close', () => resolve(output));
  });
}

describe('subprocess-worker', () => {
  const viteOutDir = path.join(projectDir, '.vite');

  afterEach(() => {
    fs.rmSync(viteOutDir, { recursive: true, force: true });
  });

  it('builds a main target and writes output', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: path.join(projectDir, 'vite.renderer.config.mjs'),
        },
      ],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'main.cjs');
    expect(fs.existsSync(outFile)).toBe(true);
    // getBuildDefine should have injected the renderer name define.
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).toContain('world');
  });

  it('builds a renderer target and writes output', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [],
      renderer: [
        {
          name: 'main_window',
          config: path.join(projectDir, 'vite.renderer.config.mjs'),
        },
      ],
    };

    const { code, stderr } = await runWorker('renderer', 0, config);
    expect(code, stderr).toBe(0);

    const outHtml = path.join(
      viteOutDir,
      'renderer',
      'main_window',
      'index.html',
    );
    expect(fs.existsSync(outHtml)).toBe(true);
  });

  it('injects renderer name defines into main targets', async () => {
    // This validates that the worker receives the FULL renderer list, not just
    // the single build spec. getBuildDefine() reads forgeConfig.renderer to
    // generate ${NAME}_VITE_NAME defines — if the worker only got a
    // single-spec config, this define would be missing and the build would
    // fail (undefined reference) or produce wrong output.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main-with-define.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: path.join(projectDir, 'vite.renderer.config.mjs'),
        },
      ],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'main-with-define.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    // MAIN_WINDOW_VITE_NAME should be statically replaced with "main_window"
    expect(contents).toMatch(/["'`]main_window["'`]/);
    expect(contents).not.toContain('MAIN_WINDOW_VITE_NAME');
  });

  it('builds main targets as Node bundles', async () => {
    // The main process is built with `build.ssr`, so Vite must not treat the
    // bundle as browser code: `process.env` reads stay live, `import.meta.*`
    // lowers to real CommonJS instead of the browser shims that used to leave
    // `{}.url` (and `self`) behind, and no module-preload polyfill is emitted.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main-node-globals.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'main-node-globals.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');

    // `process.env.FOO` must be read at runtime, not inlined to `undefined`.
    expect(contents).toContain('process.env.FOO');
    expect(contents).toContain('__dirname');
    // A `.cjs` file cannot contain `import.meta`, and the browser lowering of
    // it references `self`.
    expect(contents).not.toContain('import.meta');
    expect(contents).not.toMatch(/\bself\b/);
    // No module-preload polyfill helper, even though the entry code-splits.
    expect(contents).not.toContain('__vitePreload');
    expect(contents).not.toContain('modulepreload');

    // Actually run the bundle to prove the lowering works.
    const require = createRequire(import.meta.url);
    process.env.FOO = 'forge-test-env';
    try {
      const built = require(outFile);
      expect(built.fromEnv).toBe('forge-test-env');
      expect(built.dir).toBe(path.dirname(outFile));
      expect(built.metaUrl).toBe(pathToFileURL(outFile).href);
      expect(built.metaDirname).toBe(path.dirname(outFile));
      await expect(built.lazy()).resolves.toMatchObject({
        lazyMarker: 'from-lazy',
      });
    } finally {
      delete process.env.FOO;
    }
  });

  it('still substitutes the dev server URL define under the Node build', async () => {
    // The `process.env` self-defines must not shadow Forge's own defines. In a
    // production build the URL define resolves to `undefined`, which is what
    // main-process code checks for to decide between `loadURL` and `loadFile`.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main-dev-server-url.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: path.join(projectDir, 'vite.renderer.config.mjs'),
        },
      ],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'main-dev-server-url.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).not.toContain('MAIN_WINDOW_VITE_DEV_SERVER_URL');

    const require = createRequire(import.meta.url);
    expect(require(outFile).devServerUrl).toBeUndefined();
  });

  it('resolves browser entry points for preload targets', async () => {
    // Preload scripts are a hybrid environment, so `ssr.resolve` overrides the
    // Node-first defaults of Vite's `ssr` environment with browser-first ones.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload-browser-field.js',
          config: path.join(projectDir, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'preload-browser-field.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).toContain('resolved-browser-entry');
    expect(contents).not.toContain('resolved-node-entry');
    expect(contents).not.toContain('__vitePreload');
    expect(contents).not.toContain('modulepreload');
  });

  it('names main entries from a user-supplied build.lib.fileName', async () => {
    // An SSR build ignores `lib.fileName`, so Forge names the entry the way a
    // library build would.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.lib.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    expect(fs.readdirSync(path.join(viteOutDir, 'build'))).toEqual([
      'custom-main.cjs',
    ]);
  });

  it('inlines process.env.NODE_ENV in preload targets', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload-node-env.js',
          config: path.join(projectDir, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'preload-node-env.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).not.toContain('process.env.NODE_ENV');
    expect(contents).toMatch(/["'`]production["'`]/);

    // A sandboxed preload has no `globalThis.process`, so every spelling
    // must be inlined for the script to load.
    const sandboxed: Record<string, unknown> = {};
    vm.runInNewContext(contents, sandboxed);
    expect(sandboxed.nodeEnv).toBe('production');
    expect(sandboxed.globalNodeEnv).toBe('production');
    expect(sandboxed.globalThisNodeEnv).toBe('production');
  });

  it('keeps entry names a user sets through build.rolldownOptions', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.rolldown.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    expect(fs.readdirSync(path.join(viteOutDir, 'build'))).toEqual([
      'index.cjs',
    ]);
  });

  it('keeps native import.meta in ES module preloads set through build.rolldownOptions', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload-import-meta.js',
          config: path.join(projectDir, 'vite.preload.esm-rolldown.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'preload-import-meta.mjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).toContain('import.meta.url');
    expect(contents).not.toContain('__filename');
  });

  it('carries a top-level resolve config over to main targets', async () => {
    // The `ssr` environment ignores the top-level `resolve`, so Forge copies a
    // user's `mainFields` over to keep configs written for the old builds
    // resolving the same way.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main-browser-field.js',
          config: path.join(projectDir, 'vite.main.resolve.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'main-browser-field.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).toContain('resolved-browser-entry');
    expect(contents).not.toContain('resolved-node-entry');
  });

  it.each([
    ['main', 'src/main-asset-url.js', 'vite.main.config.mjs'],
    ['preload', 'src/preload-asset-url.js', 'vite.preload.config.mjs'],
  ] as const)(
    'inlines new URL(..., import.meta.url) assets in %s targets',
    async (target, entry, viteConfig) => {
      const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
        build: [{ entry, config: path.join(projectDir, viteConfig), target }],
        renderer: [],
      };

      const { code, stderr } = await runWorker('build', 0, config);
      expect(code, stderr).toBe(0);

      const outFile = path.join(
        viteOutDir,
        'build',
        `${path.basename(entry, '.js')}.cjs`,
      );
      const contents = fs.readFileSync(outFile, 'utf8');
      // Run it the way a sandboxed preload would, with no `__filename`, so
      // the URL cannot depend on where the bundle was written.
      const context: Record<string, unknown> = {
        require: createRequire(outFile),
        URL,
      };
      vm.runInNewContext(contents, context);
      expect(context.assetUrl).toBe(
        `data:text/plain;base64,${Buffer.from('forge-asset\n').toString('base64')}`,
      );
    },
  );

  it('keeps directory URLs from new URL(..., import.meta.url) as file URLs', async () => {
    // `src/dir-url` has an `index.js`, which must not be inlined in place of
    // the directory.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/dir-url/main-dir-url.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'main-dir-url.cjs');
    const context: Record<string, unknown> = {
      require: createRequire(outFile),
      __filename: outFile,
      __dirname: path.dirname(outFile),
      URL,
    };
    vm.runInNewContext(fs.readFileSync(outFile, 'utf8'), context);
    const expected = pathToFileURL(`${path.dirname(outFile)}${path.sep}`).href;
    expect(context.dirUrl).toBe(expected);
    expect(context.dirSlashUrl).toBe(expected);
  });

  it('keeps import.meta undefined in sandboxed preload targets', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload-import-meta.js',
          config: path.join(projectDir, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'preload-import-meta.cjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    const require = createRequire(outFile);

    // A sandboxed preload has `require` but no `__filename` or `__dirname`.
    const sandboxed: Record<string, unknown> = { require };
    vm.runInNewContext(contents, sandboxed);
    expect(sandboxed.metaUrl).toBeUndefined();
    expect(sandboxed.metaDirname).toBeUndefined();

    const unsandboxed: Record<string, unknown> = {
      require,
      __filename: outFile,
      __dirname: path.dirname(outFile),
    };
    vm.runInNewContext(contents, unsandboxed);
    expect(unsandboxed.metaUrl).toBe(pathToFileURL(outFile).href);
    expect(unsandboxed.metaDirname).toBe(path.dirname(outFile));
  });

  it('names main entries for each output when the output is an array', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.array.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    expect(fs.readdirSync(path.join(viteOutDir, 'build'))).toEqual([
      'main.cjs',
    ]);
  });

  it('names main entries with the build.lib.fileName function for its format', async () => {
    // The config validator only allows a single main output, so this covers
    // the per-format naming with one non-default format.
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.lib-format.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    expect(fs.readdirSync(path.join(viteOutDir, 'build'))).toEqual(['main.es']);
  });

  it('keeps native import.meta in ES module preload targets', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload-import-meta.js',
          config: path.join(projectDir, 'vite.preload.esm.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'preload-import-meta.mjs');
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).toContain('import.meta.url');
    expect(contents).toContain('import.meta.dirname');
    expect(contents).not.toContain('__filename');
  });

  it('builds a preload target', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload.js',
          config: path.join(projectDir, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code, stderr).toBe(0);

    const outFile = path.join(viteOutDir, 'build', 'preload.cjs');
    expect(fs.existsSync(outFile)).toBe(true);
    const contents = fs.readFileSync(outFile, 'utf8');
    expect(contents).toContain('from-preload');
  });

  it('builds the correct target when given a non-zero index', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
        {
          entry: 'src/secondary.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 1, config);
    expect(code, stderr).toBe(0);

    // Only secondary should be built, not main.
    const secondaryOut = path.join(viteOutDir, 'build', 'secondary.cjs');
    const mainOut = path.join(viteOutDir, 'build', 'main.cjs');
    expect(fs.existsSync(secondaryOut)).toBe(true);
    expect(fs.existsSync(mainOut)).toBe(false);
    const contents = fs.readFileSync(secondaryOut, 'utf8');
    expect(contents).toContain('from-secondary');
  });

  it('exits nonzero and surfaces error when build fails', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/does-not-exist.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);
    expect(code).not.toBe(0);
    expect(stderr).toMatch(/does-not-exist/);
  });

  it('reports the first build and its duration when watching', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/preload.js',
          config: path.join(projectDir, 'vite.preload.config.mjs'),
          target: 'preload',
        },
      ],
      renderer: [],
    };

    const types = (messages: WorkerMessage[]) => messages.map((m) => m.type);
    const { messages, stderr } = await runWatchWorker(
      0,
      config,
      ({ messages }) =>
        types(messages).includes('first-build-done') &&
        types(messages).includes('build-done'),
    );

    expect(types(messages), stderr).toEqual(
      expect.arrayContaining(['first-build-done', 'build-done']),
    );
    expect(types(messages)).not.toContain('first-build-error');
    expect(types(messages)).not.toContain('build-error');
    // Preload targets ask the parent to reload the renderers.
    expect(types(messages)).toContain('reload-renderers');
    const done = messages.find((m) => m.type === 'build-done');
    expect(done).toMatchObject({ durationMs: expect.any(Number) });
    expect(fs.existsSync(path.join(viteOutDir, 'build', 'preload.cjs'))).toBe(
      true,
    );
  });

  it('reports a failing first build when watching', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/does-not-exist.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    // Wait for the printed error as well as the messages: the worker sends
    // `build-error` before printing, and the test times out if it never does.
    const { messages, stderr } = await runWatchWorker(
      0,
      config,
      ({ messages, stderr }) =>
        messages.some((m) => m.type === 'first-build-error') &&
        messages.some((m) => m.type === 'build-error') &&
        /does-not-exist/.test(stderr),
    );

    const firstError = messages.find((m) => m.type === 'first-build-error');
    expect(firstError, stderr).toMatchObject({
      message: expect.stringContaining('does-not-exist'),
    });
    expect(messages.find((m) => m.type === 'build-error')).toMatchObject({
      message: expect.stringContaining('does-not-exist'),
    });
    expect(messages.map((m) => m.type)).not.toContain('first-build-done');
    // The error text is also printed, so it shows up in the target's tab.
    expect(stderr).toMatch(/does-not-exist/);
  });

  it('reports a missing entry as the first watch build error', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/nope.js',
          config: path.join(projectDir, 'vite.main.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    // `electron-forge start` waits for this message, so the entry check (which
    // runs in `buildStart`) must reach it rather than leave the watcher idle.
    const { messages, stderr } = await runWatchWorker(
      0,
      config,
      ({ messages }) => messages.some((m) => m.type === 'first-build-error'),
    );

    expect(
      messages.map((m) => m.type),
      stderr,
    ).toContain('first-build-error');
    expect(messages.map((m) => m.type)).not.toContain('first-build-done');
    expect(messages.find((m) => m.type === 'first-build-error')).toMatchObject({
      message: expect.stringContaining(
        'has an entry that does not exist: "src/nope.js"',
      ),
    });
  });

  it('surfaces config validation errors from a bad user config', async () => {
    const config: Pick<VitePluginConfig, 'build' | 'renderer'> = {
      build: [
        {
          entry: 'src/main.js',
          config: path.join(projectDir, 'vite.main.esm.config.mjs'),
          target: 'main',
        },
      ],
      renderer: [],
    };

    const { code, stderr } = await runWorker('build', 0, config);

    // `spawnViteBuild` folds the worker's stderr into the error it rejects
    // with, so this is what the user ends up reading.
    expect(code).not.toBe(0);
    expect(stderr).toContain('[@electron-forge/plugin-vite]');
    expect(stderr).toContain('The main target "src/main.js"');
    expect(stderr).toContain('vite.main.esm.config.mjs');
    expect(stderr).toMatch(/emits the "es" output format into "\[name\]\.cjs"/);
  });

  it('exits nonzero when required env vars are missing', async () => {
    const { code, stderr } = await new Promise<{
      code: number | null;
      stderr: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, [workerPath], {
        env: { ...process.env, FORGE_VITE_PROJECT_DIR: projectDir },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => (stderr += c));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stderr }));
    });

    expect(code).toBe(1);
    expect(stderr).toContain('missing');
  });
});
