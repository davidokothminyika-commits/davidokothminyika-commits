import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { serializeCollectionArtifact } from '../../src/artifact/collection-artifact.js';

const SCRIPT = new URL('../../scripts/validate-collection-artifact.js', import.meta.url).pathname;

const ENV = {
  GITHUB_RUN_ID: '123456789',
  GITHUB_RUN_ATTEMPT: '2',
  GITHUB_REPOSITORY: 'davidokothminyika-commits/davidokothminyika-commits',
  GITHUB_SHA: '8afbf79a3b107b88bf19965d70e6a5553c82c2be',
  GITHUB_REF: 'refs/heads/main',
};

function validArtifactObject() {
  const statistics = {
    repositories: { public: 1 },
    stars: 0,
    forks: 0,
    contributions: null,
    languages: null,
    activity: null,
  };
  const languages = { totalBytes: 0, languages: [] };
  const featured = [];
  return serializeCollectionArtifact({
    data: {
      now: '2026-12-13T10:30:00.000Z',
      identity: { login: 'davidokothminyika-commits', name: null, type: 'User' },
      publicPayload: { statistics, languages, featured },
      statistics,
      languageSummary: languages,
      featured,
      inventory: { allRepositories: [] },
    },
    identity: {
      runId: ENV.GITHUB_RUN_ID,
      runAttempt: ENV.GITHUB_RUN_ATTEMPT,
      repository: ENV.GITHUB_REPOSITORY,
      sourceCommit: ENV.GITHUB_SHA,
      ref: ENV.GITHUB_REF,
    },
    collectedAt: '2026-12-13T10:31:00.000Z',
  });
}

let dir;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'collection-artifact-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runValidator(args, env = ENV) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

describe('scripts/validate-collection-artifact.js', () => {
  it('exits 0 for a valid artifact at an explicit path and does not mutate it', () => {
    const path = join(dir, 'collection-result.json');
    const content = JSON.stringify(validArtifactObject(), null, 2);
    writeFileSync(path, content);
    const result = runValidator([path]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/validation passed/);
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('exits nonzero for a missing file', () => {
    const result = runValidator([join(dir, 'does-not-exist.json')]);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/not found or unreadable/);
  });

  it('exits nonzero for an unreadable file', () => {
    const path = join(dir, 'unreadable.json');
    writeFileSync(path, JSON.stringify(validArtifactObject()));
    chmodSync(path, 0o000);
    try {
      const result = runValidator([path]);
      expect(result.status).toBe(1);
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it('exits nonzero when identity environment is missing', () => {
    const path = join(dir, 'collection-result.json');
    writeFileSync(path, JSON.stringify(validArtifactObject()));
    const env = { ...ENV, GITHUB_RUN_ATTEMPT: '' };
    const result = runValidator([path], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/GITHUB_RUN_ATTEMPT|runAttempt/);
  });

  it('exits nonzero for tampered and wrong-attempt artifacts', () => {
    const tamperedPath = join(dir, 'tampered.json');
    const tampered = validArtifactObject();
    tampered.data.statistics.stars = 424242;
    tampered.data.publicPayload.statistics = tampered.data.statistics;
    writeFileSync(tamperedPath, JSON.stringify(tampered));
    expect(runValidator([tamperedPath]).status).toBe(1);

    const stalePath = join(dir, 'stale.json');
    const stale = validArtifactObject();
    stale.runAttempt = '1';
    writeFileSync(stalePath, JSON.stringify(stale));
    const staleResult = runValidator([stalePath]);
    expect(staleResult.status).toBe(1);
    expect(staleResult.stderr).toMatch(/runAttempt mismatch/);
    expect(existsSync(stalePath)).toBe(true);
  });
});
