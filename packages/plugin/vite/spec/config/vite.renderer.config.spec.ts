import { createRequire } from 'node:module';
import path from 'node:path';

import { build, createServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ViteConfigGenerator from '../../src/ViteConfig';

const root = path.resolve(import.meta.dirname, '../fixtures/subprocess-build');
const config = path.join(root, 'vite.renderer.config.mjs');
const require = createRequire(import.meta.url);
const send = vi.fn();

function importModule(code: string) {
  return import(`data:text/javascript,${encodeURIComponent(code)}`);
}

function rendererConfigs(isProd: boolean) {
  return new ViteConfigGenerator(
    {
      build: [],
      renderer: [
        { name: 'trusted', config, nodeIntegration: true },
        { name: 'sandboxed', config, nodeIntegration: false },
      ],
    },
    root,
    isProd,
  ).getRendererConfig();
}

describe('Vite renderer Node integration', () => {
  beforeEach(() => {
    vi.stubGlobal('require', (id: string) =>
      id === 'electron' || id === 'electron/renderer'
        ? { ipcRenderer: { send } }
        : require(id),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    send.mockClear();
  });

  it('loads built-ins at runtime in the production browser bundle', async () => {
    const [renderer] = await rendererConfigs(true);
    const result = await build({
      ...renderer,
      configFile: false,
      logLevel: 'silent',
      build: {
        ...renderer.build,
        write: false,
        rolldownOptions: { input: path.join(root, 'src/renderer-node.js') },
      },
    });
    if (!('output' in result)) throw new Error('Expected a single build');
    const entry = result.output.find(
      (chunk) => chunk.type === 'chunk' && chunk.isEntry,
    );
    if (entry?.type !== 'chunk') throw new Error('Missing renderer bundle');
    vi.stubEnv('RUNTIME', 'from-window');
    await importModule(entry.code);
    expect(send).toHaveBeenCalledWith(
      'ready',
      'b',
      '.js',
      'function',
      'from-window',
    );
  });

  it('serves browser-loadable ES modules only for the opted-in renderer', async () => {
    const [renderer, sandboxed] = await rendererConfigs(false);
    expect(sandboxed.optimizeDeps).toBeUndefined();
    expect(sandboxed.cacheDir).not.toEqual(renderer.cacheDir);
    const server = await createServer({
      ...renderer,
      configFile: false,
      server: { middlewareMode: true, hmr: false },
      resolve: {
        ...renderer.resolve,
        alias: { 'fixture-dep': path.join(root, 'vendor/renderer-dep.cjs') },
      },
      optimizeDeps: {
        ...renderer.optimizeDeps,
        noDiscovery: true,
        include: ['fixture-dep'],
      },
    });
    try {
      const load = async (id: string) => {
        const resolved =
          await server.environments.client.pluginContainer.resolveId(id);
        const result = await server.transformRequest(resolved!.id);
        return importModule(result!.code);
      };
      const { default: pathModule, basename } = await load('node:path');
      expect(basename('a/b')).toBe('b');
      expect(pathModule.basename).toBe(basename);
      expect((await load('fs/promises')).readFile).toBeTypeOf('function');
      expect((await load('electron/renderer')).ipcRenderer.send).toBe(send);
      const dep = await load('fixture-dep');
      expect(dep.default('a/b')).toBe('b');
    } finally {
      await server.close();
    }
  });
});
