import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  ForgeMakeResult,
  ResolvedForgeConfig,
} from '@electron-forge/shared-types';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { PublisherERS } from '../src/PublisherERS';

const noop = () => void 0;

const baseUrl = 'https://example.com';
const token = 'FAKE_TOKEN';
const flavor = 'lite';
const version = '3.0.0';

const artifactContents = 'fake installer contents';
let tmpDir: string;
let artifactPath: string;
let existingArtifactPath: string;

const server = setupServer(
  http.post('https://example.com/api/auth/login', () =>
    HttpResponse.json({ token }),
  ),
  http.get('https://example.com/versions/sorted', () =>
    HttpResponse.json({
      total: 0,
      offset: 0,
      page: 0,
      items: [{ name: '2.0.0', assets: [], flavor: { name: 'default' } }],
    }),
  ),
  http.post('https://example.com/api/version', () => {
    return HttpResponse.json({});
  }),
  http.post('https://example.com/api/asset', () => HttpResponse.json({})),
);

describe('PublisherERS', () => {
  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'forge-publisher-ers-'));
    artifactPath = path.join(tmpDir, 'artifact');
    existingArtifactPath = path.join(tmpDir, 'existing-artifact');
    await fs.writeFile(artifactPath, artifactContents);
    await fs.writeFile(existingArtifactPath, artifactContents);
    server.listen({ onUnhandledRequest: 'error' });
  });
  afterAll(async () => {
    server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
  afterEach(() => {
    server.resetHandlers();
    vi.restoreAllMocks();
  });

  describe('new version', () => {
    it('can publish a new version to ERS', async () => {
      const publisher = new PublisherERS({
        baseUrl,
        username: 'test',
        password: 'test',
        flavor,
      });

      const makeResults: ForgeMakeResult[] = [
        {
          artifacts: [artifactPath],
          packageJSON: {
            version,
          },
          platform: 'linux',
          arch: 'x64',
        },
      ];

      const requests: Request[] = [];
      server.events.on('request:start', ({ request }) => {
        requests.push(request);
      });

      await publisher.publish({
        makeResults,
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      });

      expect(requests).toHaveLength(4);
      // creates a new version with the correct flavor, name, and channel
      expect(requests[2].url).toEqual(`${baseUrl}/api/version`);
      await expect(requests[2].json()).resolves.toEqual({
        channel: 'stable',
        flavor,
        name: version,
        notes: '',
        id: `${version}_stable`,
      });
      // uploads asset successfully
      expect(requests[3].url).toEqual(`${baseUrl}/api/asset`);
    });

    it('uploads the asset as a native multipart FormData body', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const publisher = new PublisherERS({
        baseUrl,
        username: 'test',
        password: 'test',
        flavor,
      });

      const makeResults: ForgeMakeResult[] = [
        {
          artifacts: [artifactPath],
          packageJSON: {
            version,
          },
          platform: 'linux',
          arch: 'x64',
        },
      ];

      const requests: Request[] = [];
      server.events.on('request:start', ({ request }) => {
        requests.push(request);
      });

      await publisher.publish({
        makeResults,
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      });

      const assetCall = fetchSpy.mock.calls.find(
        ([url]) => url === `${baseUrl}/api/asset`,
      );
      expect(assetCall).toBeDefined();
      const init = assetCall![1]!;

      // the body must be a FormData that global fetch knows how to serialize
      expect(init.body).toBeInstanceOf(FormData);
      const body = init.body as FormData;
      expect(body.get('token')).toEqual(token);
      expect(body.get('version')).toEqual(`${version}_${flavor}`);
      expect(body.get('platform')).toEqual('linux_64');
      const file = body.get('file');
      expect(file).toBeInstanceOf(Blob);
      expect((file as File).name).toEqual('artifact');
      await expect((file as File).text()).resolves.toEqual(artifactContents);

      // fetch must generate the multipart Content-Type (with its boundary)
      const headers = new Headers(init.headers);
      expect(headers.get('content-type')).toBeNull();
      expect(headers.get('authorization')).toEqual(`Bearer ${token}`);

      // the request that went over the wire is valid multipart data
      const assetRequest = requests.find(
        (request) => request.url === `${baseUrl}/api/asset`,
      );
      expect(assetRequest).toBeDefined();
      expect(assetRequest!.headers.get('content-type')).toMatch(
        /^multipart\/form-data; boundary=/,
      );
      const sentForm = await assetRequest!.formData();
      expect(sentForm.get('token')).toEqual(token);
      expect(sentForm.get('version')).toEqual(`${version}_${flavor}`);
      expect(sentForm.get('platform')).toEqual('linux_64');
      const sentFile = sentForm.get('file') as File;
      expect(sentFile.name).toEqual('artifact');
      await expect(sentFile.text()).resolves.toEqual(artifactContents);
    });
  });

  describe('existing version', () => {
    it('can add new assets', async () => {
      const channel = 'stable';
      const flavor = 'lite';
      const version = '2.0.0';

      // mock fetch all existing versions
      server.use(
        http.get('https://example.com/versions/sorted', () =>
          HttpResponse.json({
            total: 1,
            offset: 0,
            page: 0,
            items: [{ name: '2.0.0', assets: [], flavor: { name: 'lite' } }],
          }),
        ),
      );

      const publisher = new PublisherERS({
        baseUrl,
        username: 'test',
        password: 'test',
        channel,
        flavor,
      });

      const makeResults: ForgeMakeResult[] = [
        {
          artifacts: [artifactPath],
          packageJSON: {
            version,
          },
          platform: 'linux',
          arch: 'x64',
        },
      ];

      const requests: Request[] = [];
      server.events.on('request:start', ({ request }) => {
        requests.push(request);
      });

      await publisher.publish({
        makeResults,
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      });
      expect(requests).toHaveLength(3);
      // uploads asset successfully
      expect(requests[2].url).toEqual(`${baseUrl}/api/asset`);
    });

    it('does not replace assets for existing version', async () => {
      const channel = 'stable';
      const version = '2.0.0';

      // mock fetch all existing versions
      server.use(
        http.get('https://example.com/versions/sorted', () =>
          HttpResponse.json({
            total: 1,
            offset: 0,
            page: 0,
            items: [
              {
                name: '2.0.0',
                assets: [{ name: 'existing-artifact', platform: 'linux_64' }],
                flavor: { name: 'default' },
              },
            ],
          }),
        ),
      );

      const publisher = new PublisherERS({
        baseUrl,
        username: 'test',
        password: 'test',
        channel,
      });

      const makeResults: ForgeMakeResult[] = [
        {
          artifacts: [existingArtifactPath],
          packageJSON: {
            version,
          },
          platform: 'linux',
          arch: 'x64',
        },
      ];

      const requests: Request[] = [];
      server.events.on('request:start', ({ request }) => {
        requests.push(request);
      });

      await publisher.publish({
        makeResults,
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      });

      expect(requests).not.toContainEqual(
        expect.objectContaining({ url: `${baseUrl}/api/asset` }),
      );
    });

    it('can upload a new flavor for an existing version', async () => {
      const version = '2.0.0';
      const flavor = 'lite';

      // mock fetch all existing versions
      server.use(
        http.get('https://example.com/versions/sorted', () =>
          HttpResponse.json({
            total: 1,
            offset: 0,
            page: 0,
            items: [
              {
                name: '2.0.0',
                assets: [{ name: 'existing-artifact', platform: 'linux_64' }],
                flavor: { name: 'default' },
              },
            ],
          }),
        ),
      );

      const publisher = new PublisherERS({
        baseUrl,
        username: 'test',
        password: 'test',
        flavor,
      });

      const makeResults: ForgeMakeResult[] = [
        {
          artifacts: [artifactPath],
          packageJSON: {
            version,
          },
          platform: 'linux',
          arch: 'x64',
        },
      ];

      const requests: Request[] = [];
      server.events.on('request:start', ({ request }) => {
        requests.push(request);
      });

      await publisher.publish({
        makeResults,
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      });

      expect(requests).toHaveLength(4);

      // creates a new version with the correct flavor, name, and channel
      expect(requests[2].url).toEqual(`${baseUrl}/api/version`);
      await expect(requests[2].json()).resolves.toEqual({
        channel: 'stable',
        flavor,
        name: version,
        notes: '',
        id: `${version}_stable`,
      });

      // uploads asset successfully
      expect(requests[3].url).toEqual(`${baseUrl}/api/asset`);
    });

    // TODO: implement edge cases
    it.todo('can read the channel from the package.json version');
    it.todo('does not upload the RELEASES file');
  });

  it('fails if username and password are not provided', async () => {
    // @ts-expect-error testing invalid options
    const publisher = new PublisherERS({});

    await expect(
      publisher.publish({
        makeResults: [],
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      }),
    ).rejects.toThrow(
      'In order to publish to ERS you must set the "electronReleaseServer.baseUrl", "electronReleaseServer.username" and "electronReleaseServer.password" properties in your Forge config. See the docs for more info',
    );
  });

  it('fails if the server returns 4xx', async () => {
    server.use(
      http.post('https://example.com/api/auth/login', () =>
        HttpResponse.json({ error: 'Not Authorized' }, { status: 401 }),
      ),
    );

    const publisher = new PublisherERS({
      baseUrl,
      username: 'test',
      password: 'test',
    });
    return expect(
      publisher.publish({
        makeResults: [],
        dir: '',
        forgeConfig: {} as ResolvedForgeConfig,
        setStatusLine: noop,
      }),
    ).rejects.toThrow(
      'ERS publish failed with status code: 401 (https://example.com/api/auth/login)',
    );
  });
});
