export interface StringLiteral {
  quote: "'" | '"' | '`';
  /** Index of the opening quote. */
  start: number;
  /** Index of the closing quote, or text.length when unterminated. */
  end: number;
  /** Characters between the quotes, verbatim (escapes not unescaped). */
  contents: string;
}

const QUOTES = new Set(["'", '"', '`']);

/**
 * Extracts string literals from a single line of source.
 *
 * Used only by MOCK-003, which needs to know both what is inside a literal and
 * what is outside one. Backslash escapes are honoured so `'it\'s'` is one
 * literal, and a quote of a different kind is ordinary content so
 * `"name = '"` is one literal too.
 *
 * An unterminated literal runs to the end of the line: a line of a multi-line
 * template literal is still a literal as far as this line is concerned.
 */
export function extractStringLiterals(text: string): StringLiteral[] {
  const literals: StringLiteral[] = [];
  let i = 0;

  while (i < text.length) {
    const char = text.charAt(i);
    if (!QUOTES.has(char)) {
      i += 1;
      continue;
    }

    const quote = char as StringLiteral['quote'];
    let j = i + 1;
    let end = text.length;

    while (j < text.length) {
      if (text.charAt(j) === '\\') {
        j += 2;
        continue;
      }
      if (text.charAt(j) === quote) {
        end = j;
        break;
      }
      j += 1;
    }

    literals.push({ quote, start: i, end, contents: text.slice(i + 1, end) });
    i = end + 1;
  }

  return literals;
}

/** Marks every index that falls inside a string literal, quotes included. */
export function stringMask(text: string, literals: readonly StringLiteral[]): boolean[] {
  const mask = new Array<boolean>(text.length).fill(false);
  for (const literal of literals) {
    for (let i = literal.start; i <= literal.end && i < text.length; i += 1) mask[i] = true;
  }
  return mask;
}
