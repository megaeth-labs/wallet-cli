import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { join } from "node:path";

import { CliError } from "./errors.js";
import { cliReleaseVersion } from "./version.js";

const defaultRepo = "megaeth-labs/wallet-cli";
const defaultAssetPrefix = "mega-wallet-cli";
const currentWrapperGeneration = "2";

export type UpdateCheck = {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
};

export type UpdateResult = UpdateCheck & {
  checkedOnly: boolean;
  updated: boolean;
};

export type UpdateRunner = (options: {
  assetPrefix: string;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  repo: string;
  stderr?: (chunk: string) => void;
  version: string;
}) => Promise<void>;

export type UpdateDependencies = {
  fetch?: typeof fetch;
  runInstaller?: UpdateRunner;
  repairWrapper?: WrapperRepairRunner;
};

export type WrapperRepairResult = {
  checked: boolean;
  repaired: boolean;
};

export type WrapperRepairRunner = (options: {
  binDir: string;
  env: NodeJS.ProcessEnv;
  installRoot: string;
  installerPath: string;
  stderr?: (chunk: string) => void;
}) => Promise<void>;

export async function checkForUpdate(
  env: NodeJS.ProcessEnv = process.env,
  dependencies: UpdateDependencies = {},
): Promise<UpdateCheck> {
  const currentVersion = resolveCurrentVersion(env);
  const latestVersion = await fetchLatestVersion(env, dependencies.fetch);

  return {
    currentVersion,
    latestVersion,
    updateAvailable: compareReleaseVersions(latestVersion, currentVersion) > 0,
  };
}

export async function updateCli(
  options: {
    checkOnly?: boolean;
    env?: NodeJS.ProcessEnv;
    stderr?: (chunk: string) => void;
    version?: string;
  } = {},
  dependencies: UpdateDependencies = {},
): Promise<UpdateResult> {
  const env = options.env ?? process.env;
  const currentVersion = resolveCurrentVersion(env);
  const repo = resolveRepo(env);
  const assetPrefix = resolveAssetPrefix(env);
  const latestVersion =
    options.version === undefined
      ? await fetchLatestVersion(env, dependencies.fetch)
      : normalizeReleaseVersion(options.version);
  const updateAvailable =
    options.version === undefined
      ? compareReleaseVersions(latestVersion, currentVersion) > 0
      : latestVersion !== currentVersion;
  const checkedOnly = options.checkOnly === true;

  if (checkedOnly || !updateAvailable) {
    return {
      checkedOnly,
      currentVersion,
      latestVersion,
      updateAvailable,
      updated: false,
    };
  }

  const runner = dependencies.runInstaller ?? runReleaseInstaller;
  await runner({
    assetPrefix,
    env,
    fetch: dependencies.fetch,
    repo,
    stderr: options.stderr,
    version: latestVersion,
  });

  return {
    checkedOnly,
    currentVersion,
    latestVersion,
    updateAvailable,
    updated: true,
  };
}

export async function repairInstalledWrapperIfNeeded(
  options: {
    env?: NodeJS.ProcessEnv;
    stderr?: (chunk: string) => void;
  } = {},
  dependencies: UpdateDependencies = {},
): Promise<WrapperRepairResult> {
  const env = options.env ?? process.env;
  if (env.MEGA_WALLET_CLI_WRAPPER_GENERATION === currentWrapperGeneration) {
    return { checked: true, repaired: false };
  }
  if (env.MEGA_WALLET_CLI_DISABLE_WRAPPER_REPAIR !== undefined) {
    return { checked: true, repaired: false };
  }

  const installRoot = env.MEGA_WALLET_CLI_HOME?.trim();
  const binDir = env.MEGA_WALLET_CLI_BIN_DIR?.trim();
  if (!installRoot || !binDir) {
    return { checked: false, repaired: false };
  }

  const installerPath = join(
    installRoot,
    "current",
    "scripts",
    "install-release.sh",
  );
  try {
    await access(installerPath);
  } catch {
    return { checked: true, repaired: false };
  }

  const runner = dependencies.repairWrapper ?? runWrapperRepair;
  await runner({
    binDir,
    env,
    installerPath,
    installRoot,
    stderr: options.stderr,
  });

  env.MEGA_WALLET_CLI_WRAPPER_GENERATION = currentWrapperGeneration;
  return { checked: true, repaired: true };
}

function resolveCurrentVersion(env: NodeJS.ProcessEnv): string {
  const installedVersion = env.MEGA_WALLET_CLI_INSTALLED_VERSION?.trim();
  if (installedVersion !== undefined && installedVersion.length > 0) {
    return normalizeReleaseVersion(installedVersion);
  }

  return cliReleaseVersion;
}

async function fetchLatestVersion(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const repo = resolveRepo(env);

  const response = await fetchImpl(
    `https://api.github.com/repos/${repo}/releases/latest`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "mega-moss-cli",
      },
    },
  );
  if (!response.ok) {
    throw new CliError(
      `failed to check latest release: HTTP ${response.status}`,
    );
  }

  const body = (await response.json()) as { tag_name?: unknown };
  if (typeof body.tag_name !== "string") {
    throw new CliError("latest release response did not include tag_name");
  }

  return normalizeReleaseVersion(body.tag_name);
}

