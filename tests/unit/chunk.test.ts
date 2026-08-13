import { describe, expect, it } from 'vitest';
import { parseDiff } from '../../src/diff/parse.ts';
import { planChunks } from '../../src/diff/chunk.ts';
import type { ParsedDiff } from '../../src/diff/types.ts';
import { runRules } from '../../src/rules/engine.ts';
import { MOCK_RULES } from '../../src/rules/mock/index.ts';
import { canonicalize } from '../../src/findings/order.ts';

const CHUNK_BYTES = 65_536;

/** A complete file section occupying exactly `bytes` ASCII bytes. */
function sectionOfBytes(name: string, bytes: number): string {
  const head =
    `diff --git a/${name} b/${name}\n` +
    `--- a/${name}\n` +
    `+++ b/${name}\n` +
    `@@ -1,1 +1,2 @@\n` +
    ` const a = 1;\n` +
    `+`;
  const padding = bytes - head.length - 1; // -1 for the closing newline
  if (padding < 0) throw new Error(`${bytes} is too small for a section`);
  return `${head}${'x'.repeat(padding)}\n`;
}

function parsed(diff: string): ParsedDiff {
  const result = parseDiff(diff);
  if (!result.ok) throw new Error(`not a valid diff: ${result.reason}`);
  return result.diff;
}

function sizes(diff: string): number[] {
  return planChunks(parsed(diff), CHUNK_BYTES).map((chunk) => chunk.byteEnd - chunk.byteStart);
}

describe('planChunks partitions the input', () => {
  it('puts a diff at or below the limit in a single chunk', () => {
    const diff = sectionOfBytes('a.ts', 1_000) + sectionOfBytes('b.ts', 2_000);
    const chunks = planChunks(parsed(diff), CHUNK_BYTES);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.byteStart).toBe(0);
    expect(chunks[0]?.byteEnd).toBe(Buffer.byteLength(diff, 'utf8'));
  });

  it('tiles [0, inputBytes) with no gaps and no overlaps', () => {
    const diff =
      sectionOfBytes('a.ts', 30_000) +
      sectionOfBytes('b.ts', 40_000) +
      sectionOfBytes('c.ts', 50_000);
    const input = parsed(diff);
    const chunks = planChunks(input, CHUNK_BYTES);

    let cursor = 0;
    for (const chunk of chunks) {
      expect(chunk.byteStart).toBe(cursor);
      expect(chunk.byteEnd).toBeGreaterThan(chunk.byteStart);
      cursor = chunk.byteEnd;
    }
    expect(cursor).toBe(input.inputBytes);
  });

  it('packs greedily rather than one section per chunk', () => {
    // Three 30 KiB sections: 30+30 fits, the third opens a second chunk.
    const diff =
      sectionOfBytes('a.ts', 30_000) +
      sectionOfBytes('b.ts', 30_000) +
      sectionOfBytes('c.ts', 30_000);

    expect(sizes(diff)).toEqual([60_000, 30_000]);
  });
});

describe('boundary arithmetic — at most 64 KiB', () => {
  it('fits a section that brings the running total to exactly the limit', () => {
    const diff = sectionOfBytes('a.ts', 32_768) + sectionOfBytes('b.ts', 32_768);
    expect(Buffer.byteLength(diff, 'utf8')).toBe(CHUNK_BYTES);

    const chunks = planChunks(parsed(diff), CHUNK_BYTES);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.byteEnd).toBe(CHUNK_BYTES);
  });

  it('opens a new chunk at one byte past the limit', () => {
    const diff = sectionOfBytes('a.ts', 32_768) + sectionOfBytes('b.ts', 32_769);
    expect(Buffer.byteLength(diff, 'utf8')).toBe(CHUNK_BYTES + 1);

    expect(sizes(diff)).toEqual([32_768, 32_769]);
  });

  it('gives a single oversized section a chunk of its own', () => {
    const diff = sectionOfBytes('big.ts', CHUNK_BYTES + 5_000);
    const chunks = planChunks(parsed(diff), CHUNK_BYTES);

    expect(chunks).toHaveLength(1);
    expect(sizes(diff)).toEqual([CHUNK_BYTES + 5_000]);
  });

  it('never merges anything into an already oversized chunk', () => {
    const diff = sectionOfBytes('big.ts', CHUNK_BYTES + 1) + sectionOfBytes('small.ts', 500);
    expect(sizes(diff)).toEqual([CHUNK_BYTES + 1, 500]);
  });

  it('handles a run of oversized sections', () => {
    const diff =
      sectionOfBytes('a.ts', CHUNK_BYTES + 10) +
      sectionOfBytes('b.ts', CHUNK_BYTES + 20) +
      sectionOfBytes('c.ts', 100);

    expect(sizes(diff)).toEqual([CHUNK_BYTES + 10, CHUNK_BYTES + 20, 100]);
  });
});

