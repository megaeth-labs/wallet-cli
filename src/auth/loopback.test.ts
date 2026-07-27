import { createECDH } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { encodeFunctionResult } from "viem";
import { afterEach, describe, expect, it, vi } from "vitest";

import { profileExists, type AuthorizedKey } from "../config/profile.js";
import { getChainConfig } from "../config/chains.js";
import type { EthCallClient } from "../eth/client.js";
import { erc20DecimalsAbi, erc20SymbolAbi } from "../eth/erc20.js";
import {
  authorizeLoopbackKey,
  buildCliAuthUrl,
  buildCliLoginUrl,
  buildCliRevokeUrl,
  deriveDelegatedKeyPair,
  generateDelegatedKeyPair,
  keccak256,
  runLoopbackLogin,
  runLoopbackRevoke,
  type LoopbackRedirectUri,
} from "./loopback.js";
import {
  defaultKeyPermissions,
  encodePermissions,
  resolveKeyPermissions,
} from "./permissions.js";

const tempDirs: string[] = [];
const testPrivateKey =
  "0x0000000000000000000000000000000000000000000000000000000000000001";
const testState = "state-12345678901234567890123456789012";
const testRequestId = "request-123456789012345678901234567890";

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("loopback login", () => {
  it("constructs the wallet key auth URL without local private key material", () => {
    const request = defaultKeyPermissions(new Date("2026-05-07T00:00:00.000Z"));
    const permissions = encodePermissions({
      ...request,
      permissions: {
        ...request.permissions,
        calls: [
          {
            to: "0x3333333333333333333333333333333333333333",
            signature: "transfer(address,uint256)",
          },
        ],
      },
    });
    const url = new URL(
      buildCliAuthUrl({
        walletUrl: "https://wallet.example/base",
        accessAddress: "0x1111111111111111111111111111111111111111",
        permissions,
        redirectUri: "http://127.0.0.1:49152/callback",
        state: testState,
        requestId: testRequestId,
        network: "mainnet",
        clientName: "mega-cli",
      }),
    );

    expect(url.origin).toBe("https://wallet.example");
    expect(url.pathname).toBe("/cli-auth/loopback");
    expect(url.searchParams.get("accessAddress")).toBe(
      "0x1111111111111111111111111111111111111111",
    );
    expect(url.searchParams.get("redirectUri")).toBe(
      "http://127.0.0.1:49152/callback",
    );
    expect(url.searchParams.get("state")).toBe(testState);
    expect(url.searchParams.get("requestId")).toBe(testRequestId);
    expect(url.searchParams.get("network")).toBe("mainnet");
    expect(url.searchParams.get("clientName")).toBe("mega-cli");
    expect(url.toString()).not.toContain(testPrivateKey);

    const decodedPermissions = JSON.parse(
      Buffer.from(url.searchParams.get("permissions")!, "base64url").toString(
        "utf8",
      ),
    ) as ReturnType<typeof defaultKeyPermissions>;
    expect(decodedPermissions.expiry).toBe(1_778_716_800);
    expect(decodedPermissions.feeToken).toEqual({
      limit: "1",
      symbol: "USDM",
    });
    expect(decodedPermissions).not.toHaveProperty("maxFeesUSD");
    expect(decodedPermissions.permissions).toEqual({
      calls: [
        {
          to: "0x3333333333333333333333333333333333333333",
          signature: "transfer(address,uint256)",
        },
      ],
      spend: [
        {
          limit: "101000000000000000000",
          period: "week",
          token: "0xfafddbb3fc7688494971a79cc65dca3ef82079e7",
        },
      ],
    });
  });

  it("constructs the account login URL without delegated key parameters", () => {
    const url = new URL(
      buildCliLoginUrl({
        walletUrl: "https://wallet.example/base",
        redirectUri: "http://127.0.0.1:49152/callback",
        state: testState,
        requestId: testRequestId,
        network: "mainnet",
        clientName: "mega-cli",
      }),
    );

    expect(url.origin).toBe("https://wallet.example");
    expect(url.pathname).toBe("/cli-auth/loopback");
    expect(url.searchParams.get("operation")).toBe("login");
    expect(url.searchParams.get("redirectUri")).toBe(
      "http://127.0.0.1:49152/callback",
    );
    expect(url.searchParams.get("state")).toBe(testState);
    expect(url.searchParams.get("requestId")).toBe(testRequestId);
    expect(url.searchParams.get("network")).toBe("mainnet");
    expect(url.searchParams.get("clientName")).toBe("mega-cli");
    expect(url.searchParams.has("accessAddress")).toBe(false);
    expect(url.searchParams.has("permissions")).toBe(false);
    expect(url.toString()).not.toContain(testPrivateKey);
  });

  it("derives Ethereum secp256k1 addresses using Keccak-256", () => {
    expect(keccak256(Buffer.alloc(0)).toString("hex")).toBe(
      "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
    );
    expect(deriveDelegatedKeyPair(testPrivateKey).accessAddress).toBe(
      "0x7e5f4552091a69125d5dfcb7b8c2659029395bdf",
    );
  });

  it("left-pads generated secp256k1 private keys to 32 bytes", () => {
    const ecdhPrototype = Object.getPrototypeOf(createECDH("secp256k1")) as {
      getPrivateKey: () => Buffer;
    };
    const getPrivateKey = vi
      .spyOn(ecdhPrototype, "getPrivateKey")
      .mockReturnValue(Buffer.alloc(31, 1));
    const privateKey = `0x00${"01".repeat(31)}` as const;

    try {
      expect(generateDelegatedKeyPair()).toEqual(
        deriveDelegatedKeyPair(privateKey),
      );
    } finally {
      getPrivateKey.mockRestore();
    }
  });

  it("returns an account profile only after approved state validation", async () => {
    const env = await tempEnv();
    let callbackUrl: URL | undefined;

    const result = await runLoopbackLogin({
      network: "mainnet",
      state: testState,
      walletUrl: "https://wallet.example",
      relayUrl: "https://relay.example",
      env,
      now: new Date("2026-05-07T00:00:00.000Z"),
      timeoutMs: 1_000,
      openBrowser: async (authUrl) => {
        const url = new URL(authUrl);
        expect(url.toString()).not.toContain(testPrivateKey);
        expect(url.searchParams.has("accessAddress")).toBe(false);
        expect(url.searchParams.has("permissions")).toBe(false);
        await expect(
          postLoopbackValidation(url, { operation: "login" }),
        ).resolves.toMatchObject({
          status: 200,
          body: { status: "ok" },
        });
        await expect(
          postLoopbackValidation(url, {
            operation: "login",
            overrides: { state: "wrong-state-12345678901234567890" },
          }),
        ).resolves.toMatchObject({
          status: 400,
          body: { error: "CLI request proof mismatch" },
        });
        await expect(
          postLoopbackValidation(url, {
            operation: "login",
            origin: "https://evil.example",
          }),
        ).resolves.toMatchObject({
          status: 403,
          body: { error: "CLI validation origin is not allowed" },
        });
        callbackUrl = buildLoginCallbackUrl(
          url.searchParams.get("redirectUri") as LoopbackRedirectUri,
          {
            state: url.searchParams.get("state")!,
            status: "approved",
            accountAddress: "0x1111111111111111111111111111111111111111",
          },
        );

        const response = await fetch(callbackUrl);
        expect(response.status).toBe(200);
        await expect(response.text()).resolves.toContain(
          "Wallet login successful. You can close this browser window.",
        );
      },
    });

    expect(result.profile.activeKeyId).toBeUndefined();
    expect(result.profile.keys).toEqual([]);
    await expect(profileExists("mainnet", env)).resolves.toBe(false);
    await expect(fetch(callbackUrl!)).rejects.toThrow();
  });

  it("defaults mainnet login to the production wallet UI and canonical relay", async () => {
    const env = await tempEnv();
    const chainConfig = getChainConfig("mainnet");

    const result = await runLoopbackLogin({
      network: "mainnet",
      state: testState,
      env,
      now: new Date("2026-05-07T00:00:00.000Z"),
      timeoutMs: 1_000,
      openBrowser: async (authUrl) => {
        const url = new URL(authUrl);
        expect(url.origin).toBe(chainConfig.walletUrl);

        const response = await fetch(
          buildLoginCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: url.searchParams.get("state")!,
              status: "approved",
              accountAddress: "0x1111111111111111111111111111111111111111",
            },
          ),
        );
        expect(response.status).toBe(200);
      },
    });

    expect(result.profile.walletUrl).toBe(chainConfig.walletUrl);
    expect(result.profile.relayUrl).toBe(chainConfig.relayUrl);
    await expect(profileExists("mainnet", env)).resolves.toBe(false);
  });

  it("rejects state mismatch without writing a profile", async () => {
    const env = await tempEnv();

    await expect(
      runLoopbackLogin({
        network: "mainnet",
        state: testState,
        env,
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const callbackUrl = buildLoginCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: "wrong-state-12345678901234567890",
              status: "approved",
              accountAddress: "0x1111111111111111111111111111111111111111",
            },
          );

          const response = await fetch(callbackUrl);
          expect(response.status).toBe(400);
        },
      }),
    ).rejects.toThrow("callback state mismatch");

    await expect(profileExists("mainnet", env)).resolves.toBe(false);
  });

  it("rejects key authorization access address mismatch", async () => {
    const keyPair = deriveDelegatedKeyPair(testPrivateKey);

    await expect(
      authorizeLoopbackKey({
        network: "mainnet",
        privateKey: testPrivateKey,
        state: testState,
        permissionRequest: {
          ...defaultKeyPermissions(),
          permissions: {
            ...defaultKeyPermissions().permissions,
            calls: [
              {
                to: "0x3333333333333333333333333333333333333333",
                signature: "transfer(address,uint256)",
              },
            ],
          },
        },
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          await expect(
            postLoopbackValidation(url, { operation: "grant" }),
          ).resolves.toMatchObject({
            status: 200,
            body: { status: "ok" },
          });
          await expect(
            postLoopbackValidation(url, {
              operation: "grant",
              overrides: { permissions: "tampered" },
            }),
          ).resolves.toMatchObject({
            status: 400,
            body: { error: "CLI request proof mismatch" },
          });
          const callbackUrl = buildCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: testState,
              status: "approved",
              accountAddress: "0x1111111111111111111111111111111111111111",
              accessAddress: "0x2222222222222222222222222222222222222222",
              authorizedKey: makeAuthorizedKey(keyPair.publicKey),
            },
          );

          const response = await fetch(callbackUrl);
          expect(response.status).toBe(400);
        },
      }),
    ).rejects.toThrow("callback access address mismatch");
  });

  it("maps cancellation to a clear login failure", async () => {
    const env = await tempEnv();

    await expect(
      runLoopbackLogin({
        network: "mainnet",
        state: testState,
        env,
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const callbackUrl = buildLoginCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: testState,
              status: "cancelled",
            },
          );

          const response = await fetch(callbackUrl);
          expect(response.status).toBe(200);
          await expect(response.text()).resolves.toContain(
            "Wallet login cancelled. You can close this browser window.",
          );
        },
      }),
    ).rejects.toThrow("wallet login was cancelled");

    await expect(profileExists("mainnet", env)).resolves.toBe(false);
  });

  it("surfaces an actionable wallet reason on cancelled login", async () => {
    const env = await tempEnv();

    await expect(
      runLoopbackLogin({
        network: "mainnet",
        state: testState,
        env,
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const callbackUrl = buildLoginCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: testState,
              status: "cancelled",
              error:
                "\u001b[31mSwitch to the wallet account\u001b[0m\n\tconnected to this CLI.\u202e",
            },
          );

          const response = await fetch(callbackUrl);
          expect(response.status).toBe(200);
        },
      }),
    ).rejects.toThrow(
      "wallet login was cancelled: Switch to the wallet account connected to this CLI.",
    );

    await expect(profileExists("mainnet", env)).resolves.toBe(false);
  });

  it("surfaces an actionable wallet reason on cancelled key authorization", async () => {
    await expect(
      authorizeLoopbackKey({
        network: "mainnet",
        privateKey: testPrivateKey,
        state: testState,
        permissionRequest: {
          ...defaultKeyPermissions(),
          permissions: {
            ...defaultKeyPermissions().permissions,
            calls: [
              {
                to: "0x3333333333333333333333333333333333333333",
                signature: "transfer(address,uint256)",
              },
            ],
          },
        },
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const callbackUrl = buildCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: testState,
              status: "cancelled",
              error: "Selected fee token is unavailable in this wallet.",
            },
          );

          const response = await fetch(callbackUrl);
          expect(response.status).toBe(200);
        },
      }),
    ).rejects.toThrow(
      "wallet authorization was cancelled: Selected fee token is unavailable in this wallet.",
    );
  });

  it("keeps key authorization cancellation without a reason generic", async () => {
    await expect(
      authorizeLoopbackKey({
        network: "mainnet",
        privateKey: testPrivateKey,
        state: testState,
        permissionRequest: {
          ...defaultKeyPermissions(),
          permissions: {
            ...defaultKeyPermissions().permissions,
            calls: [
              {
                to: "0x3333333333333333333333333333333333333333",
                signature: "transfer(address,uint256)",
              },
            ],
          },
        },
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const response = await fetch(
            buildCallbackUrl(
              url.searchParams.get("redirectUri") as LoopbackRedirectUri,
              { state: testState, status: "cancelled" },
            ),
          );
          expect(response.status).toBe(200);
        },
      }),
    ).rejects.toThrow(/^wallet authorization was cancelled$/);
  });

  it("surfaces an actionable wallet reason on cancelled key revocation", async () => {
    await expect(
      runLoopbackRevoke({
        network: "mainnet",
        accountAddress: "0x1111111111111111111111111111111111111111",
        accessAddress: "0x2222222222222222222222222222222222222222",
        state: testState,
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const callbackUrl = buildLoginCallbackUrl(
            url.searchParams.get("redirectUri") as LoopbackRedirectUri,
            {
              state: testState,
              status: "cancelled",
              error: "Add the selected fee token before revoking this key.",
            },
          );

          const response = await fetch(callbackUrl);
          expect(response.status).toBe(200);
        },
      }),
    ).rejects.toThrow(
      "wallet key revocation was cancelled: Add the selected fee token before revoking this key.",
    );
  });

  it("keeps key revocation cancellation without a reason generic", async () => {
    await expect(
      runLoopbackRevoke({
        network: "mainnet",
        accountAddress: "0x1111111111111111111111111111111111111111",
        accessAddress: "0x2222222222222222222222222222222222222222",
        state: testState,
        timeoutMs: 1_000,
        openBrowser: async (authUrl) => {
          const url = new URL(authUrl);
          const response = await fetch(
            buildLoginCallbackUrl(
              url.searchParams.get("redirectUri") as LoopbackRedirectUri,
              { state: testState, status: "cancelled" },
            ),
          );
          expect(response.status).toBe(200);
        },
      }),
    ).rejects.toThrow(/^wallet key revocation was cancelled$/);
  });

  it("times out clearly when no callback arrives", async () => {
    const env = await tempEnv();

    await expect(
      runLoopbackLogin({
        network: "mainnet",
        state: testState,
        env,
        timeoutMs: 20,
        openBrowser: () => undefined,
      }),
    ).rejects.toThrow("wallet login timed out after 20ms");

    await expect(profileExists("mainnet", env)).resolves.toBe(false);
  });

  it("parses allow-call entries into the encoded permission request", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.calls).toEqual([
      {
        to: "0x3333333333333333333333333333333333333333",
        signature: "transfer(address,uint256)",
      },
    ]);
    expect(
      JSON.parse(
        Buffer.from(encodePermissions(permissions), "base64url").toString(
          "utf8",
        ),
      ),
    ).toEqual(permissions);
  });

  it("prefers known plaintext signatures over raw selectors in permission requests", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      allowCalls: [
        "0x3333333333333333333333333333333333333333:0x095ea7b3",
        "0x4444444444444444444444444444444444444444:0x617ba037",
        "0x4444444444444444444444444444444444444444:0x69328dec",
      ],
    });

    expect(permissions.permissions.calls).toEqual([
      {
        to: "0x3333333333333333333333333333333333333333",
        signature: "approve(address,uint256)",
      },
      {
        to: "0x4444444444444444444444444444444444444444",
        signature: "supply(address,uint256,address,uint16)",
      },
      {
        to: "0x4444444444444444444444444444444444444444",
        signature: "withdraw(address,uint256,address)",
      },
    ]);
  });

  it("allows the native ETH no-calldata transfer selector", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      spendLimits: ["0x0000000000000000000000000000000000000000:0.1:week"],
      allowCalls: ["0x3333333333333333333333333333333333333333:0xe0e0e0e0"],
    });

    expect(permissions.permissions.calls).toEqual([
      {
        to: "0x3333333333333333333333333333333333333333",
        signature: "0xe0e0e0e0",
      },
    ]);
  });

  it.each([
    [
      "reserved wildcard address",
      "0x3232323232323232323232323232323232323232:transfer(address,uint256)",
      "allow-call target cannot use reserved wildcard address",
    ],
    [
      "reserved wildcard selector",
      "0x3333333333333333333333333333333333333333:0x32323232",
      "allow-call signature cannot use reserved wildcard selector",
    ],
  ])(
    "rejects allow-call entries with %s",
    async (_label, allowCall, message) => {
      await expect(
        resolveKeyPermissions({
          now: new Date("2026-05-07T00:00:00.000Z"),
          allowCalls: [allowCall],
        }),
      ).rejects.toThrow(message);
    },
  );

  it("rejects allow-call entries with invalid signature formats", async () => {
    await expect(
      resolveKeyPermissions({
        now: new Date("2026-05-07T00:00:00.000Z"),
        allowCalls: ["0x3333333333333333333333333333333333333333:*"],
      }),
    ).rejects.toThrow(
      "allow-call signature must be a function signature or 4-byte selector",
    );
  });

  it("includes a requested fee token in revoke auth URLs", () => {
    const url = new URL(
      buildCliRevokeUrl({
        walletUrl: "https://wallet.example/base",
        accessAddress: "0x1111111111111111111111111111111111111111",
        feeToken: "USDm",
        redirectUri: "http://127.0.0.1:49152/callback",
        state: testState,
        requestId: testRequestId,
        network: "mainnet",
        clientName: "mega-cli",
      }),
    );

    expect(url.pathname).toBe("/cli-auth/revoke");
    expect(url.searchParams.get("feeToken")).toBe("USDm");
  });

  it("adds default fee capacity to matching spend requests", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      spendLimits: ["0xfafddbb3fc7688494971a79cc65dca3ef82079e7:12.5:week"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "13500000000000000000",
        period: "week",
        token: "0xfafddbb3fc7688494971a79cc65dca3ef82079e7",
      },
    ]);
    expect(permissions.feeToken).toEqual({ limit: "1", symbol: "USDM" });
    expect(permissions.permissions.calls).toEqual([
      {
        to: "0x3333333333333333333333333333333333333333",
        signature: "transfer(address,uint256)",
      },
    ]);
  });

  it("adds explicit fee-token spend when the fee token is not already requested", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "USDT0",
      feeLimit: "0.25",
      spendLimits: ["0xfafddbb3fc7688494971a79cc65dca3ef82079e7:12.5:week"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.feeToken).toEqual({
      limit: "0.25",
      symbol: "USDT0",
    });
    expect(permissions).not.toHaveProperty("maxFeesUSD");
    expect(permissions.permissions.spend).toEqual([
      {
        limit: "12500000000000000000",
        period: "week",
        token: "0xfafddbb3fc7688494971a79cc65dca3ef82079e7",
      },
      {
        limit: "250000",
        period: "week",
        token: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
      },
    ]);
  });

  it("creates only fee-token spend when create-key only overrides fees", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "USDT0",
      feeLimit: "0.05",
      allowCalls: [
        "0x3333333333333333333333333333333333333333:withdraw(address,uint256,address)",
      ],
    });

    expect(permissions.feeToken).toEqual({
      limit: "0.05",
      symbol: "USDT0",
    });
    expect(permissions).not.toHaveProperty("maxFeesUSD");
    expect(permissions.permissions.spend).toEqual([
      {
        limit: "50000",
        period: "week",
        token: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
      },
    ]);
  });

  it("supports MEGA as a mainnet fee token", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "MEGA",
      feeLimit: "2.5",
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.feeToken).toEqual({
      limit: "2.5",
      symbol: "MEGA",
    });
    expect(permissions.permissions.spend).toEqual([
      {
        limit: "2500000000000000000",
        period: "week",
        token: "0x28b7e77f82b25b95953825f1e3ea0e36c1c29861",
      },
    ]);
  });

  it("defaults omitted native fee limits to about one dollar of ETH", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "ETH",
      spendLimits: ["0x0000000000000000000000000000000000000000:0.00005:week"],
      allowCalls: ["0x3333333333333333333333333333333333333333:0xe0e0e0e0"],
    });

    expect(permissions.feeToken).toEqual({
      limit: "0.0005",
      symbol: "ETH",
    });
    expect(permissions.permissions.spend).toEqual([
      {
        limit: "550000000000000",
        period: "week",
      },
    ]);
  });

  it("defaults omitted MEGA fee limits to about one dollar of MEGA", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "MEGA",
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.feeToken).toEqual({
      limit: "20",
      symbol: "MEGA",
    });
    expect(permissions.permissions.spend).toEqual([
      {
        limit: "20000000000000000000",
        period: "week",
        token: "0x28b7e77f82b25b95953825f1e3ea0e36c1c29861",
      },
    ]);
  });

  it("merges fee-token spend into an existing matching token period", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "USDT0",
      feeLimit: "0.05",
      spendLimits: ["0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb:0.25:day"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "300000",
        period: "day",
        token: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
      },
    ]);
    expect(permissions.feeToken).toEqual({
      limit: "0.05",
      symbol: "USDT0",
    });
  });

  it("applies custom spend token and period shorthand", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeLimit: "0",
      spendLimits: ["0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb:0.25:day"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "250000",
        period: "day",
        token: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
      },
    ]);
  });

  it("canonicalizes zero-address spend limits to wallet UI native ETH spend", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeLimit: "0",
      spendLimits: ["0x0000000000000000000000000000000000000000:0.001:week"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "1000000000000000",
        period: "week",
      },
    ]);
  });

  it("merges native fee-token spend into zero-address native spend rows", async () => {
    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeToken: "ETH",
      feeLimit: "0.002",
      spendLimits: ["0x0000000000000000000000000000000000000000:0.001:week"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "3000000000000000",
        period: "week",
      },
    ]);
    expect(permissions.feeToken).toEqual({
      limit: "0.002",
      symbol: "ETH",
    });
  });

  it("infers custom spend token decimals from ERC20 metadata", async () => {
    const token = "0x7777777777777777777777777777777777777777";
    const tokenMetadataClient: EthCallClient = {
      async call(request) {
        if (request.data === "0x313ce567") {
          return encodeFunctionResult({
            abi: erc20DecimalsAbi,
            functionName: "decimals",
            result: 6,
          });
        }
        if (request.data === "0x95d89b41") {
          return encodeFunctionResult({
            abi: erc20SymbolAbi,
            functionName: "symbol",
            result: "TOKEN",
          });
        }
        throw new Error(`unexpected call ${request.data}`);
      },
    };

    const permissions = await resolveKeyPermissions({
      now: new Date("2026-05-07T00:00:00.000Z"),
      feeLimit: "0",
      spendLimits: [`${token}:1.5:month`],
      tokenMetadataClient,
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "1500000",
        period: "month",
        token,
      },
    ]);
  });

  it("merges custom permission file feeToken into explicit spend rows", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
    tempDirs.push(dir);
    const permissionsFile = join(dir, "permissions.json");
    await writeFile(
      permissionsFile,
      JSON.stringify({
        expiry: 1_800_000_000,
        feeToken: {
          limit: "0.001",
          symbol: "USDM",
        },
        permissions: {
          calls: [
            {
              to: "0x3333333333333333333333333333333333333333",
              signature: "transfer(address,uint256)",
            },
          ],
          spend: [
            {
              limit: "1000000000000000000",
              period: "week",
              token: "0xFaFdDBB3fC7688494971A79cC65DCA3ef82079E7",
            },
          ],
        },
      }),
      "utf8",
    );

    const permissions = await resolveKeyPermissions({ permissionsFile });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "1001000000000000000",
        period: "week",
        token: "0xfafddbb3fc7688494971a79cc65dca3ef82079e7",
      },
    ]);
    expect(permissions.feeToken).toEqual({
      limit: "0.001",
      symbol: "USDM",
    });
  });

  it.each([
    [
      "maxFeesUSD",
      { maxFeesUSD: 1 },
      "permissions maxFeesUSD is not supported",
    ],
  ])(
    "rejects custom permission files with unsupported %s metadata",
    async (_label, extra, message) => {
      const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
      tempDirs.push(dir);
      const permissionsFile = join(dir, "permissions.json");
      await writeFile(
        permissionsFile,
        JSON.stringify({
          expiry: 1_800_000_000,
          ...extra,
          permissions: {
            calls: [
              {
                to: "0x3333333333333333333333333333333333333333",
                signature: "transfer(address,uint256)",
              },
            ],
            spend: [],
          },
        }),
        "utf8",
      );

      await expect(resolveKeyPermissions({ permissionsFile })).rejects.toThrow(
        message,
      );
    },
  );

  it("adds custom permission file feeToken spend when no matching spend exists", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
    tempDirs.push(dir);
    const permissionsFile = join(dir, "permissions.json");
    await writeFile(
      permissionsFile,
      JSON.stringify({
        expiry: 1_800_000_000,
        feeToken: {
          limit: "0.05",
          symbol: "USDT0",
        },
        permissions: {
          calls: [
            {
              to: "0x3333333333333333333333333333333333333333",
              signature: "transfer(address,uint256)",
            },
          ],
          spend: [],
        },
      }),
      "utf8",
    );

    const permissions = await resolveKeyPermissions({ permissionsFile });

    expect(permissions.feeToken).toEqual({
      limit: "0.05",
      symbol: "USDT0",
    });
    expect(permissions.permissions.spend).toEqual([
      {
        limit: "50000",
        period: "week",
        token: "0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb",
      },
    ]);
  });

  it("rejects custom permission files without feeToken metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
    tempDirs.push(dir);
    const permissionsFile = join(dir, "permissions.json");
    await writeFile(
      permissionsFile,
      JSON.stringify({
        expiry: 1_800_000_000,
        permissions: {
          calls: [
            {
              to: "0x3333333333333333333333333333333333333333",
              signature: "transfer(address,uint256)",
            },
          ],
          spend: [],
        },
      }),
      "utf8",
    );

    await expect(resolveKeyPermissions({ permissionsFile })).rejects.toThrow(
      "permissions feeToken is required",
    );
  });

  it("rejects default create-key permissions without an explicit call scope", async () => {
    await expect(
      resolveKeyPermissions({
        now: new Date("2026-05-07T00:00:00.000Z"),
        spendLimits: ["0xfafddbb3fc7688494971a79cc65dca3ef82079e7:12.5:week"],
      }),
    ).rejects.toThrow("Use create-key --allow-call");
  });

  it("rejects custom permission files with empty call permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
    tempDirs.push(dir);
    const permissionsFile = join(dir, "permissions.json");
    await writeFile(
      permissionsFile,
      JSON.stringify({
        expiry: 1_800_000_000,
        feeToken: {
          limit: "1",
          symbol: "USDM",
        },
        permissions: {
          calls: [],
          spend: [
            {
              limit: "1000000000000000",
              period: "week",
            },
          ],
        },
      }),
      "utf8",
    );

    await expect(resolveKeyPermissions({ permissionsFile })).rejects.toThrow(
      "permissions.calls must be present and include at least one explicit call",
    );
  });

  it("rejects custom permission files with omitted call permissions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
    tempDirs.push(dir);
    const permissionsFile = join(dir, "permissions.json");
    await writeFile(
      permissionsFile,
      JSON.stringify({
        expiry: 1_800_000_000,
        feeToken: {
          limit: "1",
          symbol: "USDM",
        },
        permissions: {
          spend: [
            {
              limit: "1000000000000000",
              period: "week",
            },
          ],
        },
      }),
      "utf8",
    );

    await expect(resolveKeyPermissions({ permissionsFile })).rejects.toThrow(
      "permissions.calls must be present and be an array",
    );
  });

  it.each([
    ["broad", {}],
    ["target-only", { to: "0x3333333333333333333333333333333333333333" }],
    ["signature-only", { signature: "transfer(address,uint256)" }],
  ])(
    "rejects custom permission files with %s call permissions",
    async (_label, call) => {
      const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
      tempDirs.push(dir);
      const permissionsFile = join(dir, "permissions.json");
      await writeFile(
        permissionsFile,
        JSON.stringify({
          expiry: 1_800_000_000,
          feeToken: {
            limit: "1",
            symbol: "USDM",
          },
          permissions: {
            calls: [call],
            spend: [
              {
                limit: "1000000000000000",
                period: "week",
              },
            ],
          },
        }),
        "utf8",
      );

      await expect(resolveKeyPermissions({ permissionsFile })).rejects.toThrow(
        "each permissions.calls entry must include both to and signature",
      );
    },
  );

  it.each([
    [
      "reserved wildcard address",
      {
        to: "0x3232323232323232323232323232323232323232",
        signature: "transfer(address,uint256)",
      },
      "call permission target cannot use reserved wildcard address",
    ],
    [
      "reserved wildcard selector",
      {
        to: "0x3333333333333333333333333333333333333333",
        signature: "0x32323232",
      },
      "call permission signature cannot use reserved wildcard selector",
    ],
  ])(
    "rejects custom permission files with %s",
    async (_label, call, message) => {
      const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-permissions-"));
      tempDirs.push(dir);
      const permissionsFile = join(dir, "permissions.json");
      await writeFile(
        permissionsFile,
        JSON.stringify({
          expiry: 1_800_000_000,
          feeToken: {
            limit: "1",
            symbol: "USDM",
          },
          permissions: {
            calls: [call],
            spend: [],
          },
        }),
        "utf8",
      );

      await expect(resolveKeyPermissions({ permissionsFile })).rejects.toThrow(
        message,
      );
    },
  );

  it("uses the testnet USDM token for testnet default permissions", async () => {
    const permissions = await resolveKeyPermissions({
      network: "testnet",
      now: new Date("2026-05-07T00:00:00.000Z"),
      spendLimits: ["0x15e9f2b0a747ac05c7446559306687085d161e5c:12.5:week"],
      allowCalls: [
        "0x3333333333333333333333333333333333333333:transfer(address,uint256)",
      ],
    });

    expect(permissions.permissions.spend).toEqual([
      {
        limit: "13500000000000000000",
        period: "week",
        token: "0x15e9f2b0a747ac05c7446559306687085d161e5c",
      },
    ]);
    expect(permissions.feeToken).toEqual({ limit: "1", symbol: "USDM" });
    expect(permissions.permissions.calls).toEqual([
      {
        to: "0x3333333333333333333333333333333333333333",
        signature: "transfer(address,uint256)",
      },
    ]);
  });
});

