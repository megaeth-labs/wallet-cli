import type { AuthorizedKey, HexString } from "../config/profile.js";
import { CliError } from "../errors.js";
import { parsePermissionScope } from "./permissions.js";

export function parseAuthorizedKey(value: unknown): AuthorizedKey {
  if (!isObject(value)) {
    throw new CliError("authorizedKey must be an object");
  }
  if (value.type !== "secp256k1") {
    throw new CliError("authorizedKey.type must be secp256k1");
  }
  if (value.role !== "session") {
    throw new CliError("authorizedKey.role must be session");
  }

  const authorizedKey: AuthorizedKey = {
    type: "secp256k1",
    role: "session",
    publicKey: requireHex(value.publicKey, "authorizedKey.publicKey"),
    expiry: requirePositiveInteger(value.expiry, "authorizedKey.expiry"),
    permissions: parsePermissionScope(value.permissions),
  };

  if (value.feeToken !== undefined) {
    if (!isObject(value.feeToken)) {
      throw new CliError("authorizedKey.feeToken must be an object");
    }
    authorizedKey.feeToken = {
      limit: requireString(
        value.feeToken.limit,
        "authorizedKey.feeToken.limit",
      ),
    };
    if (value.feeToken.symbol !== undefined) {
      authorizedKey.feeToken.symbol = requireString(
        value.feeToken.symbol,
        "authorizedKey.feeToken.symbol",
      );
    }
  }

  return authorizedKey;
}

function requireHex(value: unknown, name: string): HexString {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]*$/.test(value)) {
    throw new CliError(`${name} must be hex`);
  }
  return value as HexString;
}

function requirePositiveInteger(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new CliError(`${name} must be a positive integer`);
  }
  return value;
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CliError(`${name} must be a non-empty string`);
  }
  return value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
