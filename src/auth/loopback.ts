import { spawn } from "node:child_process";
import { createECDH, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { platform } from "node:os";

import { getChainConfig, isNetwork, type Network } from "../config/chains.js";
import {
  parseWalletProfile,
  type AuthorizedKey,
  type HexString,
  type WalletKeyRecord,
  type WalletProfile,
} from "../config/profile.js";
import { CliError } from "../errors.js";
import { parseAuthorizedKey } from "./authorizedKey.js";
import { encodePermissions, type CliPermissionRequest } from "./permissions.js";
import {
  formatWalletAuthFailure,
  normalizeWalletAuthReason,
} from "./reason.js";

export type LoopbackRedirectUri = `http://127.0.0.1:${number}/callback`;

export type CliLoginUrlParams = {
  walletUrl: string;
  redirectUri: LoopbackRedirectUri;
  state: string;
  requestId: string;
  network: Network;
  clientName: "mega-cli";
};

export type CliAuthUrlParams = {
  walletUrl: string;
  accessAddress: HexString;
  permissions: string;
  redirectUri: LoopbackRedirectUri;
  state: string;
  requestId: string;
  network: Network;
  clientName: "mega-cli";
};

export type CliRevokeUrlParams = {
  walletUrl: string;
  accessAddress: HexString;
  feeToken?: string;
  redirectUri: LoopbackRedirectUri;
  state: string;
  requestId: string;
  network: Network;
  clientName: "mega-cli";
};

export type LoopbackCallback =
  | {
      state: string;
      status: "approved";
      accountAddress: HexString;
      accessAddress: HexString;
      authorizedKey: AuthorizedKey;
      grantTxHash?: HexString;
    }
  | {
      state: string;
      status: "cancelled" | "error";
      error?: string;
    };

export type LoopbackLoginCallback =
  | {
      state: string;
      status: "approved";
      accountAddress: HexString;
    }
  | {
      state: string;
      status: "cancelled" | "error";
      error?: string;
    };

export type LoopbackRevokeCallback =
  | {
      state: string;
      status: "approved";
      accountAddress: HexString;
      accessAddress: HexString;
      revokeTxHash?: HexString;
    }
  | {
      state: string;
      status: "cancelled" | "error";
      error?: string;
    };

export type DelegatedKeyPair = {
  privateKey: HexString;
  publicKey: HexString;
  accessAddress: HexString;
};

export type BrowserOpenerContext = {
  waitForCallback?: Promise<unknown>;
};

export type BrowserOpener = (
  url: string,
  context?: BrowserOpenerContext,
) => Promise<boolean | void> | boolean | void;

export type LoopbackLoginOptions = {
  network: Network;
  walletUrl?: string;
  relayUrl?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  state?: string;
  openBrowser?: BrowserOpener;
};

export type LoopbackKeyAuthorizationOptions = {
  network: Network;
  permissionRequest: CliPermissionRequest;
  walletUrl?: string;
  relayUrl?: string;
  timeoutMs?: number;
  now?: Date;
  state?: string;
  privateKey?: HexString;
  openBrowser?: BrowserOpener;
};

export type LoopbackRevokeOptions = {
  network: Network;
  accountAddress: HexString;
  accessAddress: HexString;
  feeToken?: string;
  walletUrl?: string;
  timeoutMs?: number;
  state?: string;
  openBrowser?: BrowserOpener;
};

export type LoopbackLoginResult = {
  profile: WalletProfile;
  authUrl: string;
};

export type LoopbackKeyAuthorizationResult = {
  accountAddress: HexString;
  authUrl: string;
  key: WalletKeyRecord;
  relayUrl: string;
  walletUrl: string;
};

export type LoopbackRevokeResult = {
  authUrl: string;
  revokeTxHash?: HexString;
};

type CallbackServer = {
  redirectUri: LoopbackRedirectUri;
  waitForCallback: Promise<LoopbackCallback>;
  close: () => Promise<void>;
};

type LoginCallbackServer = {
  redirectUri: LoopbackRedirectUri;
  waitForCallback: Promise<LoopbackLoginCallback>;
  close: () => Promise<void>;
};

type RevokeCallbackServer = {
  redirectUri: LoopbackRedirectUri;
  waitForCallback: Promise<LoopbackRevokeCallback>;
  close: () => Promise<void>;
};

type LoopbackServer<TCallback> = {
  redirectUri: LoopbackRedirectUri;
  waitForCallback: Promise<TCallback>;
  close: () => Promise<void>;
};

type LoopbackValidationRequest =
  | {
      operation: "login";
      requestId: string;
      state: string;
      redirectUri: LoopbackRedirectUri;
      network: Network;
      clientName: "mega-cli";
    }
  | {
      operation: "grant";
      requestId: string;
      state: string;
      redirectUri: LoopbackRedirectUri;
      network: Network;
      clientName: "mega-cli";
      accessAddress: HexString;
      permissions: string;
    }
  | {
      operation: "revoke";
      requestId: string;
      state: string;
      redirectUri: LoopbackRedirectUri;
      network: Network;
      clientName: "mega-cli";
      accessAddress: HexString;
      feeToken?: string;
    };

type LoopbackRequestHandler<TCallback> = (
  request: IncomingMessage,
  response: ServerResponse,
  settle: (result: TCallback | Error) => void,
) => void;

type CallbackServerOptions = {
  state: string;
  requestId: string;
  accessAddress: HexString;
  allowedOrigin: string;
  validationRequest: (
    redirectUri: LoopbackRedirectUri,
  ) => LoopbackValidationRequest;
  timeoutMs: number;
};

type LoginCallbackServerOptions = {
  state: string;
  requestId: string;
  allowedOrigin: string;
  validationRequest: (
    redirectUri: LoopbackRedirectUri,
  ) => LoopbackValidationRequest;
  timeoutMs: number;
};

const callbackPath = "/callback";
const validationPath = "/cli-auth/validate";
const defaultTimeoutMs = 120_000;
const stateBytes = 32;
const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const hexPattern = /^0x[0-9a-fA-F]+$/;
const privateKeyPattern = /^0x[0-9a-fA-F]{64}$/;
const mask64 = (1n << 64n) - 1n;
const keccakRateBytes = 136;
const keccakRoundConstants = [
  0x0000000000000001n,
  0x0000000000008082n,
  0x800000000000808an,
  0x8000000080008000n,
  0x000000000000808bn,
  0x0000000080000001n,
  0x8000000080008081n,
  0x8000000000008009n,
  0x000000000000008an,
  0x0000000000000088n,
  0x0000000080008009n,
  0x000000008000000an,
  0x000000008000808bn,
  0x800000000000008bn,
  0x8000000000008089n,
  0x8000000000008003n,
  0x8000000000008002n,
  0x8000000000000080n,
  0x000000000000800an,
  0x800000008000000an,
  0x8000000080008081n,
  0x8000000000008080n,
  0x0000000080000001n,
  0x8000000080008008n,
];
const keccakRhoOffsets = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
] as const;

