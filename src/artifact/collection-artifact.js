import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Versioned collection artifact contract (Phase 15C.2.7).
 *
 * Single owner of serialization, canonicalization, integrity, schema and
 * workflow-identity validation for the collect -> generate handoff.
 * `scripts/collect.js` produces artifacts through this module and
 * `scripts/validate-collection-artifact.js` (and, in a later phase,
 * `scripts/publish.js`) verifies them through the same code path, so the
 * producer and consumer can never drift apart.
 *
 * Integrity contract:
 * - Digest input is the canonical serialization of `data` ONLY (the
 *   `integrity` field itself is excluded; envelope identity fields are
 *   exact-compared separately).
 * - Canonical serialization: JSON with object keys sorted lexicographically
 *   at every depth, arrays preserved in order, UTF-8 encoded.
 * - `integrity` format: `sha256:<64 lowercase hex chars>`.
 * - `dataByteSize` is the byte length of that canonical serialization.
 * - Verification parses the exact bytes supplied by the caller, recomputes
 *   the digest over the parsed `data`, and compares in constant time.
 *   Callers must pass the buffer they will consume; never re-read the file.
 */

export const SCHEMA_VERSION = 'v1.1.0';
export const ARTIFACT_TYPE = 'collection-result';
export const COLLECTION_STATUS_COMPLETE = 'complete';

const RUN_ID_PATTERN = /^[0-9]+$/;
const RUN_ATTEMPT_PATTERN = /^[1-9][0-9]*$/;
const REPOSITORY_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const SOURCE_COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const INTEGRITY_PATTERN = /^sha256:[0-9a-f]{64}$/;

const DATA_FIELDS = [
  'now',
  'identity',
  'publicPayload',
  'statistics',
  'languageSummary',
  'featured',
  'inventory',
];

export class CollectionArtifactError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CollectionArtifactError';
  }
}

function fail(message) {
  throw new CollectionArtifactError(message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isPlainObject(value)) {
    fail(`${label} must be an object`);
  }
  return value;
}

function requireNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    fail(`${label} must be a non-negative integer`);
  }
  return value;
}

/**
 * Deterministic canonical serialization: object keys sorted at every depth.
 * `undefined`/function/symbol values follow JSON.stringify semantics
 * (dropped from objects, null in arrays) so producer and verifier agree.
 */
export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      const serialized = canonicalStringify(item);
      return serialized === undefined ? 'null' : serialized;
    });
    return `[${items.join(',')}]`;
  }
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const serialized = canonicalStringify(value[key]);
    if (serialized !== undefined) {
      parts.push(`${JSON.stringify(key)}:${serialized}`);
    }
  }
  return `{${parts.join(',')}}`;
}

export function computeIntegrity(data) {
  const canonical = canonicalStringify(data);
  const digest = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return {
    integrity: `sha256:${digest}`,
    dataByteSize: Buffer.byteLength(canonical, 'utf8'),
    canonical,
  };
}

function validateIsoTimestamp(value, label) {
  if (typeof value !== 'string' || value.trim() === '') {
    fail(`${label} must be an ISO-8601 timestamp string`);
  }
  if (!Number.isFinite(Date.parse(value))) {
    fail(`${label} is not a valid timestamp: ${value}`);
  }
  return value;
}

function validateStatisticsShape(statistics, label) {
  requireObject(statistics, label);
  requireObject(statistics.repositories, `${label}.repositories`);
  requireNonNegativeInteger(statistics.repositories.public, `${label}.repositories.public`);
  // aggregateStatistics() always emits these keys (value may be null).
  for (const key of ['contributions', 'languages', 'activity']) {
    if (!(key in statistics)) {
      fail(`${label}.${key} is required (use null when absent)`);
    }
    if (statistics[key] !== null) {
      requireObject(statistics[key], `${label}.${key}`);
    }
  }
  if (statistics.languages !== null) {
    requireNonNegativeInteger(statistics.languages.totalBytes, `${label}.languages.totalBytes`);
    requireNonNegativeInteger(
      statistics.languages.languageCount,
      `${label}.languages.languageCount`,
    );
  }
  if (statistics.activity !== null && !Array.isArray(statistics.activity.items)) {
    fail(`${label}.activity.items must be an array`);
  }
  return statistics;
}

