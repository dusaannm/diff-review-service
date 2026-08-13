export type LineKind = 'added' | 'context';

export interface ParsedLine {
  kind: LineKind;
  /** Line number in the NEW file. */
  newLine: number;
  /** The line with its diff marker stripped. All other bytes are verbatim. */
  text: string;
}

export interface ParsedHunk {
  /** `c` from `@@ -a,b +c,d @@`. */
  newStart: number;
  /**
   * Added and context lines in order — a contiguous window of the reconstructed
   * NEW file. Removed lines are absent; they only affect line counting.
   */
  lines: ParsedLine[];
}

/**
 * A raw region of the diff text. Every section is recorded, including ones no
 * rule will ever see (deleted files, binary and mode-only changes), because
 * sections tile the whole input and the chunker splits on their boundaries.
 */
export interface FileSection {
  /** From the `+++ b/<path>` header. `null` for /dev/null or a headerless section. */
  path: string | null;
  /** True when the section has a path and at least one hunk. */
  analyzable: boolean;
  byteStart: number;
  byteEnd: number;
}

export interface ParsedFile {
  path: string;
  hunks: ParsedHunk[];
  /** Flat, ascending by newLine. The scan set for every per-line rule. */
  addedLines: ParsedLine[];
  section: FileSection;
}

export interface ParsedDiff {
  /** Analyzable files only. */
  files: ParsedFile[];
  /** Every section, in order, tiling [0, inputBytes). */
  sections: FileSection[];
  /** The diff string's length in UTF-8 bytes. */
  inputBytes: number;
}

export type ParseFailureReason = 'no_file_header' | 'no_hunk';

export type ParseResult =
  | { ok: true; diff: ParsedDiff }
  | { ok: false; reason: ParseFailureReason };