export async function runLoopbackLogin(
  options: LoopbackLoginOptions,
): Promise<LoopbackLoginResult> {
  const chainConfig = getChainConfig(options.network);
  const walletUrl = options.walletUrl ?? chainConfig.walletUrl;
  const relayUrl = options.relayUrl ?? chainConfig.relayUrl;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  assertPositiveTimeout(timeoutMs);

  const state = options.state ?? createState();
  const requestId = createRequestId();
  const callbackServer = await startLoopbackLoginCallbackServer({
    state,
    requestId,
    allowedOrigin: originFromUrl(walletUrl),
    validationRequest: (redirectUri) => ({
      operation: "login",
      requestId,
      state,
      redirectUri,
      network: options.network,
      clientName: "mega-cli",
    }),
    timeoutMs,
  });

  const authUrl = buildCliLoginUrl({
    walletUrl,
    redirectUri: callbackServer.redirectUri,
    state,
    requestId,
    network: options.network,
    clientName: "mega-cli",
  });

  const waitForCallback = callbackServer.waitForCallback;
  waitForCallback.catch(() => undefined);

  try {
    await (options.openBrowser ?? openSystemBrowser)(authUrl, {
      waitForCallback,
    });
    const callback = await waitForCallback;

    if (callback.status !== "approved") {
      throw new CliError(
        callback.status === "cancelled"
          ? formatWalletAuthFailure(
              "wallet login was cancelled",
              callback.error,
            )
          : formatWalletAuthFailure("wallet login failed", callback.error),
      );
    }

    const now = (options.now ?? new Date()).toISOString();
    const profile = parseWalletProfile({
      version: 1,
      network: options.network,
      accountAddress: callback.accountAddress,
      keys: [],
      walletUrl,
      relayUrl,
      createdAt: now,
      updatedAt: now,
    });

    return {
      profile,
      authUrl,
    };
  } finally {
    await callbackServer.close();
  }
}

