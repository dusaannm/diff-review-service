import type { ParsedFile, ParsedHunk, ParsedLine } from '../diff/types.ts';
import type { Category, Severity } from '../findings/types.ts';

/**
 * What a rule can see when deciding whether a line matches.
 *
 * Most rules need only the line. MOCK-004 needs the surrounding hunk, because a
 * catch block's body may span lines that were not themselves added — the hunk's
 * `lines` are a contiguous window of the reconstructed NEW file.
 */
export interface RuleContext {
  file: ParsedFile;
  hunk: ParsedHunk;
  /** Index of the line under test within `hunk.lines`. */
  index: number;
}

export interface Rule {
  id: string;
  severity: Severity;
  category: Category;
  title: string;
  /**
   * Called once per ADDED line. Pure: no I/O, no clock, no randomness, and no
   * state carried between calls.
   */
  matches(line: ParsedLine, context: RuleContext): boolean;
}
