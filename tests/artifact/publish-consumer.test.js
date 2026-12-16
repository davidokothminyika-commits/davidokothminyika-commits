import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Publisher persistence is mocked so generation tests never write profile
// files; everything else (config, template context, generators) is real
// production code.
vi.mock('../../src/publisher/index.js', () => {
  class PublishError extends Error {
    constructor(message) {
      super(message);
      this.name = 'PublishError';
    }
  }
  return {
    PublishError,
    resolvePublishTargets: vi.fn(() => ({
      readme: 'README.md',
      banner: 'assets/generated/banner.svg',
      languageChart: 'assets/generated/languages.svg',
      stagingDirectory: 'build',
    })),
    stageOutputs: vi.fn(async ({ outputs }) => ({
      files: outputs.map((output) => ({ target: output.target })),
    })),
    publishStaged: vi.fn(async ({ staged }) => ({
      published: staged.files.map((file) => ({ target: file.target })),
    })),
  };
});

// API/pipeline modules are tripwired: the generation path must never import
// or invoke them. If publish.js regresses to recollection, these throw.
vi.mock('../../src/api/index.js', () => ({
  createGitHubClients: vi.fn(() => {
    throw new Error('createGitHubClients must not be called by generation');
  }),
  verifyAuthenticatedUser: vi.fn(() => {
    throw new Error('verifyAuthenticatedUser must not be called by generation');
  }),
}));
vi.mock('../../src/pipeline/index.js', () => ({
  runProfilePipeline: vi.fn(() => {
    throw new Error('runProfilePipeline must not be called by generation');
  }),
}));

import { loadConfig } from '../../src/config/index.js';
import { stageOutputs } from '../../src/publisher/index.js';
import { loadVerifiedCollectionData, publishProfile } from '../../scripts/publish.js';
import { serializeCollectionArtifact } from '../../src/artifact/collection-artifact.js';
import { silentLogger } from '../../src/utils/logger.js';

const IDENTITY = {
  runId: '123456789',
  runAttempt: '2',
  repository: 'davidokothminyika-commits/davidokothminyika-commits',
  sourceCommit: '8afbf79a3b107b88bf19965d70e6a5553c82c2be',
  ref: 'refs/heads/main',
};

function fixtureData() {
  const statistics = {
    repositories: { total: 2, public: 2 },
    stars: 7,
    forks: 3,
    contributions: { total: 321, window: { fromDate: '2025-01-01', toDate: '2026-01-01' } },
    languages: { totalBytes: 3600, languageCount: 2 },
    activity: {
      items: [
        {
          type: 'PushEvent',
          repository: 'davidokothminyika-commits/hotelsystem',
          createdAt: '2026-10-20T12:31:37.000Z',
        },
      ],
      coverage: { complete: true },
    },
  };
  const languages = {
    totalBytes: 3600,
    languages: [
      { name: 'JavaScript', bytes: 3000, percentage: 83.33, displayPercentage: 83.33, rank: 1 },
      { name: 'HTML', bytes: 600, percentage: 16.67, displayPercentage: 16.67, rank: 2 },
    ],
  };
  const featured = [
    { fullName: 'davidokothminyika-commits/hotelsystem', name: 'hotelsystem', stars: 5, forks: 1 },
  ];
  return {
    now: '2026-12-13T10:30:00.000Z',
    identity: {
      login: 'davidokothminyika-commits',
      id: 42,
      name: 'David Okoth Minyika',
      type: 'User',
    },
    publicPayload: { statistics, languages, featured },
    statistics,
    languageSummary: languages,
    featured,
    inventory: {
      allRepositories: [
        { fullName: 'davidokothminyika-commits/hotelsystem', name: 'hotelsystem', private: false },
      ],
    },
  };
}

function validEnvelope() {
  return serializeCollectionArtifact({
    data: fixtureData(),
    identity: { ...IDENTITY },
    collectedAt: '2026-12-13T10:31:00.000Z',
  });
}

let dir;

