import { describe, expect, it } from 'vitest';

import { PublisherStatic, StaticPublisherConfig } from '../src/PublisherStatic';

class PublisherImpl extends PublisherStatic<StaticPublisherConfig> {
  defaultPlatforms = [];

  name = 'test';

  public exposedKeyForArtifact = this.keyForArtifact;
}

describe('PublisherStatic', () => {
  describe('keyForArtifact', () => {
    it('should by default concat prefix, platform, arch and filename', () => {
      const publisher = new PublisherImpl({});
      expect(
        publisher.exposedKeyForArtifact({
          platform: 'linux',
          arch: 'x64',
          keyPrefix: 'stuff',
          version: '1.0.0',
          path: import.meta.filename,
        }),
      ).toEqual('stuff/linux/x64/StaticPublisher.spec.ts');
    });

    it('should call the provided method', () => {
      const publisher = new PublisherImpl({
        keyResolver: () => 'lololol',
      });
      expect(
        publisher.exposedKeyForArtifact({
          platform: 'linux',
          arch: 'x64',
          keyPrefix: 'stuff',
          version: '1.0.0',
          path: import.meta.filename,
        }),
      ).toEqual('lololol');
    });
  });
});
