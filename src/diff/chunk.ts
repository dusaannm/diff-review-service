import type { FileSection, ParsedDiff, ParsedFile } from './types.ts';

export interface Chunk {
  /** Every section in this chunk, analyzable or not. */
  sections: FileSection[];
  /** The analyzable files among them — what a provider actually scans. */
  files: ParsedFile[];
  byteStart: number;
  byteEnd: number;
}

/**
 * Splits a diff into chunks on file-section boundaries, greedily.
 *
 * The unit of partition is the SECTION, not the analyzable file. A deleted
 * file, a binary blob and a mode-only change carry no added lines and produce
 * no findings, but their bytes are part of `inputBytes` all the same. Leaving
 * them out would stop the chunk plan from tiling the input, and `usage.chunks`
 * would no longer describe the same thing `usage.inputBytes` measures.
 *
 * Boundary: a section that brings the running total to exactly `chunkBytes`
 * fits; one byte more opens a new chunk. Same off-by-one class as the payload
 * limit, and tested at the exact byte on both sides.
 *
 * A section larger than `chunkBytes` is never split: it becomes its own chunk,
 * and because that chunk is already over the limit nothing can be merged into
 * it afterwards.
 *
 * Chunking is an execution strategy only. Findings must be identical however
 * the sections are grouped, which the equivalence tests assert directly.
 */
export function planChunks(diff: ParsedDiff, chunkBytes: number): Chunk[] {
  const filesBySection = new Map<FileSection, ParsedFile>();
  for (const file of diff.files) filesBySection.set(file.section, file);

  const chunks: Chunk[] = [];
  let current: Chunk | undefined;

  for (const section of diff.sections) {
    const size = section.byteEnd - section.byteStart;
    const wouldExceed = current !== undefined && current.byteEnd - current.byteStart + size > chunkBytes;

    if (current === undefined || wouldExceed) {
      current = {
        sections: [],
        files: [],
        byteStart: section.byteStart,
        byteEnd: section.byteStart,
      };
      chunks.push(current);
    }

    current.sections.push(section);
    const file = filesBySection.get(section);
    if (file !== undefined) current.files.push(file);
    current.byteEnd = section.byteEnd;
  }

  // A valid diff always has at least one section, but never report zero chunks
  // for input that was accepted (decision P2).
  if (chunks.length === 0) {
    chunks.push({ sections: [], files: [], byteStart: 0, byteEnd: diff.inputBytes });
  }

  return chunks;
}
