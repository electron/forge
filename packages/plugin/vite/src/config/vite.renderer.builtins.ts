import { isBuiltin } from 'node:module';

import type { Plugin } from 'vite';

const prefix = '\0electron-forge:renderer-builtin:';
const electronModules = new Set([
  'electron',
  'electron/common',
  'electron/renderer',
]);

function isRendererBuiltin(id: string) {
  return electronModules.has(id) || isBuiltin(id);
}

// Requiring `electron` in the build process returns the path to the executable,
// not the renderer API. Only the unbundled dev server needs static export names.
const electronExports = [
  'clipboard',
  'contextBridge',
  'crashReporter',
  'ipcRenderer',
  'nativeImage',
  'sharedTexture',
  'shell',
  'webFrame',
  'webUtils',
];

export function pluginRendererBuiltins(serve: boolean): Plugin {
  return {
    name: '@electron-forge/plugin-vite:renderer-builtins',
    enforce: 'pre',
    resolveId(source) {
      if (isRendererBuiltin(source)) return prefix + source;
    },
    load(id) {
      if (!id.startsWith(prefix)) return;
      const source = id.slice(prefix.length);
      if (!isRendererBuiltin(source)) return;

      // Bare imports don't resolve in Chromium. Defer to the window's require,
      // not the bundler's, and let Rolldown handle CommonJS interop in builds.
      const runtime = `globalThis.require(${JSON.stringify(source)})`;
      if (!serve) return `module.exports = ${runtime};`;

      const names = electronModules.has(source)
        ? electronExports
        : Object.keys(process.getBuiltinModule(source)!);
      return [
        `const mod = ${runtime};`,
        'export default mod;',
        ...names
          .filter((name) => name !== 'default')
          .map((name, index) => {
            const key = JSON.stringify(name);
            return `const e${index} = mod[${key}]; export { e${index} as ${key} };`;
          }),
      ].join('\n');
    },
  };
}
