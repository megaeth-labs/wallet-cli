import { Command } from "commander";

import { registerWalletCommands } from "./commands/wallet.js";
import { formatErrorMessage } from "./errors.js";
import { repairInstalledWrapperIfNeeded } from "./update.js";
import { cliVersion } from "./version.js";

export const commandName = "mega";

export function createCli(): Command {
  const program = new Command();

  program
    .name(commandName)
    .description("MegaETH MOSS account CLI")
    .version(cliVersion)
    .showHelpAfterError()
    .exitOverride();

  registerWalletCommands(program);

  return program;
}

export async function runCli(argv = process.argv): Promise<void> {
  const program = createCli();

  try {
    await repairInstalledWrapperIfNeeded({
      stderr: (chunk) => process.stderr.write(chunk),
    });
  } catch (error) {
    process.stderr.write(
      `warn: failed to repair MegaETH MOSS CLI wrapper; run mega moss update if update issues persist: ${formatErrorMessage(error)}\n`,
    );
  }

  try {
    await program.parseAsync(argv);
  } catch (error) {
    if (error instanceof Error && error.name === "CommanderError") {
      process.exitCode = Number("exitCode" in error ? error.exitCode : 1);
      return;
    }

    process.stderr.write(`${formatErrorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
