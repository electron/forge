import fs from 'node:fs';
import path from 'node:path';

import {
  PublisherBase,
  PublisherOptions,
} from '@electron-forge/publisher-base';
import debug from 'debug';

import { PublisherNucleusConfig } from './Config.js';

const d = debug('electron-forge:publish:nucleus');

export default class PublisherNucleus extends PublisherBase<PublisherNucleusConfig> {
  name = 'nucleus';

  private collapseMakeResults = (
    makeResults: PublisherOptions['makeResults'],
  ) => {
    const newMakeResults: typeof makeResults = [];
    for (const result of makeResults) {
      const existingResult = newMakeResults.find(
        (nResult) =>
          nResult.arch === result.arch &&
          nResult.platform === result.platform &&
          nResult.packageJSON.version === result.packageJSON.version,
      );
      if (existingResult) {
        existingResult.artifacts.push(...result.artifacts);
      } else {
        newMakeResults.push({ ...result });
      }
    }
    return newMakeResults;
  };

  async publish({
    makeResults,
    setStatusLine,
  }: PublisherOptions): Promise<void> {
    const { config } = this;

    const collapsedResults = this.collapseMakeResults(makeResults);

    for (const [resultIdx, makeResult] of collapsedResults.entries()) {
      const msg = `Uploading distributable (${resultIdx + 1}/${collapsedResults.length})`;
      d(msg);

      setStatusLine(msg);
      const data = new FormData();
      data.append('platform', makeResult.platform);
      data.append('arch', makeResult.arch);
      data.append('version', makeResult.packageJSON.version);

      let artifactIdx = 0;
      for (const artifactPath of makeResult.artifacts) {
        // Skip the RELEASES file, it is automatically generated on the server
        if (path.basename(artifactPath).toLowerCase() === 'releases') continue;
        data.append(
          `file${artifactIdx}`,
          await fs.openAsBlob(artifactPath),
          path.basename(artifactPath),
        );
        artifactIdx += 1;
      }

      const response = await fetch(
        `${config.host}/rest/app/${config.appId}/channel/${config.channelId}/upload`,
        {
          headers: {
            Authorization: config.token,
          },
          method: 'POST',
          body: data,
        },
      );

      if (response.status !== 200) {
        throw new Error(
          `Unexpected response code from Nucleus: ${response.status}\n\nBody:\n${await response.text()}`,
        );
      }
    }
  }
}

export { PublisherNucleus, PublisherNucleusConfig };