export async function authorizeLoopbackKey(
  options: LoopbackKeyAuthorizationOptions,
): Promise<LoopbackKeyAuthorizationResult> {
  const chainConfig = getChainConfig(options.network);
  const walletUrl = options.walletUrl ?? chainConfig.walletUrl;
  const relayUrl = options.relayUrl ?? chainConfig.relayUrl;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  assertPositiveTimeout(timeoutMs);

  const keyPair =
    options.privateKey === undefined
      ? generateDelegatedKeyPair()
      : deriveDelegatedKeyPair(options.privateKey);
  const state = options.state ?? createState();
  const requestId = createRequestId();
  const permissions = encodePermissions(options.permissionRequest);
  const callbackServer = await startLoopbackCallbackServer({
    state,
    requestId,
    accessAddress: keyPair.accessAddress,
    allowedOrigin: originFromUrl(walletUrl),
    validationRequest: (redirectUri) => ({
      operation: "grant",
      requestId,
      state,
      redirectUri,
      network: options.network,
      clientName: "mega-cli",
      accessAddress: keyPair.accessAddress,
      permissions,
    }),
    timeoutMs,
  });

  const authUrl = buildCliAuthUrl({
    walletUrl,
    accessAddress: keyPair.accessAddress,
    permissions,
    redirectUri: callbackServer.redirectUri,
    state,
    requestId,
    network: options.network,
    clientName: "mega-cli",
  });

  const waitForCallback = callbackServer.waitForCallback;
  waitForCallback.catch(() => undefined);

  try {
    await (options.openBrowser ?? openSystemBrowser)(authUrl, {
      waitForCallback,
    });
    const callback = await waitForCallback;

    if (callback.status !== "approved") {
      throw new CliError(
        callback.status === "cancelled"
          ? formatWalletAuthFailure(
              "wallet authorization was cancelled",
              callback.error,
            )
          : formatWalletAuthFailure(
              "wallet authorization failed",
              callback.error,
            ),
      );
    }

    const now = (options.now ?? new Date()).toISOString();
    const key: WalletKeyRecord = {
      id: keyPair.accessAddress,
      accessAddress: keyPair.accessAddress,
      privateKey: keyPair.privateKey,
      authorizedKey: callback.authorizedKey,
      grantTxHash: callback.grantTxHash,
      status: "active",
      createdAt: now,
      updatedAt: now,
      lastUsedAt: now,
    };

    return {
      accountAddress: callback.accountAddress,
      authUrl,
      key,
      relayUrl,
      walletUrl,
    };
  } finally {
    await callbackServer.close();
  }
}

