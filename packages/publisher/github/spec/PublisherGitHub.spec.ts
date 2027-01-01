import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ForgeArch, ForgeMakeResult } from '@electron-forge/shared-types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PublisherGitHub } from '../src/PublisherGitHub';

import type { PublisherOptions } from '@electron-forge/publisher-base';

const { mockOctokit } = vi.hoisted(() => ({
  mockOctokit: {
    repos: {
      listReleases: vi.fn(),
      createRelease: vi.fn(),
      uploadReleaseAsset: vi.fn(),
      deleteReleaseAsset: vi.fn(),
    },
  },
}));

vi.mock('../src/util/github', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/util/github')>();
  class MockGitHub extends mod.default {
    getGitHub() {
      return mockOctokit as unknown as ReturnType<
        InstanceType<typeof mod.default>['getGitHub']
      >;
    }
  }
  return { ...mod, default: MockGitHub };
});

describe('PublisherGitHub', () => {
  let tmpDir: string;

  // Artifacts are written to a directory per arch so that make results for
  // different arches can contain files with the same name
  const makeResultFor = async (
    artifactNames: string | string[],
    arch: ForgeArch = 'x64',
  ): Promise<ForgeMakeResult> => {
    const archDir = path.resolve(tmpDir, arch);
    await fs.mkdir(archDir, { recursive: true });
    const artifacts = await Promise.all(
      [artifactNames].flat().map(async (artifactName) => {
        const artifactPath = path.resolve(archDir, artifactName);
        await fs.writeFile(artifactPath, 'fake-artifact');
        return artifactPath;
      }),
    );
    return {
      artifacts,
      packageJSON: { version: '1.0.0' },
      platform: 'darwin',
      arch,
    };
  };

  const publishResults = async (
    publisher: PublisherGitHub,
    makeResults: ForgeMakeResult[],
  ) => {
    await publisher.publish({
      dir: tmpDir,
      makeResults,
      setStatusLine: vi.fn(),
    } as unknown as PublisherOptions);
  };

  const publishFor = async (
    publisher: PublisherGitHub,
    artifactName: string,
  ) => {
    await publishResults(publisher, [await makeResultFor(artifactName)]);
  };

  const uploadedNames = () =>
    mockOctokit.repos.uploadReleaseAsset.mock.calls.map(([args]) => args.name);

  beforeEach(async () => {
    // Ensure the spec does not depend on ambient credentials — CI runners
    // have no GITHUB_TOKEN, so the publisher must rely on config.authToken
    vi.stubEnv('GITHUB_TOKEN', '');
    tmpDir = await fs.mkdtemp(
      path.resolve(os.tmpdir(), 'forge-publisher-github-'),
    );
    // Simulate GitHub's eventually consistent "list releases" API by never
    // returning the release created moments earlier in the same process
    mockOctokit.repos.listReleases.mockResolvedValue({ data: [] });
    mockOctokit.repos.createRelease.mockResolvedValue({
      data: {
        id: 123,
        tag_name: 'v1.0.0',
        upload_url: 'https://example.com/upload',
        assets: [],
      },
    });
    let nextAssetId = 1;
    mockOctokit.repos.uploadReleaseAsset.mockImplementation(
      async ({ name }: { name: string }) => ({
        data: { id: nextAssetId++, name },
      }),
    );
    mockOctokit.repos.deleteReleaseAsset.mockResolvedValue({});
  });

  afterEach(async () => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('does not create a duplicate release when publishing multiple dry runs for the same version', async () => {
    const publisher = new PublisherGitHub({
      repository: { owner: 'my-owner', name: 'my-repo' },
      draft: true,
      authToken: 'fake-token',
    });

    await publishFor(publisher, 'app-1.0.0-darwin.zip');
    await publishFor(publisher, 'app-1.0.0-win32.zip');

    expect(mockOctokit.repos.createRelease).toHaveBeenCalledOnce();
    expect(mockOctokit.repos.uploadReleaseAsset).toHaveBeenCalledTimes(2);
    for (const [args] of mockOctokit.repos.uploadReleaseAsset.mock.calls) {
      expect(args.release_id).toEqual(123);
    }
  });

  describe('artifacts with the same name', () => {
    const newPublisher = (force?: boolean) =>
      new PublisherGitHub({
        repository: { owner: 'my-owner', name: 'my-repo' },
        authToken: 'fake-token',
        force,
      });

    it('skips an artifact uploaded by an earlier make run', async () => {
      const publisher = newPublisher();

      await publishResults(publisher, [
        await makeResultFor(['app-arm64.zip', 'RELEASES.json'], 'arm64'),
      ]);
      await publishResults(publisher, [
        await makeResultFor(['app-x64.zip', 'RELEASES.json'], 'x64'),
      ]);

      expect(uploadedNames()).toEqual([
        'app-arm64.zip',
        'RELEASES.json',
        'app-x64.zip',
      ]);
    });

    it('uploads only the first of several artifacts in one make run', async () => {
      const publisher = newPublisher();

      await publishResults(publisher, [
        await makeResultFor(['app-arm64.zip', 'RELEASES.json'], 'arm64'),
        await makeResultFor(['app-x64.zip', 'RELEASES.json'], 'x64'),
      ]);

      expect(uploadedNames()).toEqual([
        'app-arm64.zip',
        'RELEASES.json',
        'app-x64.zip',
      ]);
    });

    it('replaces the asset uploaded by an earlier make run with force', async () => {
      const publisher = newPublisher(true);

      await publishResults(publisher, [
        await makeResultFor('RELEASES.json', 'arm64'),
      ]);
      await publishResults(publisher, [
        await makeResultFor('RELEASES.json', 'x64'),
      ]);
      await publishResults(publisher, [
        await makeResultFor('RELEASES.json', 'universal'),
      ]);

      expect(uploadedNames()).toEqual([
        'RELEASES.json',
        'RELEASES.json',
        'RELEASES.json',
      ]);
      // Each run deletes the asset the previous run uploaded
      expect(
        mockOctokit.repos.deleteReleaseAsset.mock.calls.map(
          ([args]) => args.asset_id,
        ),
      ).toEqual([1, 2]);
    });
  });
});
