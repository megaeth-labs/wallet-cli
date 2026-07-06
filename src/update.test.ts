import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  checkForUpdate,
  repairInstalledWrapperIfNeeded,
  updateCli,
} from "./update.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("CLI update helpers", () => {
  it("does not treat an older latest release as an available update", async () => {
    const result = await checkForUpdate(
      {
        MEGA_WALLET_CLI_INSTALLED_VERSION: "v0.1.5",
      },
      {
        fetch: async () =>
          new Response(JSON.stringify({ tag_name: "v0.1.4" }), {
            status: 200,
          }),
      },
    );

    expect(result).toEqual({
      currentVersion: "v0.1.5",
      latestVersion: "v0.1.4",
      updateAvailable: false,
    });
  });

  it("allows an explicit version install even when it is older", async () => {
    const installed: string[] = [];

    const result = await updateCli(
      {
        env: {
          MEGA_WALLET_CLI_INSTALLED_VERSION: "v0.1.5",
        },
        version: "v0.1.4",
      },
      {
        runInstaller: async ({ version }) => {
          installed.push(version);
        },
      },
    );

    expect(installed).toEqual(["v0.1.4"]);
    expect(result).toMatchObject({
      currentVersion: "v0.1.5",
      latestVersion: "v0.1.4",
      updateAvailable: true,
      updated: true,
    });
  });

  it("downloads and verifies the release-owned installer asset", async () => {
    const script = "#!/usr/bin/env sh\nprintf 'installer ok\\n'\n";
    const checksum = createHash("sha256").update(script).digest("hex");
    const stderr: string[] = [];
    const fetchedUrls: string[] = [];

    const result = await updateCli(
      {
        env: {
          MEGA_WALLET_CLI_INSTALLED_VERSION: "v0.1.5",
        },
        stderr: (chunk) => {
          stderr.push(chunk);
        },
      },
      {
        fetch: async (input) => {
          const url = input.toString();
          fetchedUrls.push(url);
          if (url.endsWith("/releases/latest")) {
            return new Response(JSON.stringify({ tag_name: "v0.1.6" }), {
              status: 200,
            });
          }
          if (url.endsWith("/mega-wallet-cli-v0.1.6-install.sh")) {
            return new Response(script, { status: 200 });
          }
          if (url.endsWith("/mega-wallet-cli-v0.1.6-install.sh.sha256")) {
            return new Response(
              `${checksum}  mega-wallet-cli-v0.1.6-install.sh\n`,
              {
                status: 200,
              },
            );
          }

          return new Response("not found", { status: 404 });
        },
      },
    );

    expect(result).toMatchObject({
      latestVersion: "v0.1.6",
      updated: true,
    });
    expect(stderr.join("")).toContain("installer ok");
    expect(fetchedUrls).toEqual([
      "https://api.github.com/repos/megaeth-labs/wallet-cli/releases/latest",
      "https://github.com/megaeth-labs/wallet-cli/releases/download/v0.1.6/mega-wallet-cli-v0.1.6-install.sh",
      "https://github.com/megaeth-labs/wallet-cli/releases/download/v0.1.6/mega-wallet-cli-v0.1.6-install.sh.sha256",
    ]);
  });

  it("skips wrapper repair when the wrapper generation is current", async () => {
    const repaired: string[] = [];

    const result = await repairInstalledWrapperIfNeeded(
      {
        env: {
          MEGA_WALLET_CLI_BIN_DIR: "/tmp/bin",
          MEGA_WALLET_CLI_HOME: "/tmp/moss",
          MEGA_WALLET_CLI_WRAPPER_GENERATION: "2",
        },
      },
      {
        repairWrapper: async () => {
          repaired.push("unexpected");
        },
      },
    );

    expect(result).toEqual({ checked: true, repaired: false });
    expect(repaired).toEqual([]);
  });

  it("repairs stale installed wrappers using the release installer", async () => {
    const dir = await tempDir();
    const installRoot = join(dir, "wallet-cli");
    const binDir = join(dir, "bin");
    const installerPath = join(
      installRoot,
      "current",
      "scripts",
      "install-release.sh",
    );
    await mkdir(join(installRoot, "current", "scripts"), { recursive: true });
    await writeFile(installerPath, "#!/usr/bin/env sh\n");

    const repaired: unknown[] = [];
    const env: NodeJS.ProcessEnv = {
      MEGA_WALLET_CLI_BIN_DIR: binDir,
      MEGA_WALLET_CLI_HOME: installRoot,
    };

    const result = await repairInstalledWrapperIfNeeded(
      { env },
      {
        repairWrapper: async (options) => {
          repaired.push(options);
        },
      },
    );

    expect(result).toEqual({ checked: true, repaired: true });
    expect(repaired).toHaveLength(1);
    expect(repaired[0]).toMatchObject({
      binDir,
      installRoot,
      installerPath,
    });
    expect(env.MEGA_WALLET_CLI_WRAPPER_GENERATION).toBe("2");
  });

  it("skips wrapper repair outside release installs", async () => {
    const repaired: string[] = [];

    const result = await repairInstalledWrapperIfNeeded(
      { env: {} },
      {
        repairWrapper: async () => {
          repaired.push("unexpected");
        },
      },
    );

    expect(result).toEqual({ checked: false, repaired: false });
    expect(repaired).toEqual([]);
  });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "moss-update-test-"));
  tempDirs.push(dir);
  return dir;
}