function validateLanguageSummaryShape(summary, label) {
  requireObject(summary, label);
  requireNonNegativeInteger(summary.totalBytes, `${label}.totalBytes`);
  if (!Array.isArray(summary.languages)) {
    fail(`${label}.languages must be an array`);
  }
  for (const [index, language] of summary.languages.entries()) {
    const entryLabel = `${label}.languages[${index}]`;
    requireObject(language, entryLabel);
    if (typeof language.name !== 'string' || language.name === '') {
      fail(`${entryLabel}.name must be a non-empty string`);
    }
    for (const field of ['bytes', 'percentage', 'displayPercentage']) {
      if (typeof language[field] !== 'number' || !Number.isFinite(language[field])) {
        fail(`${entryLabel}.${field} must be a finite number`);
      }
    }
    requireNonNegativeInteger(language.rank, `${entryLabel}.rank`);
  }
  return summary;
}

function validateIdentityShape(identity, label) {
  requireObject(identity, label);
  // Only the display name is retained; config profile name is preferred.
  if ('name' in identity && identity.name !== null && typeof identity.name !== 'string') {
    fail(`${label}.name must be a string or null`);
  }
  // login, id, type, tokenKind, scopes, and counts are no longer retained.
  return identity;
}

function assertCanonicallyEqual(left, right, label) {
  if (canonicalStringify(left) !== canonicalStringify(right)) {
    fail(`${label} must be identical to its publicPayload counterpart`);
  }
}

/**
 * Validate the payload (`data`) against the v1.0.0 consumer contract.
 * The contract is the union of what the HEAD generation path consumed
 * (`publicPayload`, `identity`, `now`, `inventory.allRepositories`) and
 * what the current `scripts/publish.js` consumes (`statistics`,
 * `languageSummary`, `featured`, `inventory.allRepositories`, `identity`,
 * `now`). Duplicated fields must be canonically identical to their
 * `publicPayload` counterparts.
 */
export function validateCollectionData(data) {
  requireObject(data, 'data');
  for (const field of Object.keys(data)) {
    if (!DATA_FIELDS.includes(field)) {
      fail(`data contains unsupported field: ${field}`);
    }
  }
  for (const field of DATA_FIELDS) {
    if (!(field in data)) {
      fail(`data is missing required field: ${field}`);
    }
    if (data[field] === undefined) {
      fail(`data.${field} must not be undefined`);
    }
  }

  validateIsoTimestamp(data.now, 'data.now');
  validateIdentityShape(data.identity, 'data.identity');

  const payload = requireObject(data.publicPayload, 'data.publicPayload');
  for (const field of ['statistics', 'languages', 'featured']) {
    if (!(field in payload)) {
      fail(`data.publicPayload is missing required field: ${field}`);
    }
  }
  validateStatisticsShape(payload.statistics, 'data.publicPayload.statistics');
  validateLanguageSummaryShape(payload.languages, 'data.publicPayload.languages');
  if (!Array.isArray(payload.featured)) {
    fail('data.publicPayload.featured must be an array');
  }

  validateStatisticsShape(data.statistics, 'data.statistics');
  validateLanguageSummaryShape(data.languageSummary, 'data.languageSummary');
  if (!Array.isArray(data.featured)) {
    fail('data.featured must be an array');
  }
  assertCanonicallyEqual(data.statistics, payload.statistics, 'data.statistics');
  assertCanonicallyEqual(data.languageSummary, payload.languages, 'data.languageSummary');
  assertCanonicallyEqual(data.featured, payload.featured, 'data.featured');

  requireObject(data.inventory, 'data.inventory');
  if (!Array.isArray(data.inventory.allRepositories)) {
    fail('data.inventory.allRepositories must be an array');
  }
  for (const [index, repository] of data.inventory.allRepositories.entries()) {
    requireObject(repository, `data.inventory.allRepositories[${index}]`);
  }

  return data;
}