export function buildCliAuthUrl(params: CliAuthUrlParams): string {
  assertAddress(
    params.accessAddress,
    "accessAddress must be a 20-byte hex address",
  );
  assertLoopbackRedirectUri(params.redirectUri);
  if (!isNetwork(params.network)) {
    throw new CliError(`unsupported network: ${params.network}`);
  }
  if (params.state.length < 16) {
    throw new CliError("state must be at least 16 characters");
  }
  assertRequestId(params.requestId);
  if (params.permissions.length === 0) {
    throw new CliError("permissions are required");
  }

  const url = new URL("/cli-auth/loopback", params.walletUrl);
  url.searchParams.set("accessAddress", params.accessAddress);
  url.searchParams.set("permissions", params.permissions);
  url.searchParams.set("redirectUri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("requestId", params.requestId);
  url.searchParams.set("network", params.network);
  url.searchParams.set("clientName", params.clientName);

  return url.toString();
}

export function buildCliLoginUrl(params: CliLoginUrlParams): string {
  assertLoopbackRedirectUri(params.redirectUri);
  if (!isNetwork(params.network)) {
    throw new CliError(`unsupported network: ${params.network}`);
  }
  if (params.state.length < 16) {
    throw new CliError("state must be at least 16 characters");
  }
  assertRequestId(params.requestId);

  const url = new URL("/cli-auth/loopback", params.walletUrl);
  url.searchParams.set("operation", "login");
  url.searchParams.set("redirectUri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("requestId", params.requestId);
  url.searchParams.set("network", params.network);
  url.searchParams.set("clientName", params.clientName);

  return url.toString();
}

export async function runLoopbackRevoke(
  options: LoopbackRevokeOptions,
): Promise<LoopbackRevokeResult> {
  const chainConfig = getChainConfig(options.network);
  const walletUrl = options.walletUrl ?? chainConfig.walletUrl;
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  assertPositiveTimeout(timeoutMs);

  const state = options.state ?? createState();
  const requestId = createRequestId();
  const callbackServer = await startLoopbackRevokeCallbackServer({
    state,
    requestId,
    accessAddress: options.accessAddress,
    allowedOrigin: originFromUrl(walletUrl),
    validationRequest: (redirectUri) => ({
      operation: "revoke",
      requestId,
      state,
      redirectUri,
      network: options.network,
      clientName: "mega-cli",
      accessAddress: options.accessAddress,
      ...(options.feeToken === undefined ? {} : { feeToken: options.feeToken }),
    }),
    timeoutMs,
  });

  const authUrl = buildCliRevokeUrl({
    walletUrl,
    accessAddress: options.accessAddress,
    feeToken: options.feeToken,
    redirectUri: callbackServer.redirectUri,
    state,
    requestId,
    network: options.network,
    clientName: "mega-cli",
  });

  const waitForCallback = callbackServer.waitForCallback;
  waitForCallback.catch(() => undefined);

  try {
    await (options.openBrowser ?? openSystemBrowser)(authUrl, {
      waitForCallback,
    });
    const callback = await waitForCallback;

    if (callback.status !== "approved") {
      throw new CliError(
        callback.status === "cancelled"
          ? formatWalletAuthFailure(
              "wallet key revocation was cancelled",
              callback.error,
            )
          : formatWalletAuthFailure(
              "wallet key revocation failed",
              callback.error,
            ),
      );
    }

    if (
      callback.accountAddress.toLowerCase() !==
      options.accountAddress.toLowerCase()
    ) {
      throw new CliError("revocation callback account address mismatch");
    }

    return {
      authUrl,
      revokeTxHash: callback.revokeTxHash,
    };
  } finally {
    await callbackServer.close();
  }
}

export function buildCliRevokeUrl(params: CliRevokeUrlParams): string {
  assertAddress(
    params.accessAddress,
    "accessAddress must be a 20-byte hex address",
  );
  assertLoopbackRedirectUri(params.redirectUri);
  if (!isNetwork(params.network)) {
    throw new CliError(`unsupported network: ${params.network}`);
  }
  if (params.state.length < 16) {
    throw new CliError("state must be at least 16 characters");
  }
  assertRequestId(params.requestId);

  const url = new URL("/cli-auth/revoke", params.walletUrl);
  url.searchParams.set("accessAddress", params.accessAddress);
  if (params.feeToken !== undefined) {
    url.searchParams.set("feeToken", params.feeToken);
  }
  url.searchParams.set("redirectUri", params.redirectUri);
  url.searchParams.set("state", params.state);
  url.searchParams.set("requestId", params.requestId);
  url.searchParams.set("network", params.network);
  url.searchParams.set("clientName", params.clientName);

  return url.toString();
}

export async function startLoopbackCallbackServer(
  options: CallbackServerOptions,
): Promise<CallbackServer> {
  assertPositiveTimeout(options.timeoutMs);
  assertAddress(
    options.accessAddress,
    "expected access address must be a 20-byte hex address",
  );

  return startLoopbackServer({
    timeoutMs: options.timeoutMs,
    timeoutMessage: `wallet authorization timed out after ${options.timeoutMs}ms`,
    allowedOrigin: options.allowedOrigin,
    validationRequest: options.validationRequest,
    handleRequest: (request, response, settle) =>
      handleCallbackRequest(request, response, options, settle),
  });
}

export async function startLoopbackLoginCallbackServer(
  options: LoginCallbackServerOptions,
): Promise<LoginCallbackServer> {
  assertPositiveTimeout(options.timeoutMs);

  return startLoopbackServer({
    timeoutMs: options.timeoutMs,
    timeoutMessage: `wallet login timed out after ${options.timeoutMs}ms`,
    allowedOrigin: options.allowedOrigin,
    validationRequest: options.validationRequest,
    handleRequest: (request, response, settle) =>
      handleLoginCallbackRequest(request, response, options, settle),
  });
}

export async function startLoopbackRevokeCallbackServer(
  options: CallbackServerOptions,
): Promise<RevokeCallbackServer> {
  assertPositiveTimeout(options.timeoutMs);
  assertAddress(
    options.accessAddress,
    "expected access address must be a 20-byte hex address",
  );

  return startLoopbackServer({
    timeoutMs: options.timeoutMs,
    timeoutMessage: `wallet key revocation timed out after ${options.timeoutMs}ms`,
    allowedOrigin: options.allowedOrigin,
    validationRequest: options.validationRequest,
    handleRequest: (request, response, settle) =>
      handleRevokeCallbackRequest(request, response, options, settle),
  });
}

async function startLoopbackServer<TCallback>(options: {
  timeoutMs: number;
  timeoutMessage: string;
  allowedOrigin: string;
  validationRequest: (
    redirectUri: LoopbackRedirectUri,
  ) => LoopbackValidationRequest;
  handleRequest: LoopbackRequestHandler<TCallback>;
}): Promise<LoopbackServer<TCallback>> {
  let settled = false;
  let settleCallback: (callback: TCallback) => void = () => {};
  let rejectCallback: (error: Error) => void = () => {};
  let timer: NodeJS.Timeout | undefined;

  const waitForCallback = new Promise<TCallback>((resolve, reject) => {
    settleCallback = resolve;
    rejectCallback = reject;
  });

  let expectedValidationRequest: LoopbackValidationRequest | undefined;

  const server = createServer((request, response) => {
    if (
      handleValidationRequest(
        request,
        response,
        expectedValidationRequest,
        options.allowedOrigin,
      )
    ) {
      return;
    }

    options.handleRequest(request, response, (result) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }

      if (result instanceof Error) {
        rejectCallback(result);
      } else {
        settleCallback(result);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });

  timer = setTimeout(() => {
    if (settled) {
      return;
    }
    settled = true;
    rejectCallback(new CliError(options.timeoutMessage));
  }, options.timeoutMs);

  const address = server.address();
  if (!isAddressInfo(address)) {
    throw new CliError("failed to start loopback callback server");
  }

  const redirectUri =
    `http://127.0.0.1:${address.port}${callbackPath}` as const;
  expectedValidationRequest = options.validationRequest(redirectUri);

  return {
    redirectUri,
    waitForCallback,
    close: () =>
      new Promise<void>((resolve, reject) => {
        if (timer) {
          clearTimeout(timer);
        }
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      }),
  };
}

export function parseLoopbackCallback(
  params: URLSearchParams,
  expected: { state: string; accessAddress: HexString },
): LoopbackCallback {
  const state = requireParam(params, "state");
  if (!constantTimeEqual(state, expected.state)) {
    throw new CliError("callback state mismatch");
  }

  const status = requireParam(params, "status");
  if (status === "cancelled" || status === "error") {
    const callback: LoopbackCallback = {
      state,
      status,
    };
    const error = normalizeWalletAuthReason(params.get("error") ?? undefined);
    if (error) {
      callback.error = error;
    }
    return callback;
  }

  if (status !== "approved") {
    throw new CliError("callback status is invalid");
  }

  const accountAddress = requireAddress(params, "accountAddress");
  const accessAddress = requireAddress(params, "accessAddress");
  if (accessAddress.toLowerCase() !== expected.accessAddress.toLowerCase()) {
    throw new CliError("callback access address mismatch");
  }

  const grantTxHash = params.get("grantTxHash") ?? undefined;
  if (grantTxHash !== undefined) {
    assertHex(grantTxHash, "callback grantTxHash must be hex");
  }

  const callback: LoopbackCallback = {
    state,
    status: "approved",
    accountAddress,
    accessAddress,
    authorizedKey: parseAuthorizedKeyParam(params.get("authorizedKey")),
  };
  if (grantTxHash !== undefined) {
    callback.grantTxHash = grantTxHash as HexString;
  }

  return callback;
}

export function parseLoopbackLoginCallback(
  params: URLSearchParams,
  expected: { state: string },
): LoopbackLoginCallback {
  const state = requireParam(params, "state");
  if (!constantTimeEqual(state, expected.state)) {
    throw new CliError("callback state mismatch");
  }

  const status = requireParam(params, "status");
  if (status === "cancelled" || status === "error") {
    const callback: LoopbackLoginCallback = {
      state,
      status,
    };
    const error = normalizeWalletAuthReason(params.get("error") ?? undefined);
    if (error) {
      callback.error = error;
    }
    return callback;
  }

  if (status !== "approved") {
    throw new CliError("callback status is invalid");
  }

  return {
    state,
    status: "approved",
    accountAddress: requireAddress(params, "accountAddress"),
  };
}

export function parseLoopbackRevokeCallback(
  params: URLSearchParams,
  expected: { state: string; accessAddress: HexString },
): LoopbackRevokeCallback {
  const state = requireParam(params, "state");
  if (!constantTimeEqual(state, expected.state)) {
    throw new CliError("callback state mismatch");
  }

  const status = requireParam(params, "status");
  if (status === "cancelled" || status === "error") {
    const callback: LoopbackRevokeCallback = {
      state,
      status,
    };
    const error = normalizeWalletAuthReason(params.get("error") ?? undefined);
    if (error) {
      callback.error = error;
    }
    return callback;
  }

  if (status !== "approved") {
    throw new CliError("callback status is invalid");
  }

  const accountAddress = requireAddress(params, "accountAddress");
  const accessAddress = requireAddress(params, "accessAddress");
  if (accessAddress.toLowerCase() !== expected.accessAddress.toLowerCase()) {
    throw new CliError("callback access address mismatch");
  }

  const revokeTxHash = params.get("revokeTxHash") ?? undefined;
  if (revokeTxHash !== undefined) {
    assertHex(revokeTxHash, "callback revokeTxHash must be hex");
  }

  const callback: LoopbackRevokeCallback = {
    state,
    status: "approved",
    accountAddress,
    accessAddress,
  };
  if (revokeTxHash !== undefined) {
    callback.revokeTxHash = revokeTxHash as HexString;
  }

  return callback;
}

export function generateDelegatedKeyPair(): DelegatedKeyPair {
  const ecdh = createECDH("secp256k1");
  ecdh.generateKeys();
  const privateKey = ecdh.getPrivateKey().toString("hex").padStart(64, "0");

  return deriveDelegatedKeyPair(`0x${privateKey}`);
}

export function deriveDelegatedKeyPair(
  privateKey: HexString,
): DelegatedKeyPair {
  assertPrivateKey(privateKey);

  const ecdh = createECDH("secp256k1");
  const normalizedPrivateKey = privateKey.toLowerCase() as HexString;
  ecdh.setPrivateKey(Buffer.from(normalizedPrivateKey.slice(2), "hex"));

  const uncompressedPublicKey = ecdh.getPublicKey(undefined, "uncompressed");
  const publicKeyBytes = uncompressedPublicKey.subarray(1);

  return {
    privateKey: normalizedPrivateKey,
    publicKey: `0x${publicKeyBytes.toString("hex")}`,
    accessAddress: publicKeyToAddress(publicKeyBytes),
  };
}

export function keccak256(input: Uint8Array): Buffer {
  const state = new Array<bigint>(25).fill(0n);
  let offset = 0;

  while (offset + keccakRateBytes <= input.length) {
    absorbKeccakBlock(state, input.subarray(offset, offset + keccakRateBytes));
    keccakF1600(state);
    offset += keccakRateBytes;
  }

  const finalBlock = Buffer.alloc(keccakRateBytes);
  finalBlock.set(input.subarray(offset));
  finalBlock[input.length - offset] = 0x01;
  finalBlock[keccakRateBytes - 1] = finalBlock[keccakRateBytes - 1]! | 0x80;
  absorbKeccakBlock(state, finalBlock);
  keccakF1600(state);

  const output = Buffer.alloc(32);
  for (let index = 0; index < output.length; index += 1) {
    const lane = state[Math.floor(index / 8)]!;
    output[index] = Number((lane >> BigInt((index % 8) * 8)) & 0xffn);
  }

  return output;
}

export async function openSystemBrowser(url: string): Promise<boolean> {
  const { command, args } = browserCommand(url);
  const child = spawn(command, args, {
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
  });

  const result = await new Promise<boolean>((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });

  return result;
}

function handleCallbackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: CallbackServerOptions,
  settle: (result: LoopbackCallback | Error) => void,
): void {
  if (request.method !== "GET") {
    sendText(response, 405, "Method not allowed.");
    return;
  }

  if (!isLoopbackRemoteAddress(request.socket.remoteAddress)) {
    sendText(response, 403, "Only loopback callbacks are allowed.");
    settle(new CliError("callback did not originate from loopback"));
    return;
  }

  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== callbackPath) {
    sendText(response, 404, "Not found.");
    return;
  }

  try {
    const callback = parseLoopbackCallback(url.searchParams, {
      state: options.state,
      accessAddress: options.accessAddress,
    });
    if (callback.status === "approved") {
      sendText(
        response,
        200,
        "Authorization successful. You can close this browser window.",
      );
    } else if (callback.status === "cancelled") {
      sendText(
        response,
        200,
        "Authorization cancelled. You can close this browser window.",
      );
    } else {
      sendText(
        response,
        400,
        "Authorization failed. You can close this browser window.",
      );
    }
    settle(callback);
  } catch (error) {
    sendText(response, 400, "Invalid Mega CLI authorization callback.");
    settle(error instanceof Error ? error : new CliError("invalid callback"));
  }
}

function handleLoginCallbackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: LoginCallbackServerOptions,
  settle: (result: LoopbackLoginCallback | Error) => void,
): void {
  if (request.method !== "GET") {
    sendText(response, 405, "Method not allowed.");
    return;
  }

  if (!isLoopbackRemoteAddress(request.socket.remoteAddress)) {
    sendText(response, 403, "Only loopback callbacks are allowed.");
    settle(new CliError("callback did not originate from loopback"));
    return;
  }

  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== callbackPath) {
    sendText(response, 404, "Not found.");
    return;
  }

  try {
    const callback = parseLoopbackLoginCallback(url.searchParams, {
      state: options.state,
    });
    if (callback.status === "approved") {
      sendText(
        response,
        200,
        "Wallet login successful. You can close this browser window.",
      );
    } else if (callback.status === "cancelled") {
      sendText(
        response,
        200,
        "Wallet login cancelled. You can close this browser window.",
      );
    } else {
      sendText(
        response,
        400,
        "Wallet login failed. You can close this browser window.",
      );
    }
    settle(callback);
  } catch (error) {
    sendText(response, 400, "Invalid Mega CLI login callback.");
    settle(error instanceof Error ? error : new CliError("invalid callback"));
  }
}

function handleRevokeCallbackRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: CallbackServerOptions,
  settle: (result: LoopbackRevokeCallback | Error) => void,
): void {
  if (request.method !== "GET") {
    sendText(response, 405, "Method not allowed.");
    return;
  }

  if (!isLoopbackRemoteAddress(request.socket.remoteAddress)) {
    sendText(response, 403, "Only loopback callbacks are allowed.");
    settle(new CliError("callback did not originate from loopback"));
    return;
  }

  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== callbackPath) {
    sendText(response, 404, "Not found.");
    return;
  }

  try {
    const callback = parseLoopbackRevokeCallback(url.searchParams, {
      state: options.state,
      accessAddress: options.accessAddress,
    });
    if (callback.status === "approved") {
      sendText(
        response,
        200,
        "Mega CLI key revocation approved. You can close this tab.",
      );
    } else if (callback.status === "cancelled") {
      sendText(
        response,
        200,
        "Mega CLI key revocation cancelled. You can close this tab.",
      );
    } else {
      sendText(
        response,
        400,
        "Mega CLI key revocation failed. You can close this tab.",
      );
    }
    settle(callback);
  } catch (error) {
    sendText(response, 400, "Invalid Mega CLI revocation callback.");
    settle(error instanceof Error ? error : new CliError("invalid callback"));
  }
}

