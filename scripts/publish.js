#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, PROJECT_ROOT } from '../src/config/index.js';
import { loadEnv } from '../src/config/env.js';
import { createLogger } from '../src/utils/logger.js';
import {
  stageOutputs,
  publishStaged,
  PublishError,
  resolvePublishTargets,
} from '../src/publisher/index.js';
import { buildTemplateContext } from '../src/templates/index.js';
import {
  generateBannerSvg,
  generateLanguageChartSvg,
  renderReadme,
  validateMarkdown,
  validateSvg,
} from '../src/generators/index.js';
import {
  CollectionArtifactError,
  identityFromEnv,
  parseAndVerifyCollectionArtifact,
  validateCollectionData,
} from '../src/artifact/collection-artifact.js';

/**
 * Consumer-side trust boundary for the collection artifact.
 *
 * Reads the artifact file exactly once, then delegates envelope, schema,
 * SHA-256 integrity and workflow-identity verification to the shared
 * artifact module (`src/artifact/collection-artifact.js`) — the same code
 * the producer used. The returned object is the exact parsed snapshot
 * that generation must consume; the file is never re-read afterwards.
 * Any failure throws and no generation occurs. There is no fallback to
 * independent collection.
 */
export function loadVerifiedCollectionData({ artifactPath, expectedIdentity } = {}) {
  if (typeof artifactPath !== 'string' || artifactPath === '') {
    throw new CollectionArtifactError('a collection artifact path is required');
  }
  let raw;
  try {
    raw = readFileSync(artifactPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      throw new CollectionArtifactError(`Collection artifact not found at ${artifactPath}`);
    }
    throw new CollectionArtifactError(
      `Collection artifact unreadable at ${artifactPath}: ${error?.code ?? error?.name ?? 'read error'}`,
    );
  }
  const identity = expectedIdentity ?? identityFromEnv();
  return parseAndVerifyCollectionArtifact(raw, { expectedIdentity: identity });
}

/**
 * Generate and publish profile assets from validated collection data only.
 * This is the production generation path: it never calls
 * `runProfilePipeline()`, never constructs GitHub API clients, and never
 * recollects profile data. `collectionData` must be the verified envelope
 * returned by `loadVerifiedCollectionData()`; its payload is re-validated
 * against the shared schema before any output is generated.
 */
export async function publishProfile({ collectionData, config, logger } = {}) {
  if (!collectionData || typeof collectionData !== 'object') {
    throw new CollectionArtifactError(
      'collectionData is required and must come from loadVerifiedCollectionData()',
    );
  }
  const data = collectionData.data;
  validateCollectionData(data);

  const context = buildTemplateContext({
    config,
    publicPayload: data.publicPayload,
    identity: data.identity,
    now: new Date(data.now),
  });

  const source = await readFile(join(PROJECT_ROOT, 'main.mustache'), 'utf8');
  const { markdown } = renderReadme({ context, source });
  const markdownValidation = validateMarkdown({
    markdown,
    repositories: data.inventory.allRepositories,
  });
  if (!markdownValidation.valid) {
    throw new PublishError(
      `Rendered README failed validation: ${markdownValidation.errors.join('; ')}`,
    );
  }

  const bannerSvg = generateBannerSvg({
    width: config.rendering.layout.maxWidth,
    height: 220,
    colors: config.rendering.theme.colors,
    title: config.profile.identity.name,
    subtitle: config.profile.identity.headline,
  });
  const bannerValidation = validateSvg({
    svg: bannerSvg,
    background: config.rendering.theme.colors.background,
    width: config.rendering.layout.maxWidth,
    height: 220,
  });
  if (!bannerValidation.valid) {
    throw new PublishError(
      `Generated banner failed validation: ${bannerValidation.errors.join('; ')}`,
    );
  }

  const languageChartSvg = generateLanguageChartSvg({
    width: config.rendering.layout.languageChart.width,
    maxLanguages: config.rendering.layout.languageChart.maxLanguages,
    showLegend: config.rendering.layout.languageChart.showLegend,
    languages: data.publicPayload.languages.languages,
    colors: config.rendering.theme.colors,
  });
  const languageChartValidation = validateSvg({
    svg: languageChartSvg,
    background: config.rendering.theme.colors.background,
    width: config.rendering.layout.languageChart.width,
  });
  if (!languageChartValidation.valid) {
    throw new PublishError(
      `Generated language chart failed validation: ${languageChartValidation.errors.join('; ')}`,
    );
  }

  const targets = resolvePublishTargets(config);

  const outputs = [
    { target: targets.readme, content: markdown },
    { target: targets.banner, content: bannerSvg },
    { target: targets.languageChart, content: languageChartSvg },
  ];

  const staged = await stageOutputs({
    outputs,
    stagingDirectory: targets.stagingDirectory,
    rootDir: PROJECT_ROOT,
  });
  const published = await publishStaged({ staged, rootDir: PROJECT_ROOT });

  logger.info('Profile publish complete.');
  for (const file of published.published) {
    logger.info(`  Published: ${file.target}`);
  }
  return published;
}

function parseArtifactPathArg(argv) {
  // `--artifact-based` is the historical npm-script flag and is ignored;
  // the artifact path may be given as `--artifact=<path>` or
  // `--artifact <path>`. Default: collection-result.json at the project root.
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--artifact=')) {
      return arg.slice('--artifact='.length);
    }
    if (arg === '--artifact' && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return join(PROJECT_ROOT, 'collection-result.json');
}

const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isMainModule) {
  (async () => {
    try {
      const config = loadConfig();
      const env = loadEnv();
      const logger = createLogger({ level: env.LOG_LEVEL });
      const collectionData = loadVerifiedCollectionData({
        artifactPath: parseArtifactPathArg(process.argv.slice(2)),
      });
      await publishProfile({ collectionData, config, logger });
    } catch (error) {
      console.error(`${error.name}: ${error.message}`);
      process.exitCode = 1;
    }
  })();
}
