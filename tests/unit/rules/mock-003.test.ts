import { describe, expect, it } from 'vitest';
import { mock003 } from '../../../src/rules/mock/mock-003.ts';
import { extractStringLiterals } from '../../../src/rules/lexer.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('string literal lexer', () => {
  it('extracts single, double and backtick literals', () => {
    expect(extractStringLiterals(`const a = 'one' + "two" + \`three\`;`).map((l) => l.contents)).toEqual(
      ['one', 'two', 'three'],
    );
  });

  it('does not end a literal on an escaped quote', () => {
    expect(extractStringLiterals(`'it\\'s'`).map((l) => l.contents)).toEqual([`it\\'s`]);
  });

  it('treats a quote of a different kind as content', () => {
    expect(extractStringLiterals(`"name = '"`).map((l) => l.contents)).toEqual([`name = '`]);
  });

  it('runs an unterminated literal to the end of the line', () => {
    const literals = extractStringLiterals('const q = `select * from t');
    expect(literals).toHaveLength(1);
    expect(literals[0]?.contents).toBe('select * from t');
  });
});

describe('MOCK-003 SQL string concatenation', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock003).toMatchObject({
      id: 'MOCK-003',
      severity: 'high',
      category: 'security',
      title: 'SQL string concatenation',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-003', [mock003]);
  });

  it('matches a keyword literal with a + on either side', () => {
    expect(
      linesMatching(mock003, [
        'const q = "select * from t" + name;',
        'const q = name + "select * from t";',
        'const q = "SELECT * FROM t"+name;',
      ]),
    ).toHaveLength(3);
  });

  it('matches lowercase and uppercase keywords alike', () => {
    expect(
      linesMatching(mock003, [
        'a = "select x" + y;',
        'a = "INSERT into t" + y;',
        'a = "Update t" + y;',
        'a = "delete from t" + y;',
      ]),
    ).toHaveLength(4);
  });

  it('requires the keyword to be a whole word', () => {
    expect(
      linesMatching(mock003, ['a = "SELECTED items" + y;', 'a = "deleted rows" + y;']),
    ).toEqual([]);
  });

  it('requires a + adjacent to the literal, outside any string', () => {
    expect(
      linesMatching(mock003, [
        'const q = "select * from t";',
        'query("select * from t");',
        'const q = "a+" + "select * from t"',
      ]),
    ).toEqual(['const q = "a+" + "select * from t"']);
  });

  it('does not treat template interpolation alone as concatenation', () => {
    // The contract requires a `+`; `${...}` is not one.
    expect(linesMatching(mock003, ['const q = `select * from ${table}`;'])).toEqual([]);
  });

  it('is not fooled by the diff marker (decision R1)', () => {
    // The scan runs on marker-stripped text. If the leading '+' of the added
    // line were still present, this line would falsely look like concatenation.
    expect(linesMatching(mock003, ['"select * from t";'])).toEqual([]);
  });

  it('flags prose that reads like SQL — the contract-mandated false positive', () => {
    expect(linesMatching(mock003, ['msg = "please select an option " + name;'])).toHaveLength(1);
  });
});