function handleValidationRequest(
  request: IncomingMessage,
  response: ServerResponse,
  expected: LoopbackValidationRequest | undefined,
  allowedOrigin: string,
): boolean {
  const url = new URL(request.url ?? "/", "http://127.0.0.1");
  if (url.pathname !== validationPath) {
    return false;
  }

  const origin = request.headers.origin;
  if (origin !== allowedOrigin) {
    sendJson(response, 403, { error: "CLI validation origin is not allowed" });
    return true;
  }

  setCorsHeaders(response, allowedOrigin);

  if (request.method === "OPTIONS") {
    response.statusCode = 204;
    response.end();
    return true;
  }

  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed" });
    return true;
  }

  if (!isLoopbackRemoteAddress(request.socket.remoteAddress)) {
    sendJson(response, 403, { error: "Only loopback validation is allowed" });
    return true;
  }

  if (!expected) {
    sendJson(response, 503, { error: "CLI request is not ready" });
    return true;
  }

  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk: string) => {
    body += chunk;
    if (body.length > 256_000) {
      request.destroy(new CliError("validation request is too large"));
    }
  });
  request.on("error", () => {
    if (!response.headersSent) {
      sendJson(response, 400, { error: "Invalid validation request" });
    }
  });
  request.on("end", () => {
    try {
      const actual = parseValidationRequest(JSON.parse(body));
      if (!sameValidationRequest(actual, expected)) {
        sendJson(response, 400, { error: "CLI request proof mismatch" });
        return;
      }

      sendJson(response, 200, { status: "ok" });
    } catch (error) {
      sendJson(response, 400, {
        error:
          error instanceof Error ? error.message : "Invalid validation request",
      });
    }
  });

  return true;
}

