const maxWalletAuthReasonLength = 240;
const ansiEscapePattern = /\u001b(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const controlOrFormatPattern = /[\p{Cc}\p{Cf}]/gu;

export function normalizeWalletAuthReason(
  reason: string | undefined,
): string | undefined {
  if (reason === undefined) {
    return undefined;
  }

  const normalized = reason
    .replace(ansiEscapePattern, " ")
    .replace(controlOrFormatPattern, " ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!normalized) {
    return undefined;
  }

  const characters = Array.from(normalized);
  if (characters.length <= maxWalletAuthReasonLength) {
    return normalized;
  }

  return `${characters
    .slice(0, maxWalletAuthReasonLength - 1)
    .join("")
    .trimEnd()}…`;
}

export function formatWalletAuthFailure(
  message: string,
  reason: string | undefined,
): string {
  const normalizedReason = normalizeWalletAuthReason(reason);
  return normalizedReason ? `${message}: ${normalizedReason}` : message;
}