/**
 * Build the artifact `data` payload from a `runProfilePipeline()` result.
 * Only fields with a proven consumer are serialized. Identity is narrowed to
 * the display name only; repository inventory is projected to public-only
 * allowlisted fields, excluding private records entirely.
 *
 * Fields intentionally omitted (no proven consumer):
 * - aggregation, contributions, activity, statisticsSummary
 * - inventory beyond allRepositories
 * - Private repository records are excluded at collection time.
 */
export function buildCollectionData(result) {
  requireObject(result, 'pipeline result');
  const payload = result.publicPayload ?? {};
  const now = result.now instanceof Date ? result.now.toISOString() : result.now;

  // Narrow identity to display name only; config profile name is preferred.
  const identity = result.identity ? { name: result.identity.name } : { name: null };

  // Project allRepositories to public-only allowlisted fields, excluding
  // private repositories entirely. Private records must not be serialized.
  // The allowlist uses the property names actually present in GitHub API
  // repository objects (compatible with both snake_case and camelCase).
  let allRepos = [];
  if (result.inventory?.allRepositories) {
    const allowedRepoFields = new Set([
      'full_name',
      'fullName',
      'name',
      'html_url',
      'description',
      'language',
      'stargazers_count',
      'forks_count',
      'size',
      'created_at',
      'updated_at',
      'pushed_at',
    ]);
    allRepos = result.inventory.allRepositories
      .filter((repo) => repo.private !== true) // exclude private
      .map((repo) => {
        const projected = {};
        for (const field of allowedRepoFields) {
          if (field in repo) {
            projected[field] = repo[field];
          }
        }
        // Preserve public flag for leak-gate consistency
        projected.private = false;
        return projected;
      });
  }

  return {
    now,
    identity,
    publicPayload: result.publicPayload,
    statistics: payload.statistics,
    languageSummary: payload.languages,
    featured: payload.featured,
    inventory: { allRepositories: allRepos },
  };
}

function validateIdentityFields(identity, label) {
  requireObject(identity, label);
  if (typeof identity.runId !== 'string' || !RUN_ID_PATTERN.test(identity.runId)) {
    fail(`${label}.runId must be a non-empty numeric string`);
  }
  if (typeof identity.runAttempt !== 'string' || !RUN_ATTEMPT_PATTERN.test(identity.runAttempt)) {
    fail(`${label}.runAttempt must be a positive-integer string`);
  }
  if (typeof identity.repository !== 'string' || !REPOSITORY_PATTERN.test(identity.repository)) {
    fail(`${label}.repository must be in owner/repo form`);
  }
  if (
    typeof identity.sourceCommit !== 'string' ||
    !SOURCE_COMMIT_PATTERN.test(identity.sourceCommit)
  ) {
    fail(`${label}.sourceCommit must be a 40-character lowercase hex SHA`);
  }
  if (typeof identity.ref !== 'string' || !identity.ref.startsWith('refs/')) {
    fail(`${label}.ref must be a fully-qualified ref (refs/…)`);
  }
  return identity;
}

/**
 * Read the expected workflow identity from the environment. Every value
 * GitHub Actions provides must be present and well-formed; nothing is
 * reconstructed or defaulted.
 */
export function identityFromEnv(env = process.env) {
  const identity = {
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    repository: env.GITHUB_REPOSITORY,
    sourceCommit: env.GITHUB_SHA,
    ref: env.GITHUB_REF,
  };
  for (const [field, value] of Object.entries(identity)) {
    if (value === undefined || value === '') {
      fail(`missing required environment variable for identity field: ${field}`);
    }
  }
  return validateIdentityFields(identity, 'environment identity');
}

/**
 * Serialize a validated payload into a complete signed envelope.
 * Throws on any schema or identity defect; never fabricates defaults.
 */