function parseValidationRequest(value: unknown): LoopbackValidationRequest {
  if (!isObject(value)) {
    throw new CliError("validation request must be an object");
  }

  const requestId = requireStringField(value, "requestId");
  assertRequestId(requestId);

  const state = requireStringField(value, "state");
  if (state.length < 16) {
    throw new CliError("validation state must be at least 16 characters");
  }

  const redirectUri = requireStringField(value, "redirectUri");
  assertLoopbackRedirectUri(redirectUri);

  const network = requireStringField(value, "network");
  if (!isNetwork(network)) {
    throw new CliError(`unsupported network: ${network}`);
  }

  const clientName = requireStringField(value, "clientName");
  if (clientName !== "mega-cli") {
    throw new CliError("validation clientName is invalid");
  }

  const operation = requireStringField(value, "operation");
  if (operation === "login") {
    return {
      operation,
      requestId,
      state,
      redirectUri,
      network,
      clientName,
    };
  }

  if (operation === "grant") {
    const accessAddress = requireAddressField(value, "accessAddress");
    const permissions = requireStringField(value, "permissions");
    if (permissions.length === 0) {
      throw new CliError("validation permissions are required");
    }
    return {
      operation,
      requestId,
      state,
      redirectUri,
      network,
      clientName,
      accessAddress,
      permissions,
    };
  }

  if (operation === "revoke") {
    const feeToken =
      "feeToken" in value && value.feeToken !== undefined
        ? requireStringField(value, "feeToken")
        : undefined;
    return {
      operation,
      requestId,
      state,
      redirectUri,
      network,
      clientName,
      accessAddress: requireAddressField(value, "accessAddress"),
      ...(feeToken === undefined ? {} : { feeToken }),
    };
  }

  throw new CliError("validation operation is invalid");
}

function sameValidationRequest(
  actual: LoopbackValidationRequest,
  expected: LoopbackValidationRequest,
): boolean {
  return (
    canonicalValidationRequest(actual) === canonicalValidationRequest(expected)
  );
}

function canonicalValidationRequest(
  request: LoopbackValidationRequest,
): string {
  if (request.operation === "login") {
    return JSON.stringify({
      operation: request.operation,
      requestId: request.requestId,
      state: request.state,
      redirectUri: request.redirectUri,
      network: request.network,
      clientName: request.clientName,
    });
  }

  if (request.operation === "grant") {
    return JSON.stringify({
      operation: request.operation,
      requestId: request.requestId,
      state: request.state,
      redirectUri: request.redirectUri,
      network: request.network,
      clientName: request.clientName,
      accessAddress: request.accessAddress.toLowerCase(),
      permissions: request.permissions,
    });
  }

  return JSON.stringify({
    operation: request.operation,
    requestId: request.requestId,
    state: request.state,
    redirectUri: request.redirectUri,
    network: request.network,
    clientName: request.clientName,
    accessAddress: request.accessAddress.toLowerCase(),
    ...(request.feeToken === undefined ? {} : { feeToken: request.feeToken }),
  });
}

function parseAuthorizedKeyParam(value: string | null): AuthorizedKey {
  if (!value) {
    throw new CliError("approved callback missing authorizedKey");
  }

  const decoded = decodeJsonParam(value, "authorizedKey");
  return parseAuthorizedKey(decoded);
}

function decodeJsonParam(value: string, label: string): unknown {
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    try {
      return JSON.parse(value);
    } catch {
      throw new CliError(`${label} must be base64url JSON`);
    }
  }
}

function publicKeyToAddress(publicKeyBytes: Uint8Array): HexString {
  const hash = keccak256(publicKeyBytes);
  return `0x${hash.subarray(hash.length - 20).toString("hex")}`;
}

function absorbKeccakBlock(state: bigint[], block: Uint8Array): void {
  for (let laneIndex = 0; laneIndex < keccakRateBytes / 8; laneIndex += 1) {
    state[laneIndex] =
      (state[laneIndex]! ^ readUint64Le(block, laneIndex * 8)) & mask64;
  }
}

