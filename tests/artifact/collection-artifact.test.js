import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  buildCollectionData,
  canonicalStringify,
  CollectionArtifactError,
  computeIntegrity,
  identityFromEnv,
  parseAndVerifyCollectionArtifact,
  serializeCollectionArtifact,
  validateCollectionData,
} from '../../src/artifact/collection-artifact.js';

const IDENTITY = {
  runId: '123456789',
  runAttempt: '2',
  repository: 'davidokothminyika-commits/davidokothminyika-commits',
  sourceCommit: '8afbf79a3b107b88bf19965d70e6a5553c82c2be',
  ref: 'refs/heads/main',
};

function statisticsFixture() {
  return {
    repositories: { total: 3, public: 2, private: 1 },
    stars: 9,
    forks: 1,
    contributions: { total: 10, activeDays: 3, calendarDays: 365 },
    languages: { totalBytes: 3600, languageCount: 1 },
    activity: {
      items: [{ type: 'PushEvent', repository: 'o/r', createdAt: '2026-01-01T00:00:00Z' }],
      coverage: null,
    },
  };
}

function languageSummaryFixture() {
  return {
    totalBytes: 3600,
    publicRepositoryCount: 2,
    languages: [
      { name: 'JavaScript', bytes: 3600, percentage: 100, displayPercentage: 100, rank: 1 },
    ],
  };
}

function validData() {
  const statistics = statisticsFixture();
  const languages = languageSummaryFixture();
  const featured = [
    {
      fullName: 'davidokothminyika-commits/davidokothminyika-commits',
      name: 'davidokothminyika-commits',
    },
  ];
  return {
    now: '2026-12-13T10:30:00.000Z',
    identity: { login: 'davidokothminyika-commits', id: 42, name: 'David', type: 'User' },
    publicPayload: { statistics, languages, featured },
    statistics,
    languageSummary: languages,
    featured,
    inventory: { allRepositories: [{ fullName: 'o/r', name: 'r', private: false }] },
  };
}

function validArtifact(overrides = {}) {
  return serializeCollectionArtifact({
    data: validData(),
    identity: { ...IDENTITY },
    collectedAt: '2026-12-13T10:31:00.000Z',
    ...overrides,
  });
}

function verify(raw, expectedIdentity = IDENTITY) {
  return parseAndVerifyCollectionArtifact(raw, { expectedIdentity });
}

function verifyObject(artifact, expectedIdentity = IDENTITY) {
  return verify(JSON.stringify(artifact), expectedIdentity);
}

describe('canonical serialization + integrity primitives', () => {
  it('sorts keys at every depth deterministically', () => {
    expect(canonicalStringify({ b: { d: 1, c: 2 }, a: [3, { z: 1, y: 2 }] })).toBe(
      '{"a":[3,{"y":2,"z":1}],"b":{"c":2,"d":1}}',
    );
  });

  it('produces a sha256:<hex> integrity value and byte size', () => {
    const { integrity, dataByteSize } = computeIntegrity(validData());
    expect(integrity).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(dataByteSize).toBe(Buffer.byteLength(canonicalStringify(validData()), 'utf8'));
  });
});

