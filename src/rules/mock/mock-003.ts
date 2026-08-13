import { extractStringLiterals, stringMask, type StringLiteral } from '../lexer.ts';
import type { Rule } from '../types.ts';

/**
 * Whole-word keyword match, case-insensitive.
 *
 * DECISION (contract-mandated): case-insensitivity risks false positives on
 * prose such as `"please select an option " + name`. Accepted, because
 * lowercase SQL is far more common in real code than that sentence. Recorded
 * in SUBMISSION.md as the contract requires.
 */
const SQL_KEYWORD = /\b(select|insert|update|delete)\b/i;

function isSpace(char: string): boolean {
  return char === ' ' || char === '\t';
}

/**
 * True when a `+` sits immediately to the left or right of the literal,
 * outside any string.
 *
 * "Immediately" skips intervening whitespace — literal adjacency would miss
 * `"select * from t" + name`, which is the canonical case the rule exists for.
 */
/**
 * The `mask[i] !== true` clause implements the contract's "outside any string"
 * qualifier. It is unreachable by construction with this lexer — scanning
 * outward from a literal's boundary, the first non-whitespace character can
 * only be inside another string if it is that string's opening or closing
 * quote, which is never `+`. It is kept because it is what the contract
 * specifies, and a future lexer change could make it reachable. No test can
 * kill it; that is noted in docs/ai-log.md rather than papered over.
 */
function isPlusOutsideString(
  text: string,
  mask: readonly boolean[],
  from: number,
  step: -1 | 1,
): boolean {
  for (let i = from; i >= 0 && i < text.length; i += step) {
    const char = text.charAt(i);
    if (isSpace(char)) continue;
    return char === '+' && mask[i] !== true;
  }
  return false;
}

function hasAdjacentPlus(text: string, mask: readonly boolean[], literal: StringLiteral): boolean {
  return (
    isPlusOutsideString(text, mask, literal.start - 1, -1) ||
    isPlusOutsideString(text, mask, literal.end + 1, 1)
  );
}

export const mock003: Rule = {
  id: 'MOCK-003',
  severity: 'high',
  category: 'security',
  title: 'SQL string concatenation',
  matches: (line) => {
    // R1: `line.text` already has the diff's '+' marker stripped. Scanning the
    // raw diff line instead would make every line whose first token is a string
    // literal look like concatenation.
    const text = line.text;
    const literals = extractStringLiterals(text);
    if (literals.length === 0) return false;

    const mask = stringMask(text, literals);
    return literals.some(
      (literal) => SQL_KEYWORD.test(literal.contents) && hasAdjacentPlus(text, mask, literal),
    );
  },
};