beforeEach(() => {
  vi.clearAllMocks();
  dir = mkdtempSync(join(tmpdir(), 'publish-consumer-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeArtifact(artifact, name = 'collection-result.json') {
  const path = join(dir, name);
  writeFileSync(path, typeof artifact === 'string' ? artifact : JSON.stringify(artifact, null, 2));
  return path;
}

describe('loadVerifiedCollectionData (consumer trust boundary)', () => {
  it('accepts a valid artifact and returns the verified snapshot', () => {
    const path = writeArtifact(validEnvelope());
    const verified = loadVerifiedCollectionData({ artifactPath: path, expectedIdentity: IDENTITY });
    expect(verified.data.publicPayload.statistics.stars).toBe(7);
    expect(verified.data.languageSummary.languages).toHaveLength(2);
    expect(verified.data.featured).toHaveLength(1);
  });

  it('rejects missing, unreadable and malformed artifacts', () => {
    expect(() =>
      loadVerifiedCollectionData({
        artifactPath: join(dir, 'absent.json'),
        expectedIdentity: IDENTITY,
      }),
    ).toThrow(/not found/);
    expect(() => loadVerifiedCollectionData({ expectedIdentity: IDENTITY })).toThrow(
      /path is required/,
    );

    const malformed = writeArtifact('{"schemaVersion":', 'malformed.json');
    expect(() =>
      loadVerifiedCollectionData({ artifactPath: malformed, expectedIdentity: IDENTITY }),
    ).toThrow(/not valid JSON/);

    const unreadable = writeArtifact(validEnvelope(), 'unreadable.json');
    chmodSync(unreadable, 0o000);
    try {
      expect(() =>
        loadVerifiedCollectionData({ artifactPath: unreadable, expectedIdentity: IDENTITY }),
      ).toThrow(/unreadable/);
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  it('rejects invalid schema, tampered payload and bad digest', () => {
    const badVersion = validEnvelope();
    badVersion.schemaVersion = 'v9.9.9';
    expect(() =>
      loadVerifiedCollectionData({
        artifactPath: writeArtifact(badVersion, 'v.json'),
        expectedIdentity: IDENTITY,
      }),
    ).toThrow(/unsupported schema version/);

    const tampered = validEnvelope();
    tampered.data.statistics.stars = 999999;
    tampered.data.publicPayload.statistics = tampered.data.statistics;
    expect(() =>
      loadVerifiedCollectionData({
        artifactPath: writeArtifact(tampered, 't.json'),
        expectedIdentity: IDENTITY,
      }),
    ).toThrow(/integrity check failed/);

    const badDigest = validEnvelope();
    badDigest.integrity = `sha256:${'0'.repeat(64)}`;
    expect(() =>
      loadVerifiedCollectionData({
        artifactPath: writeArtifact(badDigest, 'd.json'),
        expectedIdentity: IDENTITY,
      }),
    ).toThrow(/digest mismatch/);
  });

  it.each([
    ['runId', { runId: '555' }, /runId mismatch/],
    ['runAttempt', { runAttempt: '1' }, /runAttempt mismatch/],
    ['repository', { repository: 'other/repo' }, /repository mismatch/],
    ['sourceCommit', { sourceCommit: '0'.repeat(40) }, /sourceCommit mismatch/],
    ['ref', { ref: 'refs/heads/other' }, /ref mismatch/],
  ])('rejects wrong %s', (_label, override, pattern) => {
    const path = writeArtifact(validEnvelope());
    expect(() =>
      loadVerifiedCollectionData({
        artifactPath: path,
        expectedIdentity: { ...IDENTITY, ...override },
      }),
    ).toThrow(pattern);
  });

  it('rejects when identity environment is absent (no expectedIdentity injected)', () => {
    const path = writeArtifact(validEnvelope());
    const saved = { ...process.env };
    for (const key of [
      'GITHUB_RUN_ID',
      'GITHUB_RUN_ATTEMPT',
      'GITHUB_REPOSITORY',
      'GITHUB_SHA',
      'GITHUB_REF',
    ]) {
      delete process.env[key];
    }
    try {
      expect(() => loadVerifiedCollectionData({ artifactPath: path })).toThrow(
        /missing required environment variable/,
      );
    } finally {
      Object.assign(process.env, saved);
    }
  });
});

describe('publishProfile generation inputs', () => {
  it('generates README and assets from the same verified snapshot', async () => {
    const config = loadConfig();
    const path = writeArtifact(validEnvelope());
    const collectionData = loadVerifiedCollectionData({
      artifactPath: path,
      expectedIdentity: IDENTITY,
    });

    const published = await publishProfile({ collectionData, config, logger: silentLogger });

    expect(stageOutputs).toHaveBeenCalledTimes(1);
    const { outputs } = stageOutputs.mock.calls[0][0];
    expect(outputs.map((o) => o.target)).toEqual([
      'README.md',
      'assets/generated/banner.svg',
      'assets/generated/languages.svg',
    ]);
    const readme = outputs[0].content;
    // Same snapshot: statistics, languages and featured all from the fixture.
    expect(readme).toContain('Stars: 7');
    expect(readme).toContain('Contributions: 321');
    expect(readme).toContain('JavaScript: 83.33%');
    expect(readme).toContain('davidokothminyika-commits/hotelsystem');
    expect(outputs[2].content).toContain('JavaScript');
    expect(published.published.map((f) => f.target)).toEqual(outputs.map((o) => o.target));
  });

  it('fails immediately without collectionData and stages nothing', async () => {
    const config = loadConfig();
    await expect(publishProfile({ config, logger: silentLogger })).rejects.toThrow(
      /collectionData is required/,
    );
    await expect(
      publishProfile({ collectionData: null, config, logger: silentLogger }),
    ).rejects.toThrow(/collectionData is required/);
    expect(stageOutputs).not.toHaveBeenCalled();
  });

  it('fails before generation on invalid collection data and stages nothing', async () => {
    const config = loadConfig();
    const broken = validEnvelope();
    broken.data = { ...broken.data };
    delete broken.data.publicPayload;
    await expect(
      publishProfile({ collectionData: broken, config, logger: silentLogger }),
    ).rejects.toThrow();
    expect(stageOutputs).not.toHaveBeenCalled();
  });
});
