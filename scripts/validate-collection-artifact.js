#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import {
  identityFromEnv,
  parseAndVerifyCollectionArtifact,
} from '../src/artifact/collection-artifact.js';

// Usage: node scripts/validate-collection-artifact.js [artifactPath]
// Reads the artifact exactly once from the explicit path, verifies schema,
// SHA-256 integrity and workflow identity against the environment, and
// exits nonzero on any failure. Never mutates the artifact; no network use.
const artifactPath = process.argv[2] ?? 'collection-result.json';

try {
  const expectedIdentity = identityFromEnv();
  let raw;
  try {
    raw = readFileSync(artifactPath);
  } catch {
    throw new Error(`Collection artifact not found or unreadable at ${artifactPath}`);
  }
  parseAndVerifyCollectionArtifact(raw, { expectedIdentity });
  console.log(`Collection artifact validation passed: ${artifactPath}`);
} catch (error) {
  console.error(`${error.name}: ${error.message}`);
  process.exitCode = 1;
}
