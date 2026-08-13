import type { ParsedHunk } from '../../diff/types.ts';
import type { Rule } from '../types.ts';

const CATCH_KEYWORD = /\bcatch\b/;

interface BlockScan {
  /** False when the matching `}` is not visible within the window. */
  closed: boolean;
  /** Count of characters that are neither whitespace nor part of a comment. */
  significant: number;
}

/** Skips a string literal starting at `start`; returns the index after it. */
function skipString(text: string, start: number): number {
  const quote = text.charAt(start);
  let i = start + 1;
  while (i < text.length) {
    if (text.charAt(i) === '\\') {
      i += 2;
      continue;
    }
    if (text.charAt(i) === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

/**
 * Walks a brace-delimited block starting at its opening `{`, counting the
 * characters that would make it non-empty.
 *
 * Comments contribute nothing — the contract defines an empty catch as one
 * whose body holds nothing but whitespace and comments. Strings and braces
 * inside strings or comments are handled so that `catch (e) { const s = "}"; }`
 * is correctly seen as non-empty rather than as an empty block.
 */
function scanBlock(text: string, openIndex: number): BlockScan {
  let depth = 0;
  let significant = 0;
  let i = openIndex;

  while (i < text.length) {
    const char = text.charAt(i);
    const next = text.charAt(i + 1);

    if (char === '/' && next === '/') {
      const newline = text.indexOf('\n', i);
      if (newline === -1) return { closed: false, significant };
      i = newline + 1;
      continue;
    }

    if (char === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close === -1) return { closed: false, significant };
      i = close + 2;
      continue;
    }

    if (char === "'" || char === '"' || char === '`') {
      significant += 1;
      i = skipString(text, i);
      continue;
    }

    if (char === '{') {
      depth += 1;
      i += 1;
      continue;
    }

    if (char === '}') {
      depth -= 1;
      if (depth === 0) return { closed: true, significant };
      // A nested block's closing brace is content: `catch (e) { {} }` has a
      // body that is neither whitespace nor a comment, so it is not swallowed.
      significant += 1;
      i += 1;
      continue;
    }

    if (!/\s/.test(char)) significant += 1;
    i += 1;
  }

  return { closed: false, significant };
}

/** Index of the `{` that opens the catch block, skipping any `(…)` binding. */
function blockOpenIndex(text: string, afterCatch: number): number {
  let i = afterCatch;

  while (i < text.length && /\s/.test(text.charAt(i))) i += 1;

  if (text.charAt(i) === '(') {
    let depth = 0;
    while (i < text.length) {
      const char = text.charAt(i);
      if (char === "'" || char === '"' || char === '`') {
        i = skipString(text, i);
        continue;
      }
      if (char === '(') depth += 1;
      if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      i += 1;
    }
    while (i < text.length && /\s/.test(text.charAt(i))) i += 1;
  }

  return text.charAt(i) === '{' ? i : -1;
}

/** The reconstructed NEW file from this line to the end of its hunk. */
function windowFrom(hunk: ParsedHunk, index: number): string {
  return hunk.lines
    .slice(index)
    .map((line) => line.text)
    .join('\n');
}

export const mock004: Rule = {
  id: 'MOCK-004',
  severity: 'high',
  category: 'correctness',
  title: 'swallowed exception',
  matches: (line, context) => {
    const keyword = CATCH_KEYWORD.exec(line.text);
    if (keyword === null) return false;

    // The block body is read from the reconstructed NEW file (added plus
    // context lines), because it may span lines that were not added. The
    // finding is still only reported when the catch line itself is added,
    // which the engine guarantees by calling rules on added lines only.
    const window = windowFrom(context.hunk, context.index);
    const open = blockOpenIndex(window, keyword.index + 'catch'.length);
    if (open === -1) return false;

    const scan = scanBlock(window, open);
    // R4: a block whose closing brace is outside the hunk is not reported.
    return scan.closed && scan.significant === 0;
  },
};
