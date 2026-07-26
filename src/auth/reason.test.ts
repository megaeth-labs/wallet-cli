import { describe, expect, it } from "vitest";

import {
  formatWalletAuthFailure,
  normalizeWalletAuthReason,
} from "./reason.js";

describe("wallet authorization reasons", () => {
  it("removes terminal controls and collapses multiline text", () => {
    expect(
      normalizeWalletAuthReason(
        "  \u001b[31mSelected fee token\u001b[0m\n\tis unavailable.\u202e  ",
      ),
    ).toBe("Selected fee token is unavailable.");
  });

  it("treats control-only reasons as absent", () => {
    expect(normalizeWalletAuthReason("\n\t\u001b\u202e")).toBeUndefined();
    expect(
      formatWalletAuthFailure("wallet authorization was cancelled", "\n\t"),
    ).toBe("wallet authorization was cancelled");
  });

  it("caps oversized reasons without splitting Unicode code points", () => {
    const normalized = normalizeWalletAuthReason(
      `Unavailable ${"🙂".repeat(300)}`,
    );

    expect(normalized).toBeDefined();
    expect(Array.from(normalized ?? "")).toHaveLength(240);
    expect(normalized?.endsWith("…")).toBe(true);
  });
});