async function tempEnv(): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(join(tmpdir(), "mega-wallet-cli-loopback-"));
  tempDirs.push(dir);

  return { MEGA_WALLET_CLI_CONFIG_DIR: dir };
}

async function postLoopbackValidation(
  authUrl: URL,
  options: {
    operation: "login" | "grant" | "revoke";
    origin?: string;
    overrides?: Record<string, string>;
  },
): Promise<{ status: number; body: unknown }> {
  const redirectUri = authUrl.searchParams.get("redirectUri");
  if (!redirectUri) {
    throw new Error("missing redirectUri");
  }

  const validationUrl = new URL("/cli-auth/validate", redirectUri);
  const body: Record<string, string> = {
    operation: options.operation,
    requestId: authUrl.searchParams.get("requestId") ?? "",
    state: authUrl.searchParams.get("state") ?? "",
    redirectUri,
    network: authUrl.searchParams.get("network") ?? "",
    clientName: authUrl.searchParams.get("clientName") ?? "",
  };

  if (options.operation === "grant" || options.operation === "revoke") {
    body.accessAddress = authUrl.searchParams.get("accessAddress") ?? "";
  }
  if (options.operation === "grant") {
    body.permissions = authUrl.searchParams.get("permissions") ?? "";
  }
  if (options.operation === "revoke" && authUrl.searchParams.has("feeToken")) {
    body.feeToken = authUrl.searchParams.get("feeToken") ?? "";
  }
  Object.assign(body, options.overrides);

  const response = await fetch(validationUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: options.origin ?? authUrl.origin,
    },
    body: JSON.stringify(body),
  });

  return {
    status: response.status,
    body: await response.json(),
  };
}

