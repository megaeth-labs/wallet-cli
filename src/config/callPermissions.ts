import { CliError } from "../errors.js";

export const anyAddress = "0x3232323232323232323232323232323232323232";
export const anyFunctionSelector = "0x32323232";

const knownSelectorSignatures: Record<string, string> = {
  // ERC20
  "0x095ea7b3": "approve(address,uint256)",
  "0xa9059cbb": "transfer(address,uint256)",
  "0x23b872dd": "transferFrom(address,address,uint256)",

  // Aave pool
  "0x617ba037": "supply(address,uint256,address,uint16)",
  "0x69328dec": "withdraw(address,uint256,address)",

  // WETH
  "0xd0e30db0": "deposit()",
  "0x2e1a7d4d": "withdraw(uint256)",
};

export function assertAllowedCallTarget(value: unknown, label: string): void {
  if (
    typeof value === "string" &&
    value.toLowerCase() === anyAddress.toLowerCase()
  ) {
    throw new CliError(`${label} cannot use reserved wildcard address`);
  }
}

export function assertAllowedCallSignature(
  value: unknown,
  label: string,
): void {
  if (
    typeof value === "string" &&
    value.toLowerCase() === anyFunctionSelector
  ) {
    throw new CliError(`${label} cannot use reserved wildcard selector`);
  }
}

export function normalizeKnownCallSignature(value: string): string {
  return knownSelectorSignatures[value.toLowerCase()] ?? value;
}
