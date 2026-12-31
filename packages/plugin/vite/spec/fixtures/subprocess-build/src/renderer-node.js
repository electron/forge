import path, { extname } from 'node:path';
import * as fs from 'fs/promises';
import { ipcRenderer } from 'electron';

ipcRenderer.send(
  'ready',
  path.basename('a/b'),
  extname('renderer.js'),
  typeof fs.readFile,
  process.env.RUNTIME,
);
