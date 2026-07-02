import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { repairInstalledWrapperIfNeeded } from "./update.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("CLI update helpers", () => {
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