function keccakF1600(state: bigint[]): void {
  for (let round = 0; round < 24; round += 1) {
    const c = new Array<bigint>(5).fill(0n);
    for (let x = 0; x < 5; x += 1) {
      c[x] =
        state[x]! ^
        state[x + 5]! ^
        state[x + 10]! ^
        state[x + 15]! ^
        state[x + 20]!;
    }

    const d = new Array<bigint>(5).fill(0n);
    for (let x = 0; x < 5; x += 1) {
      d[x] = c[(x + 4) % 5]! ^ rotateLeft64(c[(x + 1) % 5]!, 1);
    }

    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const index = x + 5 * y;
        state[index] = (state[index]! ^ d[x]!) & mask64;
      }
    }

    const b = new Array<bigint>(25).fill(0n);
    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const destination = y + 5 * ((2 * x + 3 * y) % 5);
        b[destination] = rotateLeft64(
          state[x + 5 * y]!,
          keccakRhoOffsets[x]![y]!,
        );
      }
    }

    for (let x = 0; x < 5; x += 1) {
      for (let y = 0; y < 5; y += 1) {
        const index = x + 5 * y;
        state[index] =
          (b[index]! ^
            ((mask64 ^ b[((x + 1) % 5) + 5 * y]!) &
              b[((x + 2) % 5) + 5 * y]!)) &
          mask64;
      }
    }

    state[0] = (state[0]! ^ keccakRoundConstants[round]!) & mask64;
  }
}

function readUint64Le(bytes: Uint8Array, offset: number): bigint {
  let value = 0n;
  for (let index = 0; index < 8; index += 1) {
    value |= BigInt(bytes[offset + index]!) << BigInt(index * 8);
  }
  return value;
}

function rotateLeft64(value: bigint, shift: number): bigint {
  const normalized = shift % 64;
  if (normalized === 0) {
    return value & mask64;
  }

  return (
    ((value << BigInt(normalized)) | (value >> BigInt(64 - normalized))) &
    mask64
  );
}

function browserCommand(url: string): { command: string; args: string[] } {
  if (platform() === "darwin") {
    return { command: "open", args: [url] };
  }

  if (platform() === "win32") {
    return { command: "cmd", args: ["/c", "start", "", url] };
  }

  return { command: "xdg-open", args: [url] };
}

function createState(): string {
  return randomBytes(stateBytes).toString("base64url");
}

function createRequestId(): string {
  return randomBytes(stateBytes).toString("base64url");
}

function originFromUrl(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    throw new CliError("walletUrl must be a valid URL");
  }
}

function assertRequestId(value: string): void {
  if (value.length < 16) {
    throw new CliError("requestId must be at least 16 characters");
  }
}

function requireStringField(
  value: Record<string, unknown>,
  name: string,
): string {
  const field = value[name];
  if (typeof field !== "string" || field.length === 0) {
    throw new CliError(`validation ${name} is required`);
  }

  return field;
}

function requireAddressField(
  value: Record<string, unknown>,
  name: string,
): HexString {
  const field = requireStringField(value, name);
  assertAddress(field, `validation ${name} must be a 20-byte hex address`);
  return field as HexString;
}

function requireParam(params: URLSearchParams, name: string): string {
  const value = params.get(name);
  if (value === null || value.length === 0) {
    throw new CliError(`callback ${name} is required`);
  }

  return value;
}

function requireAddress(params: URLSearchParams, name: string): HexString {
  const value = requireParam(params, name);
  assertAddress(value, `callback ${name} must be a 20-byte hex address`);
  return value;
}

function constantTimeEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return (
    actualBytes.length === expectedBytes.length &&
    timingSafeEqual(actualBytes, expectedBytes)
  );
}

function assertPositiveTimeout(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CliError("timeout-ms must be a positive integer");
  }
}

function assertLoopbackRedirectUri(
  value: string,
): asserts value is LoopbackRedirectUri {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.pathname !== callbackPath
    ) {
      throw new Error("not loopback");
    }
  } catch {
    throw new CliError("redirectUri must be a 127.0.0.1 callback URL");
  }
}

function assertAddress(
  value: unknown,
  message: string,
): asserts value is HexString {
  if (typeof value !== "string" || !addressPattern.test(value)) {
    throw new CliError(message);
  }
}

function assertHex(
  value: unknown,
  message: string,
): asserts value is HexString {
  if (typeof value !== "string" || !hexPattern.test(value)) {
    throw new CliError(message);
  }
}

function assertPrivateKey(value: unknown): asserts value is HexString {
  if (typeof value !== "string" || !privateKeyPattern.test(value)) {
    throw new CliError("privateKey must be a 32-byte hex string");
  }
}

function isLoopbackRemoteAddress(value: string | undefined): boolean {
  return (
    value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1"
  );
}

function isAddressInfo(
  value: string | AddressInfo | null,
): value is AddressInfo {
  return typeof value === "object" && value !== null && "port" in value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendText(
  response: ServerResponse,
  statusCode: number,
  body: string,
): void {
  response.writeHead(statusCode, {
    "content-type": "text/plain; charset=utf-8",
    connection: "close",
  });
  response.end(`${body}\n`);
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  payload: Record<string, unknown>,
): void {
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

function setCorsHeaders(response: ServerResponse, allowedOrigin: string): void {
  response.setHeader("access-control-allow-origin", allowedOrigin);
  response.setHeader("vary", "Origin");
  response.setHeader("access-control-allow-methods", "POST, OPTIONS");
  response.setHeader("access-control-allow-headers", "content-type");
  response.setHeader("access-control-max-age", "60");
}
