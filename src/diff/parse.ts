import type { FileSection, ParsedFile, ParsedHunk, ParsedLine, ParseResult } from './types.ts';

const GIT_HEADER = 'diff --git ';
const OLD_FILE_HEADER = '--- ';
const NEW_FILE_HEADER = '+++ ';
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

interface SourceLine {
  text: string;
  byteStart: number;
}

interface WorkingSection {
  byteStart: number;
  path: string | null;
  sawNewFileHeader: boolean;
  hunks: ParsedHunk[];
}

/**
 * Splits on '\n' only. A trailing '\r' is left in place: `evidence` must
 * preserve the added line's whitespace exactly, and on a CRLF file that
 * carriage return is part of the line's content.
 */
function toLines(diff: string): SourceLine[] {
  const raw = diff.split('\n');
  // A diff ending in a newline yields a final empty element that is not a line.
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();

  const lines: SourceLine[] = [];
  let byteStart = 0;
  for (const text of raw) {
    lines.push({ text, byteStart });
    byteStart += Buffer.byteLength(text, 'utf8') + 1; // + '\n'
  }
  return lines;
}

/**
 * `+++ b/src/a.ts` -> `src/a.ts`. A POSIX diff appends a tab and a timestamp;
 * a CRLF-terminated header carries a trailing '\r'. Neither belongs to the path.
 */
function headerPath(line: string): string | null {
  let value = line.slice(NEW_FILE_HEADER.length);

  const tab = value.indexOf('\t');
  if (tab !== -1) value = value.slice(0, tab);
  if (value.endsWith('\r')) value = value.slice(0, -1);

  if (value === '/dev/null') return null;
  if (value.startsWith('a/') || value.startsWith('b/')) value = value.slice(2);
  return value.length > 0 ? value : null;
}

/**
 * Consumes one hunk body, starting at `start`, and returns the index of the
 * first line after it.
 *
 * The hunk is bounded by the line counts declared in its header, which is what
 * makes the parser immune to its own input: a following `--- a/next.ts` header
 * begins with '-' and a `+++ b/next.ts` header with '+', so without the counts
 * a file header could be swallowed as diff content — or, worse, added content
 * could be mistaken for a header and open a new file section.
 */
function readHunk(
  lines: SourceLine[],
  start: number,
  newStart: number,
  oldCount: number,
  newCount: number,
): { hunk: ParsedHunk; next: number } {
  const body: ParsedLine[] = [];
  let counter = newStart;
  let oldRemaining = oldCount;
  let newRemaining = newCount;
  let i = start;

  while (i < lines.length && (oldRemaining > 0 || newRemaining > 0)) {
    const text = lines[i]?.text ?? '';
    const marker = text.charAt(0);

    if (marker === '\\') {
      // "\ No newline at end of file" is never a line of either file.
      i += 1;
      continue;
    }

    if (marker === ' ') {
      body.push({ kind: 'context', newLine: counter, text: text.slice(1) });
      counter += 1;
      oldRemaining -= 1;
      newRemaining -= 1;
    } else if (marker === '+') {
      body.push({ kind: 'added', newLine: counter, text: text.slice(1) });
      counter += 1;
      newRemaining -= 1;
    } else if (marker === '-') {
      // Removed lines do not exist in the new file and do not move the counter.
      oldRemaining -= 1;
    } else if (text === '') {
      // Some producers emit a bare empty line for an empty context line
      // instead of a single space.
      body.push({ kind: 'context', newLine: counter, text: '' });
      counter += 1;
      oldRemaining -= 1;
      newRemaining -= 1;
    } else {
      // Truncated or malformed hunk: stop rather than consume a header.
      break;
    }

    i += 1;
  }

  return { hunk: { newStart, lines: body }, next: i };
}

export function parseDiff(diff: string): ParseResult {
  const lines = toLines(diff);
  const inputBytes = Buffer.byteLength(diff, 'utf8');

  const sections: WorkingSection[] = [];
  let current: WorkingSection | undefined;
  let sawNewFileHeader = false;
  let sawHunk = false;

  const openSection = (byteStart: number): WorkingSection => {
    const section: WorkingSection = {
      byteStart,
      path: null,
      sawNewFileHeader: false,
      hunks: [],
    };
    sections.push(section);
    current = section;
    return section;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line === undefined) break;
    const { text, byteStart } = line;

    if (text.startsWith(GIT_HEADER)) {
      openSection(byteStart);
      i += 1;
      continue;
    }

    if (text.startsWith(OLD_FILE_HEADER)) {
      // Belongs to the current section unless that section already has its
      // `+++` header, in which case this is the next file (POSIX-style diff
      // with no `diff --git` lines).
      if (current === undefined || current.sawNewFileHeader) openSection(byteStart);
      i += 1;
      continue;
    }

    if (text.startsWith(NEW_FILE_HEADER)) {
      const section = current ?? openSection(byteStart);
      section.path = headerPath(text);
      section.sawNewFileHeader = true;
      sawNewFileHeader = true;
      i += 1;
      continue;
    }

    const header = HUNK_HEADER.exec(text);
    if (header !== null) {
      sawHunk = true;
      const section = current ?? openSection(byteStart);
      const newStart = Number(header[3]);
      const oldCount = header[2] === undefined ? 1 : Number(header[2]);
      const newCount = header[4] === undefined ? 1 : Number(header[4]);

      const { hunk, next } = readHunk(lines, i + 1, newStart, oldCount, newCount);
      section.hunks.push(hunk);
      i = next;
      continue;
    }

    // index lines, mode lines, "Binary files … differ", commit prose: ignored.
    i += 1;
  }

  if (!sawNewFileHeader) return { ok: false, reason: 'no_file_header' };
  if (!sawHunk) return { ok: false, reason: 'no_hunk' };

  const finalized: FileSection[] = sections.map((section, index) => {
    const next = sections[index + 1];
    return {
      path: section.path,
      analyzable: section.path !== null && section.hunks.length > 0,
      // Any preamble before the first section belongs to the first chunk, so
      // sections tile [0, inputBytes) exactly.
      byteStart: index === 0 ? 0 : section.byteStart,
      byteEnd: next === undefined ? inputBytes : next.byteStart,
    };
  });

  const files: ParsedFile[] = [];
  finalized.forEach((section, index) => {
    const working = sections[index];
    if (!section.analyzable || working === undefined || section.path === null) return;

    const hunks = working.hunks;
    files.push({
      path: section.path,
      hunks,
      addedLines: hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === 'added')),
      section,
    });
  });

  return { ok: true, diff: { files, sections: finalized, inputBytes } };
}