function buildCallbackUrl(
  redirectUri: LoopbackRedirectUri,
  result:
    | {
        state: string;
        status: "approved";
        accountAddress: `0x${string}`;
        accessAddress: `0x${string}`;
        authorizedKey: AuthorizedKey;
        grantTxHash?: `0x${string}`;
      }
    | {
        state: string;
        status: "cancelled" | "error";
        error?: string;
      },
): URL {
  const url = new URL(redirectUri);
  url.searchParams.set("state", result.state);
  url.searchParams.set("status", result.status);

  if (result.status === "approved") {
    url.searchParams.set("accountAddress", result.accountAddress);
    url.searchParams.set("accessAddress", result.accessAddress);
    url.searchParams.set(
      "authorizedKey",
      Buffer.from(JSON.stringify(result.authorizedKey), "utf8").toString(
        "base64url",
      ),
    );
    if (result.grantTxHash) {
      url.searchParams.set("grantTxHash", result.grantTxHash);
    }
  } else if (result.error) {
    url.searchParams.set("error", result.error);
  }

  return url;
}

function buildLoginCallbackUrl(
  redirectUri: LoopbackRedirectUri,
  result:
    | {
        state: string;
        status: "approved";
        accountAddress: `0x${string}`;
      }
    | {
        state: string;
        status: "cancelled" | "error";
        error?: string;
      },
): URL {
  const url = new URL(redirectUri);
  url.searchParams.set("state", result.state);
  url.searchParams.set("status", result.status);

  if (result.status === "approved") {
    url.searchParams.set("accountAddress", result.accountAddress);
  } else if (result.error) {
    url.searchParams.set("error", result.error);
  }

  return url;
}

function makeAuthorizedKey(publicKey: `0x${string}`): AuthorizedKey {
  return {
    type: "secp256k1",
    role: "session",
    publicKey,
    expiry: 1_800_000_000,
    feeToken: {
      limit: "1000000000000000",
      symbol: "ETH",
    },
    permissions: {
      calls: [
        {
          to: "0x3333333333333333333333333333333333333333",
          signature: "transfer(address,uint256)",
        },
      ],
      spend: [
        {
          limit: "100000000000000000",
          period: "day",
        },
      ],
    },
  };
}
