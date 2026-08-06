import { describe, expect, it } from "vitest";

import {
  verifyReleaseTag,
  verifyReleaseVersion,
} from "../scripts/verify-release-version.mjs";

const sourceFor = (version: string) =>
  `export const cliVersion = "${version}";\nexport const cliReleaseVersion = \`v\${cliVersion}\`;\n`;

describe("release version verification", () => {
  it("accepts a strict tag matching both embedded versions", () => {
    expect(
      verifyReleaseVersion({
        tag: "v0.1.6",
        packageVersion: "0.1.6",
        versionSource: sourceFor("0.1.6"),
      }),
    ).toBe("0.1.6");
  });

  it.each(["0.1.6", "v0.1", "v0.1.6.0", "v01.1.6", "v0.1.6-beta.1"])(
    "rejects non-strict release tag %s",
    (tag) => {
      expect(() =>
        verifyReleaseVersion({
          tag,
          packageVersion: "0.1.6",
          versionSource: sourceFor("0.1.6"),
        }),
      ).toThrow(/expected strict vX\.Y\.Z/);
    },
  );

  it("allows a strict historical tag in tag-only mode", () => {
    expect(verifyReleaseTag("v0.1.0")).toBe("0.1.0");
  });

  it("reports package and CLI version mismatches together", () => {
    expect(() =>
      verifyReleaseVersion({
        tag: "v0.1.6",
        packageVersion: "0.1.5",
        versionSource: sourceFor("0.1.4"),
      }),
    ).toThrow(
      'release tag v0.1.6 requires embedded version 0.1.6, but package.json is "0.1.5" and src/version.ts cliVersion is "0.1.4"',
    );
  });

  it("rejects an unreadable CLI version declaration", () => {
    expect(() =>
      verifyReleaseVersion({
        tag: "v0.1.6",
        packageVersion: "0.1.6",
        versionSource: "export const somethingElse = '0.1.6';\n",
      }),
    ).toThrow(/exactly one string-valued cliVersion/);
  });
});
