import { describe, expect, it } from "@effect/vitest";
import { CHUNKER_VERSION, projectAllowedChunks } from "./AllowedChunks.ts";

describe("allowed chunk projection", () => {
  it("never projects disallowed sources", () => {
    for (const admission of ["redacted", "excluded", "secret"] as const) {
      expect(projectAllowedChunks({ admission })).toEqual([]);
    }
  });

  it("keeps provenance and overlap across Unicode and paragraph boundaries", () => {
    const text = "ab😀cd\n\nefghij😀klmnop";
    const chunks = projectAllowedChunks(
      { admission: "allowed", text },
      { maxCharacters: 8, overlapCharacters: 2 },
    );
    expect(chunks.map(({ text }) => text)).toEqual([
      "ab😀cd\n\n",
      "\n\nefghij",
      "ij😀klmno",
      "nop",
    ]);
    for (const chunk of chunks) {
      expect(text.slice(chunk.startOffset, chunk.endOffset)).toBe(chunk.text);
      expect(chunk.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(chunk.chunkerVersion).toBe(CHUNKER_VERSION);
    }
    expect(chunks.at(-1)?.endOffset).toBe(text.length);
  });

  it("rejects invalid limits and avoids emitting empty content", () => {
    expect(() =>
      projectAllowedChunks(
        { admission: "allowed", text: "abc" },
        { maxCharacters: 4, overlapCharacters: 4 },
      ),
    ).toThrow(RangeError);
    expect(projectAllowedChunks({ admission: "allowed", text: "  \n" })).toEqual([]);
  });
});
