import type { Rule } from '../types.ts';
import { mock001 } from './mock-001.ts';
import { mock002 } from './mock-002.ts';
import { mock003 } from './mock-003.ts';
import { mock004 } from './mock-004.ts';
import { mock005 } from './mock-005.ts';
import { mock006 } from './mock-006.ts';
import { mock007 } from './mock-007.ts';
import { mock008 } from './mock-008.ts';
import { mockInj } from './mock-inj.ts';

/**
 * The complete MOCK rule set. Registration order is irrelevant to output —
 * findings are sorted by path, line and ruleId before they are returned — but
 * it is kept in contract order for readability.
 */
export const MOCK_RULES: readonly Rule[] = Object.freeze([
  mock001,
  mock002,
  mock003,
  mock004,
  mock005,
  mock006,
  mock007,
  mock008,
  mockInj,
]);
