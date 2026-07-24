import {
  access,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { inflateSync } from "node:zlib";

import { encode } from "uqr";
import { afterEach, describe, expect, it } from "vitest";

import { renderQrPng, writeQrPng } from "./qrPng.js";

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const deviceVerificationUrl =
  "https://account.megaeth.com/cli-auth/device?code=ABCD-EFGH";
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("PNG QR rendering", () => {
  it("writes a valid PNG signature, chunk order, and CRCs", () => {
    const png = renderQrPng(deviceVerificationUrl);

    expect(png.subarray(0, pngSignature.length)).toEqual(pngSignature);

    const chunks = parsePngChunks(png);
    expect(chunks.map((chunk) => chunk.type)).toEqual(["IHDR", "IDAT", "IEND"]);

    for (const chunk of chunks) {
      expect(chunk.crc).toBe(
        crc32(Buffer.concat([Buffer.from(chunk.type, "ascii"), chunk.data])),
      );
    }

    const header = chunks[0]!;
    expect(header.data).toHaveLength(13);
    expect(header.data.readUInt32BE(0)).toBe(header.data.readUInt32BE(4));
    expect([...header.data.subarray(8)]).toEqual([8, 0, 0, 0, 0]);
    expect(chunks.at(-1)!.data).toHaveLength(0);
  });

  it("preserves the encoded matrix and four-module quiet zone", () => {
    const png = renderQrPng(deviceVerificationUrl);
    const chunks = parsePngChunks(png);
    const header = chunks.find((chunk) => chunk.type === "IHDR")!;
    const compressed = Buffer.concat(
      chunks
        .filter((chunk) => chunk.type === "IDAT")
        .map((chunk) => chunk.data),
    );
    const pixels = inflateSync(compressed);
    const side = header.data.readUInt32BE(0);
    const qr = encode(deviceVerificationUrl, {
      boostEcc: true,
      border: 4,
      ecc: "M",
    });
    const modulePixels = side / qr.size;

    expect(header.data.readUInt32BE(4)).toBe(side);
    expect(modulePixels).toBe(8);
    expect(pixels).toHaveLength((side + 1) * side);

    const expectedPixels = Buffer.alloc(pixels.length);
    for (let pixelY = 0; pixelY < side; pixelY += 1) {
      const rowStart = pixelY * (side + 1);
      expectedPixels[rowStart] = 0;

      for (let pixelX = 0; pixelX < side; pixelX += 1) {
        const moduleY = Math.floor(pixelY / modulePixels);
        const moduleX = Math.floor(pixelX / modulePixels);
        expectedPixels[rowStart + 1 + pixelX] = qr.data[moduleY]![moduleX]
          ? 0
          : 255;
      }
    }

    expect(pixels).toEqual(expectedPixels);

    const quietZonePixels = 4 * modulePixels;
    let quietZoneIsWhite = true;
    for (let pixelY = 0; pixelY < side; pixelY += 1) {
      for (let pixelX = 0; pixelX < side; pixelX += 1) {
        const isQuietZone =
          pixelX < quietZonePixels ||
          pixelX >= side - quietZonePixels ||
          pixelY < quietZonePixels ||
          pixelY >= side - quietZonePixels;
        if (isQuietZone && pixels[pixelY * (side + 1) + 1 + pixelX] !== 255) {
          quietZoneIsWhite = false;
        }
      }
    }
    expect(quietZoneIsWhite).toBe(true);
  });

  it("is deterministic and changes when the encoded value changes", () => {
    const first = renderQrPng(deviceVerificationUrl);
    const second = renderQrPng(deviceVerificationUrl);
    const different = renderQrPng(
      "https://account.megaeth.com/cli-auth/device?code=WXYZ-1234",
    );

    expect(second).toEqual(first);
    expect(different).not.toEqual(first);
  });
});

describe("PNG QR file output", () => {
  it.skipIf(process.platform === "win32")(
    "creates the output file with owner-only permissions",
    async () => {
      const dir = await tempDir();
      const outputPath = join(dir, "device-auth.png");

      writeQrPng(deviceVerificationUrl, outputPath);

      expect((await stat(outputPath)).mode & 0o777).toBe(0o600);
      expect(await readFile(outputPath)).toEqual(
        renderQrPng(deviceVerificationUrl),
      );
    },
  );

  it("uses exclusive creation and preserves an existing file", async () => {
    const dir = await tempDir();
    const outputPath = join(dir, "existing.png");
    const sentinel = Buffer.from("existing file must not be replaced");
    await writeFile(outputPath, sentinel);

    let thrown: unknown;
    try {
      writeQrPng(deviceVerificationUrl, outputPath);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toMatchObject({ code: "EEXIST" });
    expect(await readFile(outputPath)).toEqual(sentinel);
  });

  it("returns an absolute path for a relative output path", async () => {
    const dir = await tempDir();
    const absoluteOutputPath = join(dir, "relative-output.png");
    const relativeOutputPath = relative(process.cwd(), absoluteOutputPath);

    expect(isAbsolute(relativeOutputPath)).toBe(false);

    const returnedPath = writeQrPng(deviceVerificationUrl, relativeOutputPath);

    expect(isAbsolute(returnedPath)).toBe(true);
    expect(returnedPath).toBe(resolve(relativeOutputPath));
    expect(await readFile(returnedPath)).toEqual(
      renderQrPng(deviceVerificationUrl),
    );
  });

  it("does not leave a partial file when QR rendering fails", async () => {
    const dir = await tempDir();
    const outputPath = join(dir, "too-large.png");

    expect(() => writeQrPng("x".repeat(3_000), outputPath)).toThrow();
    await expect(access(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

type PngChunk = {
  crc: number;
  data: Buffer;
  type: string;
};

function parsePngChunks(png: Buffer): PngChunk[] {
  if (!png.subarray(0, pngSignature.length).equals(pngSignature)) {
    throw new Error("invalid PNG signature");
  }

  const chunks: PngChunk[] = [];
  let offset = pngSignature.length;
  while (offset < png.length) {
    if (offset + 12 > png.length) {
      throw new Error("truncated PNG chunk");
    }

    const length = png.readUInt32BE(offset);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    const chunkEnd = dataEnd + 4;
    if (chunkEnd > png.length) {
      throw new Error("PNG chunk exceeds the input length");
    }

    chunks.push({
      crc: png.readUInt32BE(dataEnd),
      data: png.subarray(dataStart, dataEnd),
      type: png.toString("ascii", offset + 4, dataStart),
    });
    offset = chunkEnd;
  }

  if (offset !== png.length) {
    throw new Error("unexpected trailing PNG data");
  }
  return chunks;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mega-wallet-qr-png-"));
  tempDirs.push(dir);
  return dir;
}
