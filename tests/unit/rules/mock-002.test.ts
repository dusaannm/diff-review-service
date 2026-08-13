import { describe, expect, it } from 'vitest';
import { mock002 } from '../../../src/rules/mock/mock-002.ts';
import { expectFixtureFindings, linesMatching } from '../../helpers/rules.ts';

describe('MOCK-002 hardcoded credential', () => {
  it('has the metadata the contract specifies', () => {
    expect(mock002).toMatchObject({
      id: 'MOCK-002',
      severity: 'critical',
      category: 'security',
      title: 'hardcoded credential',
    });
  });

  it('matches its fixture exactly', () => {
    expectFixtureFindings('mock-002', [mock002]);
  });

  it('accepts every spelling of the key name, case-insensitively', () => {
    expect(
      linesMatching(mock002, [
        "apiKey: 'abcdefghijklmnop'",
        "api_key: 'abcdefghijklmnop'",
        "api-key: 'abcdefghijklmnop'",
        "APIKEY: 'abcdefghijklmnop'",
        "secret: 'abcdefghijklmnop'",
        "token: 'abcdefghijklmnop'",
      ]),
    ).toHaveLength(6);
  });

  it('accepts both : and = with any surrounding whitespace', () => {
    expect(
      linesMatching(mock002, [
        "token='abcdefghijklmnop'",
        "token = 'abcdefghijklmnop'",
        "token   :   'abcdefghijklmnop'",
      ]),
    ).toHaveLength(3);
  });

  it('requires at least 16 permitted characters inside quotes', () => {
    expect(linesMatching(mock002, ["token: 'abcdefghijklmno'"])).toEqual([]); // 15
    expect(linesMatching(mock002, ["token: 'abcdefghijklmnop'"])).toHaveLength(1); // 16
  });

  it('does not match unquoted values or other key names', () => {
    expect(
      linesMatching(mock002, [
        'token: someVariable',
        "password: 'abcdefghijklmnopqrst'",
        "username: 'abcdefghijklmnopqrst'",
      ]),
    ).toEqual([]);
  });

  it('does not match a value containing characters outside the permitted set', () => {
    // The class is [A-Za-z0-9_-]; a dot or slash breaks the run.
    expect(linesMatching(mock002, ["token: 'abcdefgh.jklmnop'"])).toEqual([]);
  });
});
