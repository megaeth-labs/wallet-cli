#!/usr/bin/env node

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const releaseTagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const cliVersionPattern =
  /\bexport\s+const\s+cliVersion\s*=\s*["']([^"']+)["']\s*;/g;

export function verifyReleaseTag(tag) {
  if (!releaseTagPattern.test(tag)) {
    throw new Error(
      `invalid release tag "${tag}": expected strict vX.Y.Z format without leading zeroes`,
    );
  }

  return tag.slice(1);
}

export function verifyReleaseVersion({ tag, packageVersion, versionSource }) {
  const version = verifyReleaseTag(tag);
  const sourceMatches = [...versionSource.matchAll(cliVersionPattern)];
  if (sourceMatches.length !== 1 || !sourceMatches[0]?.[1]) {
    throw new Error(
      "could not read exactly one string-valued cliVersion from src/version.ts",
    );
  }

  const cliVersion = sourceMatches[0][1];
  const mismatches = [];
  if (packageVersion !== version) {
    mismatches.push(`package.json is ${JSON.stringify(packageVersion)}`);
  }
  if (cliVersion !== version) {
    mismatches.push(
      `src/version.ts cliVersion is ${JSON.stringify(cliVersion)}`,
    );
  }

  if (mismatches.length > 0) {
    throw new Error(
      `release tag ${tag} requires embedded version ${version}, but ${mismatches.join(" and ")}`,
    );
  }

  return version;
}

export async function verifyReleaseVersionFiles(tag, repoRoot) {
  const [packageSource, versionSource] = await Promise.all([
    readFile(resolve(repoRoot, "package.json"), "utf8"),
    readFile(resolve(repoRoot, "src/version.ts"), "utf8"),
  ]);

  let packageJson;
  try {
    packageJson = JSON.parse(packageSource);
  } catch (error) {
    throw new Error(`could not parse package.json: ${error.message}`, {
      cause: error,
    });
  }

  return verifyReleaseVersion({
    tag,
    packageVersion: packageJson.version,
    versionSource,
  });
}

async function main() {
  const args = process.argv.slice(2);
  const tagOnly = args[0] === "--tag-only";
  const tag = args[tagOnly ? 1 : 0];
  if (!tag || args.length !== (tagOnly ? 2 : 1)) {
    console.error(
      "Usage: node scripts/verify-release-version.mjs [--tag-only] vX.Y.Z",
    );
    process.exitCode = 2;
    return;
  }

  try {
    if (tagOnly) {
      const version = verifyReleaseTag(tag);
      console.log(`verified release tag: ${tag} (${version})`);
      return;
    }

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const version = await verifyReleaseVersionFiles(tag, repoRoot);
    console.log(`verified release version: ${tag} (${version})`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  await main();
}
