import { renderUnicodeCompact } from "uqr";

const ansiWhiteOnBlack = "\x1b[97;40m";
const ansiReset = "\x1b[0m";
const minimumTrailingColumns = 1;

export type TerminalQrOptions = {
  ansi?: boolean;
  columns?: number;
};

export function renderTerminalQr(
  value: string,
  options: TerminalQrOptions = {},
): string | undefined {
  try {
    const qr = renderUnicodeCompact(value, {
      boostEcc: true,
      border: 4,
      ecc: "M",
      // Compact output maps light modules to block glyphs. Invert it when
      // ANSI colors are unavailable so the QR remains dark-on-light.
      invert: options.ansi === false,
    });
    const lines = qr.split("\n");
    const width = Math.max(...lines.map((line) => [...line].length));

    if (
      options.columns !== undefined &&
      options.columns < width + minimumTrailingColumns
    ) {
      return undefined;
    }

    if (options.ansi === false) {
      return qr;
    }

    return lines
      .map((line) => `${ansiWhiteOnBlack}${line}${ansiReset}`)
      .join("\n");
  } catch {
    return undefined;
  }
}
