import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";

import { encode } from "uqr";

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const modulePixels = 8;
const maximumSidePixels = 4_096;

const crcTable = new Uint32Array(256);
for (let index = 0; index < crcTable.length; index += 1) {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  crcTable[index] = value >>> 0;
}

export function renderQrPng(value: string): Buffer {
  const qr = encode(value, {
    boostEcc: true,
    border: 4,
    ecc: "M",
  });

  if (
    qr.data.length !== qr.size ||
    qr.data.some((row) => row.length !== qr.size)
  ) {
    throw new Error("QR encoder returned an invalid matrix");
  }

  const side = qr.size * modulePixels;
  if (side > maximumSidePixels) {
    throw new Error("QR image exceeds the supported dimensions");
  }

  // Eight-bit grayscale with PNG filter type 0 at the start of every row.
  const rowLength = side + 1;
  const pixels = Buffer.alloc(rowLength * side, 255);
  for (let pixelY = 0; pixelY < side; pixelY += 1) {
    pixels[pixelY * rowLength] = 0;
  }

  for (let moduleY = 0; moduleY < qr.size; moduleY += 1) {
    const row = qr.data[moduleY]!;
    for (let moduleX = 0; moduleX < qr.size; moduleX += 1) {
      if (!row[moduleX]) {
        continue;
      }

      for (let offsetY = 0; offsetY < modulePixels; offsetY += 1) {
        const start =
          (moduleY * modulePixels + offsetY) * rowLength +
          1 +
          moduleX * modulePixels;
        pixels.fill(0, start, start + modulePixels);
      }
    }
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // grayscale
  header[10] = 0; // deflate compression
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  return Buffer.concat([
    pngSignature,
    makePngChunk("IHDR", header),
    makePngChunk("IDAT", deflateSync(pixels, { level: 9 })),
    makePngChunk("IEND"),
  ]);
}

export function writeQrPng(value: string, outputPath: string): string {
  const absolutePath = resolve(outputPath);
  const png = renderQrPng(value);
  const descriptor = openSync(absolutePath, "wx", 0o600);
  try {
    writeFileSync(descriptor, png);
    closeSync(descriptor);
  } catch (error) {
    try {
      closeSync(descriptor);
    } catch {
      // Preserve the original write error.
    }
    rmSync(absolutePath, { force: true });
    throw error;
  }
  return absolutePath;
}

export function removeQrPng(outputPath: string): void {
  rmSync(outputPath, { force: true });
}

function makePngChunk(
  type: "IHDR" | "IDAT" | "IEND",
  data: Buffer = Buffer.alloc(0),
): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const chunk = Buffer.allocUnsafe(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  typeBytes.copy(chunk, 4);
  data.copy(chunk, 8);
  chunk.writeUInt32BE(
    crc32(chunk.subarray(4, 8 + data.length)),
    8 + data.length,
  );
  return chunk;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
