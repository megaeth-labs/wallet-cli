import { describe, expect, it } from "vitest";

import { renderTerminalQr } from "./qr.js";

const ansiWhiteOnBlack = "\x1b[97;40m";
const ansiReset = "\x1b[0m";
const deviceVerificationUrl =
  "https://account.megaeth.com/cli-auth/device?code=ABCD-EFGH";

function visibleLines(rendered: string): string[] {
  return rendered
    .split("\n")
    .map((line) => line.slice(ansiWhiteOnBlack.length, -ansiReset.length));
}

describe("terminal QR rendering", () => {
  it("renders a compact Unicode QR code with ANSI contrast", () => {
    const rendered = renderTerminalQr(deviceVerificationUrl);

    expect(rendered).toBeDefined();
    const lines = rendered!.split("\n");
    expect(lines.every((line) => line.startsWith(ansiWhiteOnBlack))).toBe(true);
    expect(lines.every((line) => line.endsWith(ansiReset))).toBe(true);

    const qrLines = visibleLines(rendered!);
    const width = Math.max(...qrLines.map((line) => [...line].length));
    expect(qrLines.join("\n")).toMatch(/[\u2580\u2584\u2588]/u);
    expect(qrLines.length).toBeLessThan(width);
  });

  it("renders plain Unicode for agent-visible output", () => {
    const rendered = renderTerminalQr(deviceVerificationUrl, { ansi: false });

    expect(rendered).toBeDefined();
    expect(rendered).not.toContain("\x1b[");
    expect(rendered).toMatch(/[\u2580\u2584\u2588]/u);
    expect(rendered!.split("\n")[0]!.trim()).toBe("");
  });

  it("suppresses a QR code unless the terminal has a trailing free column", () => {
    const unconstrained = renderTerminalQr(deviceVerificationUrl);

    expect(unconstrained).toBeDefined();
    const width = Math.max(
      ...visibleLines(unconstrained!).map((line) => [...line].length),
    );

    expect(
      renderTerminalQr(deviceVerificationUrl, { columns: width }),
    ).toBeUndefined();
    expect(
      renderTerminalQr(deviceVerificationUrl, { columns: width + 1 }),
    ).toBe(unconstrained);
  });

  it("fails safely when the value is too large for a QR code", () => {
    expect(renderTerminalQr("x".repeat(3_000))).toBeUndefined();
  });
});
