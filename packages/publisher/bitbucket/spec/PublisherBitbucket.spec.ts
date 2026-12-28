import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PublisherOptions } from '@electron-forge/publisher-base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PublisherBitbucket } from '../src/PublisherBitbucket';

const noop = () => void 0;

const apiUrl =
  'https://api.bitbucket.org/2.0/repositories/owner/repo/downloads';

describe('PublisherBitbucket', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'forge-publisher-bitbucket-'),
    );
    await fs.writeFile(path.join(tmpDir, 'app-1.0.0.dmg'), 'fake dmg');
    await fs.writeFile(path.join(tmpDir, 'app-1.0.0.zip'), 'fake zip');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('uploads the artifacts as a native multipart FormData body', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (_url, init) =>
        init?.method === 'HEAD'
          ? new Response(null, { status: 404 })
          : new Response(null, { status: 201 }),
      );

    const publisher = new PublisherBitbucket({
      repository: { owner: 'owner', name: 'repo' },
      auth: { username: 'user', appPassword: 'password' },
    });

    await publisher.publish({
      makeResults: [
        {
          artifacts: [
            path.join(tmpDir, 'app-1.0.0.dmg'),
            path.join(tmpDir, 'app-1.0.0.zip'),
          ],
          packageJSON: { version: '1.0.0' },
          platform: 'darwin',
          arch: 'arm64',
        },
      ],
      dir: '',
      forgeConfig: {} as PublisherOptions['forgeConfig'],
      setStatusLine: noop,
    });

    const uploadCall = fetchSpy.mock.calls.find(
      ([, init]) => init?.method === 'POST',
    );
    expect(uploadCall).toBeDefined();
    const [url, init] = uploadCall!;
    expect(url).toEqual(apiUrl);

    // the body must be a FormData that global fetch knows how to serialize
    expect(init!.body).toBeInstanceOf(FormData);
    const files = (init!.body as FormData).getAll('files') as File[];
    expect(files).toHaveLength(2);
    expect(files.map((file) => file.name)).toEqual([
      'app-1.0.0.dmg',
      'app-1.0.0.zip',
    ]);
    await expect(files[0].text()).resolves.toEqual('fake dmg');
    await expect(files[1].text()).resolves.toEqual('fake zip');

    // fetch must generate the multipart Content-Type (with its boundary)
    const headers = new Headers(init!.headers);
    expect(headers.get('content-type')).toBeNull();
    expect(headers.get('authorization')).toEqual(
      `Basic ${Buffer.from('user:password').toString('base64')}`,
    );

    // the request fetch would send is valid multipart data
    const request = new Request(url as string, init);
    expect(request.headers.get('content-type')).toMatch(
      /^multipart\/form-data; boundary=/,
    );
    const sentFiles = (await request.formData()).getAll('files') as File[];
    expect(sentFiles.map((file) => file.name)).toEqual([
      'app-1.0.0.dmg',
      'app-1.0.0.zip',
    ]);
    await expect(sentFiles[1].text()).resolves.toEqual('fake zip');
  });
});