describe('schema validation', () => {
  it('accepts a complete valid artifact', () => {
    const artifact = validArtifact();
    expect(verifyObject(artifact).data).toEqual(validData());
    expect(artifact.schemaVersion).toBe('v1.1.0');
    expect(artifact.collectionStatus).toBe('complete');
  });

  it('accepts an empty-but-legitimate collection (no languages/repos)', () => {
    const data = validData();
    data.publicPayload.languages = { totalBytes: 0, languages: [] };
    data.languageSummary = data.publicPayload.languages;
    data.inventory = { allRepositories: [] };
    expect(() => validateCollectionData(data)).not.toThrow();
  });

  it('rejects missing publicPayload, statistics, languageSummary and other required fields', () => {
    for (const field of [
      'publicPayload',
      'statistics',
      'languageSummary',
      'featured',
      'inventory',
      'identity',
      'now',
    ]) {
      const data = validData();
      delete data[field];
      expect(() => validateCollectionData(data), field).toThrow(CollectionArtifactError);
    }
    const noStats = validData();
    delete noStats.publicPayload.statistics;
    expect(() => validateCollectionData(noStats)).toThrow(/publicPayload.*statistics/);
    const noLangs = validData();
    delete noLangs.publicPayload.languages;
    expect(() => validateCollectionData(noLangs)).toThrow(/publicPayload.*languages/);
  });

  it('rejects null where objects/arrays are required, but accepts null statistics sub-sections', () => {
    const nullPayload = validData();
    nullPayload.publicPayload = null;
    expect(() => validateCollectionData(nullPayload)).toThrow();

    const nullRepos = validData();
    nullRepos.inventory.allRepositories = null;
    nullRepos.publicPayload.statistics = nullRepos.statistics;
    expect(() => validateCollectionData(nullRepos)).toThrow(/allRepositories/);

    const nullableSections = validData();
    nullableSections.statistics.contributions = null;
    nullableSections.statistics.languages = null;
    nullableSections.statistics.activity = null;
    nullableSections.publicPayload.statistics = nullableSections.statistics;
    expect(() => validateCollectionData(nullableSections)).not.toThrow();
  });

  it('rejects wrong primitive types and malformed nested structures', () => {
    const badNow = validData();
    badNow.now = 123;
    expect(() => validateCollectionData(badNow)).toThrow(/now/);

    const badPublicCount = validData();
    badPublicCount.statistics.repositories.public = 'two';
    badPublicCount.publicPayload.statistics = badPublicCount.statistics;
    expect(() => validateCollectionData(badPublicCount)).toThrow(/repositories\.public/);

    const badLanguage = validData();
    badLanguage.languageSummary.languages[0].bytes = '3600';
    badLanguage.publicPayload.languages = badLanguage.languageSummary;
    expect(() => validateCollectionData(badLanguage)).toThrow(/bytes/);

    // identity.name is optional; if present, must be a string or null
    const badName = validData();
    badName.identity.name = 123;
    expect(() => validateCollectionData(badName)).toThrow(/name/);

    // login, id, type, tokenKind, scopes are no longer validated in data.identity
    const noLoginCheck = validData();
    noLoginCheck.identity.login = '';
    // should not throw since login is no longer validated
    expect(() => validateCollectionData(noLoginCheck)).not.toThrow(/login/);
  });

  it('rejects inconsistent duplicated fields (statistics vs publicPayload.statistics)', () => {
    const data = validData();
    data.statistics = { ...data.statistics, stars: 999 };
    expect(() => validateCollectionData(data)).toThrow(/identical/);
  });

  it('rejects unsupported schema version, artifact type and collection status', () => {
    const badVersion = validArtifact();
    badVersion.schemaVersion = 'v2.0.0';
    expect(() => verifyObject(badVersion)).toThrow(/unsupported schema version/);

    const badType = validArtifact();
    badType.artifactType = 'something-else';
    expect(() => verifyObject(badType)).toThrow(/artifact type/);

    const badStatus = validArtifact();
    badStatus.collectionStatus = 'partial';
    expect(() => verifyObject(badStatus)).toThrow(/not complete/);
  });

  it('rejects invalid timestamps and malformed envelope identity values', () => {
    const badCollectedAt = validArtifact();
    badCollectedAt.collectedAt = 'not-a-date';
    expect(() => verifyObject(badCollectedAt)).toThrow(/collectedAt/);

    const badSha = validArtifact();
    badSha.sourceCommit = '8afbf79';
    expect(() => verifyObject(badSha)).toThrow(/sourceCommit/);

    const numericRunId = validArtifact();
    numericRunId.runId = 123456789;
    expect(() => verifyObject(numericRunId)).toThrow(/runId/);

    const emptyRepo = validArtifact();
    emptyRepo.repository = '';
    expect(() => verifyObject(emptyRepo)).toThrow(/repository/);
  });
});

describe('integrity verification', () => {
  it('rejects missing integrity and invalid digest formats', () => {
    const missing = validArtifact();
    delete missing.integrity;
    expect(() => verifyObject(missing)).toThrow(/integrity/);

    for (const bad of ['sha256:XYZ', 'abc123', 'sha256:', 'SHA256:' + 'a'.repeat(64)]) {
      const artifact = validArtifact();
      artifact.integrity = bad;
      expect(() => verifyObject(artifact), bad).toThrow(/integrity/);
    }
  });

  it('rejects a wrong (well-formed) digest and a tampered payload', () => {
    const wrongDigest = validArtifact();
    wrongDigest.integrity = `sha256:${'0'.repeat(64)}`;
    expect(() => verifyObject(wrongDigest)).toThrow(/digest mismatch/);

    const tampered = validArtifact();
    tampered.data.statistics.stars = 100000;
    tampered.data.publicPayload.statistics = tampered.data.statistics;
    expect(() => verifyObject(tampered)).toThrow(/integrity check failed/);
  });

  it('rejects tampered protected metadata (runId changed without re-signing identity check)', () => {
    const tampered = validArtifact();
    tampered.runId = '999999999';
    expect(() => verifyObject(tampered)).toThrow(/runId mismatch/);
  });

  it('rejects truncated and malformed JSON and empty input', () => {
    const raw = JSON.stringify(validArtifact());
    expect(() => verify(raw.slice(0, 40))).toThrow(/not valid JSON/);
    expect(() => verify('{"schemaVersion":')).toThrow(/not valid JSON/);
    expect(() => verify('')).toThrow(/empty/);
    expect(() => verify('   ')).toThrow(/empty/);
  });

  it('rejects a digest computed over non-canonical serialization', () => {
    const artifact = validArtifact();
    const nonCanonicalDigest = createHash('sha256')
      .update(JSON.stringify(artifact.data), 'utf8')
      .digest('hex');
    artifact.integrity = `sha256:${nonCanonicalDigest}`;
    expect(() => verifyObject(artifact)).toThrow(/digest mismatch/);
  });
});