describe('non-analyzable sections are part of the partition', () => {
  const BINARY_SECTION =
    'diff --git a/assets/logo.png b/assets/logo.png\n' +
    'index 5555555..6666666 100644\n' +
    'Binary files a/assets/logo.png and b/assets/logo.png differ\n';

  it('counts a binary section toward the chunk plan and tiles the input', () => {
    const diff = sectionOfBytes('code.ts', 1_000) + BINARY_SECTION;
    const input = parsed(diff);
    const chunks = planChunks(input, CHUNK_BYTES);

    expect(input.sections).toHaveLength(2);
    expect(input.sections.filter((s) => s.analyzable)).toHaveLength(1);
    expect(input.files).toHaveLength(1);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.byteStart).toBe(0);
    expect(chunks[0]?.byteEnd).toBe(input.inputBytes);
    // Both sections are accounted for, though only one carries files.
    expect(chunks[0]?.sections).toHaveLength(2);
    expect(chunks[0]?.files).toHaveLength(1);
  });

  it('lets a non-analyzable section push an analyzable one into the next chunk', () => {
    // The binary section occupies bytes even though no rule will ever see it.
    const big = sectionOfBytes('big.ts', CHUNK_BYTES - 100);
    const diff = big + BINARY_SECTION + sectionOfBytes('after.ts', 1_000);
    const input = parsed(diff);
    const chunks = planChunks(input, CHUNK_BYTES);

    expect(chunks.length).toBeGreaterThan(1);

    let cursor = 0;
    for (const chunk of chunks) {
      expect(chunk.byteStart).toBe(cursor);
      cursor = chunk.byteEnd;
    }
    expect(cursor).toBe(input.inputBytes);

    // Every section lands in exactly one chunk.
    const placed = chunks.flatMap((chunk) => chunk.sections);
    expect(placed).toHaveLength(input.sections.length);
    expect(new Set(placed).size).toBe(input.sections.length);
  });

  it('keeps a deleted-file section in the partition', () => {
    const diff =
      sectionOfBytes('kept.ts', 500) +
      'diff --git a/gone.ts b/gone.ts\n--- a/gone.ts\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-const gone = 1;\n';
    const input = parsed(diff);
    const chunks = planChunks(input, CHUNK_BYTES);

    expect(input.files).toHaveLength(1);
    expect(chunks[0]?.sections).toHaveLength(2);
    expect(chunks.at(-1)?.byteEnd).toBe(input.inputBytes);
  });
});

describe('chunking never changes the findings', () => {
  function findingsFor(diff: string, chunkBytes: number): unknown {
    const input = parsed(diff);
    const chunks = planChunks(input, chunkBytes);
    return canonicalize(chunks.flatMap((chunk) => runRules(chunk.files, MOCK_RULES)));
  }

  const DIRTY = (name: string, padding: number): string => {
    const head =
      `diff --git a/${name} b/${name}\n` +
      `--- a/${name}\n` +
      `+++ b/${name}\n` +
      `@@ -1,1 +1,4 @@\n` +
      ` export function run() {\n` +
      `+  console.log('${name}');\n` +
      `+  // TODO ${name}\n` +
      `+`;
    return `${head}${'x'.repeat(padding)}\n`;
  };

  it('produces byte-identical findings chunked and unchunked', () => {
    const diff = DIRTY('a.ts', 30_000) + DIRTY('b.ts', 30_000) + DIRTY('c.ts', 30_000);

    const unchunked = findingsFor(diff, Number.MAX_SAFE_INTEGER);
    const chunked = findingsFor(diff, CHUNK_BYTES);

    expect(planChunks(parsed(diff), CHUNK_BYTES).length).toBeGreaterThan(1);
    expect(JSON.stringify(chunked)).toBe(JSON.stringify(unchunked));
  });

  it('is invariant to the chunk size chosen', () => {
    const diff = DIRTY('a.ts', 5_000) + DIRTY('b.ts', 5_000) + DIRTY('c.ts', 5_000);
    const reference = JSON.stringify(findingsFor(diff, Number.MAX_SAFE_INTEGER));

    for (const size of [1, 100, 5_000, 6_000, 12_000, 65_536]) {
      expect(JSON.stringify(findingsFor(diff, size)), `chunkBytes=${size}`).toBe(reference);
    }
  });
});
