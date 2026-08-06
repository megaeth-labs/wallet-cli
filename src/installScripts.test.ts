import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("installer scripts", () => {
  it("keeps shell installers syntactically valid", async () => {
    await execFileAsync("bash", ["-n", "scripts/install.sh"]);
    await execFileAsync("sh", ["-n", "scripts/install-release.sh"]);
    await execFileAsync("bash", ["-n", "scripts/install-skill.sh"]);
    await execFileAsync("bash", ["-n", "scripts/package-release.sh"]);
    await execFileAsync("bash", ["-n", "scripts/uninstall.sh"]);
  });

  it("supports a dry-run binary install plan", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("bash", [
      "scripts/install.sh",
      "--",
      "--dry-run",
      "--skip-build",
      "--install-root",
      join(dir, "mega-wallet-cli"),
      "--bin-dir",
      join(dir, "bin"),
    ]);

    expect(stdout).toContain("would install release:");
    expect(stdout).toContain(
      `would install uninstall script: ${join(
        dir,
        "mega-wallet-cli",
        "releases",
      )}`,
    );
    expect(stdout).toContain(
      `would write wrapper: ${join(dir, "bin", "mega")} ->`,
    );
    expect(stdout).not.toContain(`${join(dir, "bin", "wallet")} ->`);
    expect(stdout).toContain(
      `would remove legacy wallet wrapper if repo-owned: ${join(dir, "bin", "wallet")}`,
    );
    expect(stdout).toContain("would install codex skill:");
    expect(stdout).toContain("would install claude skill:");
    expect(stdout).toContain("would install hermes skill:");
    expect(stdout).toContain("would install openclaw skill:");
  }, 15_000);

  it("can skip the default skill install", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("bash", [
      "scripts/install.sh",
      "--dry-run",
      "--skip-build",
      "--install-root",
      join(dir, "mega-wallet-cli"),
      "--bin-dir",
      join(dir, "bin"),
      "--no-skill",
    ]);

    expect(stdout).toContain("would install release:");
    expect(stdout).not.toContain("would install codex skill:");
  });

  it("supports a dry-run release install plan", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("sh", [
      "scripts/install-release.sh",
      "--dry-run",
      "--version",
      "v0.1.0",
      "--install-root",
      join(dir, "mega-wallet-cli"),
      "--bin-dir",
      join(dir, "bin"),
      "--no-skill",
    ]);

    expect(stdout).toContain(
      "would use asset: https://github.com/megaeth-labs/wallet-cli/releases/download/v0.1.0/mega-wallet-cli-v0.1.0.tar.gz",
    );
    expect(stdout).toContain(
      `would write auto-updating wrapper: ${join(dir, "bin", "mega")} -> ${join(dir, "mega-wallet-cli", "current", "dist", "index.js")}`,
    );
    expect(stdout).toContain(
      `would remove legacy wallet wrapper if repo-owned: ${join(dir, "bin", "wallet")}`,
    );
    expect(stdout).not.toContain("would install bundled skill");
  });

  it("supports repairing only the installed wrapper", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("sh", [
      "scripts/install-release.sh",
      "--dry-run",
      "--repair-wrapper-only",
      "--install-root",
      join(dir, "mega-wallet-cli"),
      "--bin-dir",
      join(dir, "bin"),
    ]);

    expect(stdout).toContain(
      `would write auto-updating wrapper: ${join(dir, "bin", "mega")} -> ${join(dir, "mega-wallet-cli", "current", "dist", "index.js")}`,
    );
    expect(stdout).toContain(
      `would remove legacy wallet wrapper if repo-owned: ${join(dir, "bin", "wallet")}`,
    );
    expect(stdout).not.toContain("would install release:");
  });

  it("supports a dry-run release package plan", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("bash", [
      "scripts/package-release.sh",
      "--dry-run",
      "--version",
      "v0.1.0",
      "--out-dir",
      join(dir, "artifacts"),
    ]);

    expect(stdout).toContain("would package release: mega-wallet-cli-v0.1.0");
    expect(stdout).toContain("would include assets: assets/");
    expect(stdout).toContain(
      "would include installer: scripts/install-release.sh",
    );
    expect(stdout).toContain("would include script: scripts/uninstall.sh");
    expect(stdout).toContain(
      `would write archive: ${join(dir, "artifacts", "mega-wallet-cli-v0.1.0.tar.gz")}`,
    );
    expect(stdout).toContain(
      `would write checksum: ${join(dir, "artifacts", "mega-wallet-cli-v0.1.0.tar.gz.sha256")}`,
    );
    expect(stdout).toContain(
      `would write installer: ${join(dir, "artifacts", "mega-wallet-cli-v0.1.0-install.sh")}`,
    );
    expect(stdout).toContain(
      `would write installer checksum: ${join(dir, "artifacts", "mega-wallet-cli-v0.1.0-install.sh.sha256")}`,
    );
  });

  it("rejects a mismatched non-dry release before writing artifacts", async () => {
    const dir = await tempDir();
    const archivePath = join(dir, "artifacts", "mega-wallet-cli-v9.9.9.tar.gz");

    await expect(
      execFileAsync("bash", [
        "scripts/package-release.sh",
        "--skip-build",
        "--version",
        "v9.9.9",
        "--out-dir",
        join(dir, "artifacts"),
      ]),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "release tag v9.9.9 requires embedded version 9.9.9",
      ),
    });
    await expect(readFile(archivePath)).rejects.toThrow();
  });

  it("smoke-checks installs before pruning stale releases", async () => {
    const sourceInstaller = await readFile("scripts/install.sh", "utf8");
    const releaseInstaller = await readFile(
      "scripts/install-release.sh",
      "utf8",
    );
    const packager = await readFile("scripts/package-release.sh", "utf8");

    for (const script of [sourceInstaller, releaseInstaller]) {
      expect(script).toContain(
        'node "$install_root/current/dist/index.js" moss --help',
      );
      expect(script.indexOf("prune_releases()")).toBeLessThan(
        script.indexOf("write_wrapper()"),
      );
      expect(script).toContain('prune_releases "$release_dir"');
      expect(script.indexOf("moss --help")).toBeLessThan(
        script.indexOf('prune_releases "$release_dir"'),
      );
    }

    expect(releaseInstaller).not.toContain(
      'cp -R "$extracted_dir" "$staging_dir"',
    );
    expect(releaseInstaller).toContain("COPYFILE_DISABLE=1");
    expect(packager).toContain("export COPYFILE_DISABLE=1");
    expect(packager).toContain("--exclude='._*'");
    expect(packager).toContain(
      'cp "$repo_root/scripts/install-release.sh" "$release_dir/scripts/install-release.sh"',
    );
    expect(packager).toContain(
      'cp -R "$repo_root/assets" "$release_dir/assets"',
    );
  });

  it("keeps release archive installation in the release installer, not the wrapper", async () => {
    const releaseInstaller = await readFile(
      "scripts/install-release.sh",
      "utf8",
    );
    const wrapperStart = releaseInstaller.indexOf("cat <<'WRAPPER'");
    const wrapperEnd = releaseInstaller.indexOf("\nWRAPPER", wrapperStart);
    const generatedWrapper = releaseInstaller.slice(wrapperStart, wrapperEnd);

    expect(wrapperStart).toBeGreaterThanOrEqual(0);
    expect(wrapperEnd).toBeGreaterThan(wrapperStart);
    expect(generatedWrapper).toContain('sh "$installer"');
    expect(generatedWrapper).toContain(
      'MEGA_WALLET_CLI_ASSET_PREFIX="$asset_prefix"',
    );
    expect(generatedWrapper).toContain(
      'export MEGA_WALLET_CLI_WRAPPER_GENERATION="$wrapper_generation"',
    );
    expect(generatedWrapper).not.toContain("install_release()");
    expect(generatedWrapper).not.toContain("sha256_file()");
  });

  it("offers to install missing prerequisites in dry-run mode", async () => {
    const dir = await tempDir();
    const fakeBin = join(dir, "bin");
    await mkdir(fakeBin, { recursive: true });
    await writeFile(join(fakeBin, "brew"), "#!/usr/bin/env sh\nexit 0\n");
    await chmod(join(fakeBin, "brew"), 0o755);

    const { stdout } = await execFileAsync(
      "bash",
      [
        "scripts/install.sh",
        "--dry-run",
        "--skip-build",
        "--install-root",
        join(dir, "mega-wallet-cli"),
        "--bin-dir",
        join(dir, "wrappers"),
      ],
      {
        env: {
          ...process.env,
          PATH: `${fakeBin}:/usr/bin:/bin`,
        },
      },
    );

    expect(stdout).toContain("would prompt: Node.js >= 22 is missing.");
    expect(stdout).toContain("+ brew install node");
    expect(stdout).toContain(
      "would prompt: pnpm is not installed. Install pnpm with Homebrew now?",
    );
    expect(stdout).toContain("+ brew install pnpm");
  });

  it("installs the agent skill into isolated agent homes", async () => {
    const dir = await tempDir();
    const codexHome = join(dir, "codex");
    const claudeHome = join(dir, "claude");
    const hermesHome = join(dir, "hermes");
    const openclawStateDir = join(dir, "openclaw");

    await execFileAsync("bash", [
      "scripts/install-skill.sh",
      "--agent",
      "all",
      "--codex-home",
      codexHome,
      "--claude-home",
      claudeHome,
      "--hermes-home",
      hermesHome,
      "--openclaw-state-dir",
      openclawStateDir,
      "--force",
    ]);

    const codexSkill = await readFile(
      join(codexHome, "skills", "moss-wallet-cli", "SKILL.md"),
      "utf8",
    );
    const claudeSkill = await readFile(
      join(claudeHome, "skills", "moss-wallet-cli", "SKILL.md"),
      "utf8",
    );
    const hermesSkill = await readFile(
      join(hermesHome, "skills", "moss-wallet-cli", "SKILL.md"),
      "utf8",
    );
    const openclawSkill = await readFile(
      join(openclawStateDir, "skills", "moss-wallet-cli", "SKILL.md"),
      "utf8",
    );
    const codexPermissionsReference = await readFile(
      join(
        codexHome,
        "skills",
        "moss-wallet-cli",
        "references",
        "permissions.md",
      ),
      "utf8",
    );
    const claudePermissionsReference = await readFile(
      join(
        claudeHome,
        "skills",
        "moss-wallet-cli",
        "references",
        "permissions.md",
      ),
      "utf8",
    );
    const codexDeviceAuthReference = await readFile(
      join(
        codexHome,
        "skills",
        "moss-wallet-cli",
        "references",
        "device-auth.md",
      ),
      "utf8",
    );
    const claudeDeviceAuthReference = await readFile(
      join(
        claudeHome,
        "skills",
        "moss-wallet-cli",
        "references",
        "device-auth.md",
      ),
      "utf8",
    );

    expect(codexSkill).toContain("mega moss");
    expect(claudeSkill).toBe(codexSkill);
    expect(hermesSkill).toBe(codexSkill);
    expect(openclawSkill).toBe(codexSkill);
    expect(codexPermissionsReference).toContain("Permission Requests");
    expect(claudePermissionsReference).toBe(codexPermissionsReference);
    expect(codexDeviceAuthReference).toContain("Device Authorization Handoff");
    expect(codexDeviceAuthReference).toContain(
      "While the CLI is still polling",
    );
    expect(codexDeviceAuthReference).toContain(
      "never invoke `mega moss ... --auth-flow device` directly",
    );
    expect(codexDeviceAuthReference).toContain(
      "The assistant message must occur between",
    );
    expect(codexDeviceAuthReference).toContain("Never use\n   `kill -0` alone");
    expect(claudeDeviceAuthReference).toBe(codexDeviceAuthReference);
  });

  it("removes legacy mega-wallet-cli skill directories while installing moss-wallet-cli", async () => {
    const dir = await tempDir();
    const codexHome = join(dir, "codex");
    const legacySkill = join(codexHome, "skills", "mega-wallet-cli");

    await mkdir(legacySkill, { recursive: true });
    await writeFile(join(legacySkill, "SKILL.md"), "name: mega-wallet-cli\n");

    const { stdout } = await execFileAsync("bash", [
      "scripts/install-skill.sh",
      "--agent",
      "codex",
      "--codex-home",
      codexHome,
      "--force",
    ]);

    expect(stdout).toContain("removed stale codex skill:");
    await expect(
      readFile(join(legacySkill, "SKILL.md"), "utf8"),
    ).rejects.toThrow();
    await expect(
      readFile(
        join(codexHome, "skills", "moss-wallet-cli", "SKILL.md"),
        "utf8",
      ),
    ).resolves.toContain("name: moss-wallet-cli");
  });

  it("treats an unchanged installed skill as up to date", async () => {
    const dir = await tempDir();
    const codexHome = join(dir, "codex");

    await execFileAsync("bash", [
      "scripts/install-skill.sh",
      "--agent",
      "codex",
      "--codex-home",
      codexHome,
    ]);

    const { stdout } = await execFileAsync("bash", [
      "scripts/install-skill.sh",
      "--agent",
      "codex",
      "--codex-home",
      codexHome,
    ]);

    expect(stdout).toContain("codex skill already up to date:");
  });

  it("supports a dry-run uninstall plan", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("bash", [
      "scripts/uninstall.sh",
      "--",
      "--dry-run",
      "--install-root",
      join(dir, "mega-wallet-cli"),
      "--bin-dir",
      join(dir, "bin"),
      "--codex-home",
      join(dir, "codex"),
      "--claude-home",
      join(dir, "claude"),
      "--hermes-home",
      join(dir, "hermes"),
      "--openclaw-state-dir",
      join(dir, "openclaw"),
      "--config-dir",
      join(dir, "config"),
      "--config",
    ]);

    expect(stdout).toContain("skip missing wrapper:");
    expect(stdout).toContain("skip missing install root:");
    expect(stdout).toContain("skip missing codex skill:");
    expect(stdout).toContain("skip missing codex stale skill:");
    expect(stdout).toContain("skip missing claude skill:");
    expect(stdout).toContain("skip missing claude stale skill:");
    expect(stdout).toContain("skip missing hermes skill:");
    expect(stdout).toContain("skip missing hermes stale skill:");
    expect(stdout).toContain("skip missing openclaw skill:");
    expect(stdout).toContain("skip missing openclaw stale skill:");
    expect(stdout).toContain("skip missing config:");
  });

  it("removes generation-2 release wrappers during uninstall", async () => {
    const dir = await tempDir();
    const installRoot = join(dir, "mega-wallet-cli");
    const binDir = join(dir, "bin");
    const wrapper = join(binDir, "mega");

    await mkdir(binDir, { recursive: true });
    await writeFile(
      wrapper,
      [
        "#!/usr/bin/env sh",
        `install_root='${installRoot}'`,
        "wrapper_generation=2",
        'exec node "$install_root/current/dist/index.js" "$@"',
        "",
      ].join("\n"),
    );

    const { stdout } = await execFileAsync("bash", [
      "scripts/uninstall.sh",
      "--dry-run",
      "--install-root",
      installRoot,
      "--bin-dir",
      binDir,
      "--agent",
      "none",
      "--config-dir",
      join(dir, "config"),
    ]);

    expect(stdout).toContain(`would remove wrapper: ${wrapper}`);
    expect(stdout).not.toContain("skip non-owned wrapper:");
  });

  it("keeps relay-smoke state outside install-owned wallet-cli directories", async () => {
    const script = await readFile("scripts/loopback-e2e.mjs", "utf8");

    expect(script).toContain(
      'const defaultRelaySmokeE2eDir = resolve(defaultE2eDir, "relay-smoke");',
    );
    expect(script).not.toContain('".mega",');
    expect(script).not.toContain('"wallet-cli",');
  });

  it("supports pnpm-style argument separators for skill dry-runs", async () => {
    const dir = await tempDir();

    const { stdout } = await execFileAsync("bash", [
      "scripts/install-skill.sh",
      "--",
      "--dry-run",
      "--agent",
      "codex",
      "--codex-home",
      join(dir, "codex"),
    ]);

    expect(stdout).toContain("would install codex skill:");
  });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mega-wallet-install-"));
  tempDirs.push(dir);

  return dir;
}