describe('identity validation', () => {
  it('accepts matching run ID and attempt independently validated', () => {
    expect(() => verifyObject(validArtifact(), { ...IDENTITY })).not.toThrow();
  });

  it('rejects wrong run ID, wrong attempt (stale), wrong repository, wrong SHA and wrong ref', () => {
    const artifact = validArtifact();
    expect(() => verifyObject(artifact, { ...IDENTITY, runId: '111' })).toThrow(/runId mismatch/);
    expect(() => verifyObject(artifact, { ...IDENTITY, runAttempt: '1' })).toThrow(
      /runAttempt mismatch/,
    );
    expect(() => verifyObject(artifact, { ...IDENTITY, repository: 'other/repo' })).toThrow(
      /repository mismatch/,
    );
    expect(() => verifyObject(artifact, { ...IDENTITY, sourceCommit: '0'.repeat(40) })).toThrow(
      /sourceCommit mismatch/,
    );
    expect(() => verifyObject(artifact, { ...IDENTITY, ref: 'refs/heads/other' })).toThrow(
      /ref mismatch/,
    );
  });

  it('rejects a valid-digest artifact from a previous attempt (stale rerun)', () => {
    const previousAttempt = serializeCollectionArtifact({
      data: validData(),
      identity: { ...IDENTITY, runAttempt: '1' },
    });
    // Digest is perfectly valid, identity is stale.
    expect(() => verifyObject(previousAttempt, IDENTITY)).toThrow(/runAttempt mismatch/);
  });

  it('rejects missing artifact identity metadata', () => {
    const artifact = validArtifact();
    delete artifact.runAttempt;
    expect(() => verifyObject(artifact)).toThrow(/runAttempt/);
    const noSha = validArtifact();
    delete noSha.sourceCommit;
    expect(() => verifyObject(noSha)).toThrow(/sourceCommit/);
  });

  it('identityFromEnv requires every GitHub Actions value and rejects malformed ones', () => {
    const env = {
      GITHUB_RUN_ID: IDENTITY.runId,
      GITHUB_RUN_ATTEMPT: IDENTITY.runAttempt,
      GITHUB_REPOSITORY: IDENTITY.repository,
      GITHUB_SHA: IDENTITY.sourceCommit,
      GITHUB_REF: IDENTITY.ref,
    };
    expect(identityFromEnv(env)).toEqual(IDENTITY);
    for (const key of Object.keys(env)) {
      const incomplete = { ...env };
      delete incomplete[key];
      expect(() => identityFromEnv(incomplete), key).toThrow(
        /missing required environment variable/,
      );
    }
    expect(() => identityFromEnv({ ...env, GITHUB_SHA: 'abc' })).toThrow(/sourceCommit/);
    expect(() => identityFromEnv({ ...env, GITHUB_RUN_ATTEMPT: '0' })).toThrow(/runAttempt/);
    expect(() => identityFromEnv({ ...env, GITHUB_REF: 'main' })).toThrow(/ref/);
  });

  it('serializeCollectionArtifact rejects missing/malformed producer identity', () => {
    expect(() =>
      serializeCollectionArtifact({ data: validData(), identity: { ...IDENTITY, runId: '' } }),
    ).toThrow(/runId/);
    expect(() => serializeCollectionArtifact({ data: validData(), identity: undefined })).toThrow();
  });
});

describe('buildCollectionData producer mapping', () => {
  it('maps a pipeline result to the consumer contract without extra API data', () => {
    const statistics = statisticsFixture();
    const languages = languageSummaryFixture();
    const featured = [{ fullName: 'o/r' }];
    const result = {
      now: new Date('2026-12-13T10:30:00.000Z'),
      identity: { login: 'davidokothminyika-commits', name: null, type: 'User' },
      inventory: {
        allRepositories: [{ fullName: 'o/r' }],
        coverage: { pagesFetched: 1 },
        repositories: [],
      },
      aggregation: { languages: [], totalBytes: 1 },
      contributions: { total: 1 },
      activity: { items: [] },
      statistics,
      languageSummary: languages,
      statisticsSummary: { repositories: { public: 2 } },
      featured,
      publicPayload: { statistics, languages, featured },
    };
    const data = buildCollectionData(result);
    expect(data.now).toBe('2026-12-13T10:30:00.000Z');
    // Identity is narrowed to name only; login/id/type removed from data.identity
    expect(data.identity).toEqual({ name: null });
    // Repository inventory is projected to public-only allowlisted fields;
    // private records are excluded, and private: false is preserved for leak-gate consistency.
    expect(data.inventory).toEqual({
      allRepositories: [{ fullName: 'o/r', private: false }],
    });
    expect(data.statistics).toBe(statistics);
    expect(data.languageSummary).toBe(languages);
    expect(() => validateCollectionData(data)).not.toThrow();
    const artifact = serializeCollectionArtifact({ data, identity: { ...IDENTITY } });
    expect(() => verifyObject(artifact)).not.toThrow();
  });
});