export function serializeCollectionArtifact({ data, identity, collectedAt = new Date() } = {}) {
  validateCollectionData(data);
  validateIdentityFields(identity, 'identity');
  const collectedAtIso = validateIsoTimestamp(
    collectedAt instanceof Date ? collectedAt.toISOString() : collectedAt,
    'collectedAt',
  );
  const { integrity, dataByteSize } = computeIntegrity(data);
  return {
    schemaVersion: SCHEMA_VERSION,
    artifactType: ARTIFACT_TYPE,
    runId: identity.runId,
    runAttempt: identity.runAttempt,
    repository: identity.repository,
    sourceCommit: identity.sourceCommit,
    ref: identity.ref,
    collectedAt: collectedAtIso,
    collectionStatus: COLLECTION_STATUS_COMPLETE,
    integrity,
    dataByteSize,
    data,
  };
}

function validateEnvelope(artifact) {
  requireObject(artifact, 'artifact');
  const required = [
    'schemaVersion',
    'artifactType',
    'runId',
    'runAttempt',
    'repository',
    'sourceCommit',
    'ref',
    'collectedAt',
    'collectionStatus',
    'integrity',
    'dataByteSize',
    'data',
  ];
  for (const field of required) {
    if (!(field in artifact)) {
      fail(`artifact is missing required envelope field: ${field}`);
    }
  }
  if (artifact.schemaVersion !== SCHEMA_VERSION) {
    fail(`unsupported schema version: ${artifact.schemaVersion} (expected ${SCHEMA_VERSION})`);
  }
  if (artifact.artifactType !== ARTIFACT_TYPE) {
    fail(`invalid artifact type: ${artifact.artifactType} (expected ${ARTIFACT_TYPE})`);
  }
  if (artifact.collectionStatus !== COLLECTION_STATUS_COMPLETE) {
    fail(`collection status is not complete: ${artifact.collectionStatus}`);
  }
  validateIsoTimestamp(artifact.collectedAt, 'collectedAt');
  validateIdentityFields(artifact, 'artifact');
  if (typeof artifact.integrity !== 'string' || !INTEGRITY_PATTERN.test(artifact.integrity)) {
    fail('artifact.integrity is missing or malformed (expected sha256:<64 hex chars>)');
  }
  requireNonNegativeInteger(artifact.dataByteSize, 'artifact.dataByteSize');
  return artifact;
}

function verifyIntegrity(artifact) {
  const { integrity, dataByteSize } = computeIntegrity(artifact.data);
  if (dataByteSize !== artifact.dataByteSize) {
    fail('artifact integrity check failed: dataByteSize mismatch');
  }
  const expected = Buffer.from(integrity, 'utf8');
  const actual = Buffer.from(artifact.integrity, 'utf8');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    fail('artifact integrity check failed: digest mismatch');
  }
}

function verifyIdentity(artifact, expectedIdentity) {
  if (!expectedIdentity) {
    fail('expected workflow identity is required for verification');
  }
  validateIdentityFields(expectedIdentity, 'expected identity');
  for (const field of ['runId', 'runAttempt', 'repository', 'sourceCommit', 'ref']) {
    if (artifact[field] !== expectedIdentity[field]) {
      fail(
        `artifact ${field} mismatch — expected ${expectedIdentity[field]}, got ${artifact[field]} ` +
          '(artifact belongs to a different run/attempt/repository/commit/ref)',
      );
    }
  }
}

/**
 * Parse and fully verify an artifact from the exact bytes supplied.
 * Order: parse -> envelope -> payload schema -> identity -> integrity.
 * Any failure throws CollectionArtifactError; nothing is consumed.
 */
export function parseAndVerifyCollectionArtifact(raw, { expectedIdentity } = {}) {
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (text.trim() === '') {
    fail('artifact is empty or malformed');
  }
  let artifact;
  try {
    artifact = JSON.parse(text);
  } catch {
    fail('artifact is not valid JSON (malformed or truncated)');
  }
  validateEnvelope(artifact);
  validateCollectionData(artifact.data);
  verifyIdentity(artifact, expectedIdentity);
  verifyIntegrity(artifact);
  return artifact;
}