async function runReleaseInstaller(options: {
  assetPrefix: string;
  env: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  repo: string;
  stderr?: (chunk: string) => void;
  version: string;
}): Promise<void> {
  const fetchImpl = options.fetch ?? fetch;
  const baseUrl = `https://github.com/${options.repo}/releases/download/${options.version}`;
  const installerName = `${options.assetPrefix}-${options.version}-install.sh`;
  const installerUrl = `${baseUrl}/${installerName}`;
  const checksumUrl = `${installerUrl}.sha256`;
  const [scriptBytes, checksumText] = await Promise.all([
    fetchReleaseBytes(fetchImpl, installerUrl, "release installer"),
    fetchReleaseText(fetchImpl, checksumUrl, "release installer checksum"),
  ]);
  const expectedChecksum = parseChecksum(checksumText, checksumUrl);
  const actualChecksum = createHash("sha256").update(scriptBytes).digest("hex");
  if (actualChecksum !== expectedChecksum) {
    throw new CliError(
      `checksum mismatch for release installer ${installerName}`,
    );
  }

  const script = Buffer.from(scriptBytes).toString("utf8");
  await execInstallerScript(script, options);
}

async function fetchReleaseBytes(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
): Promise<Uint8Array> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new CliError(`failed to download ${label}: HTTP ${response.status}`);
  }

  return new Uint8Array(await response.arrayBuffer());
}

async function fetchReleaseText(
  fetchImpl: typeof fetch,
  url: string,
  label: string,
): Promise<string> {
  const response = await fetchImpl(url);
  if (!response.ok) {
    throw new CliError(`failed to download ${label}: HTTP ${response.status}`);
  }

  return response.text();
}

function parseChecksum(text: string, source: string): string {
  const checksum = text.trim().split(/\s+/)[0];
  if (checksum === undefined || !/^[0-9a-fA-F]{64}$/.test(checksum)) {
    throw new CliError(`invalid sha256 checksum from ${source}`);
  }

  return checksum.toLowerCase();
}

async function execInstallerScript(
  script: string,
  options: {
    env: NodeJS.ProcessEnv;
    stderr?: (chunk: string) => void;
    version: string;
  },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = execFile(
      "sh",
      ["-s", "--", "--version", options.version],
      {
        env: options.env,
        maxBuffer: 1024 * 1024 * 16,
      },
      (error, stdout, stderr) => {
        if (stdout.length > 0) {
          options.stderr?.(stdout);
        }
        if (stderr.length > 0) {
          options.stderr?.(stderr);
        }
        if (error) {
          reject(new CliError(`update failed: ${error.message}`));
          return;
        }
        resolve();
      },
    );

    child.stdin?.end(script);
  });
}

async function runWrapperRepair(options: {
  binDir: string;
  env: NodeJS.ProcessEnv;
  installerPath: string;
  installRoot: string;
  stderr?: (chunk: string) => void;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    execFile(
      "sh",
      [
        options.installerPath,
        "--repair-wrapper-only",
        "--install-root",
        options.installRoot,
        "--bin-dir",
        options.binDir,
      ],
      {
        env: {
          ...options.env,
          MEGA_WALLET_CLI_AUTO_UPDATE: "0",
        },
        maxBuffer: 1024 * 1024 * 16,
      },
      (error, stdout, stderr) => {
        if (stdout.length > 0) {
          options.stderr?.(stdout);
        }
        if (stderr.length > 0) {
          options.stderr?.(stderr);
        }
        if (error) {
          reject(new CliError(`wrapper repair failed: ${error.message}`));
          return;
        }
        resolve();
      },
    );
  });
}

function normalizeReleaseVersion(value: string): string {
  const version = value.trim();
  const normalized = version.startsWith("v") ? version : `v${version}`;
  if (!/^v\d+\.\d+\.\d+$/.test(normalized)) {
    throw new CliError(`invalid release version: ${value}`);
  }

  return normalized;
}

function compareReleaseVersions(left: string, right: string): number {
  const leftParts = parseReleaseVersion(left);
  const rightParts = parseReleaseVersion(right);

  for (let index = 0; index < leftParts.length; index += 1) {
    const leftPart = leftParts[index]!;
    const rightPart = rightParts[index]!;
    if (leftPart !== rightPart) {
      return leftPart > rightPart ? 1 : -1;
    }
  }

  return 0;
}

function parseReleaseVersion(value: string): [number, number, number] {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(normalizeReleaseVersion(value));
  if (match === null) {
    throw new CliError(`invalid release version: ${value}`);
  }

  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function resolveRepo(env: NodeJS.ProcessEnv): string {
  const repo = (env.MEGA_WALLET_CLI_REPO ?? defaultRepo).trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw new CliError("MEGA_WALLET_CLI_REPO must be OWNER/REPO");
  }

  return repo;
}

function resolveAssetPrefix(env: NodeJS.ProcessEnv): string {
  const assetPrefix = (
    env.MEGA_WALLET_CLI_ASSET_PREFIX ?? defaultAssetPrefix
  ).trim();
  if (!/^[A-Za-z0-9_.-]+$/.test(assetPrefix)) {
    throw new CliError(
      "MEGA_WALLET_CLI_ASSET_PREFIX must be a release asset name prefix",
    );
  }

  return assetPrefix;
}
