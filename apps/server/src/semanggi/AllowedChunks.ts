// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";

export const CHUNKER_VERSION = "paragraph-codepoints-v1";

export type ChunkSource =
  | { readonly admission: "allowed"; readonly text: string }
  | { readonly admission: "redacted" | "excluded" | "secret" };

export interface AllowedChunk {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly contentHash: string;
  readonly chunkerVersion: typeof CHUNKER_VERSION;
}

/** Offsets are UTF-16 indices into the original source, suitable for String.slice. */
export function projectAllowedChunks(
  source: ChunkSource,
  options: { readonly maxCharacters?: number; readonly overlapCharacters?: number } = {},
): AllowedChunk[] {
  const max = options.maxCharacters ?? 2048;
  const overlap = options.overlapCharacters ?? 256;
  if (
    !Number.isSafeInteger(max) ||
    !Number.isSafeInteger(overlap) ||
    max < 1 ||
    overlap < 0 ||
    overlap >= max
  ) {
    throw new RangeError("Invalid chunk size or overlap");
  }
  if (source.admission !== "allowed" || source.text.length === 0) return [];
  const text = source.text;
  const points = Array.from(text);
  const offsets = [0];
  for (const point of points) offsets.push(offsets[offsets.length - 1]! + point.length);
  const chunks: AllowedChunk[] = [];
  let start = 0;
  while (start < points.length) {
    let end = Math.min(start + max, points.length);
    if (end < points.length) {
      const minimum = start + Math.max(overlap + 1, Math.floor(max * 0.75));
      for (let cursor = end; cursor >= minimum; cursor--) {
        if (points[cursor - 2] === "\n" && points[cursor - 1] === "\n") {
          end = cursor;
          break;
        }
      }
    }
    const startOffset = offsets[start]!;
    const endOffset = offsets[end]!;
    const value = text.slice(startOffset, endOffset);
    if (value.trim().length > 0) {
      chunks.push({
        text: value,
        startOffset,
        endOffset,
        contentHash: NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex"),
        chunkerVersion: CHUNKER_VERSION,
      });
    }
    if (end === points.length) break;
    start = end - overlap;
  }
  return chunks;
}
