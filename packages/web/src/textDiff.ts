export type DiffType = 'same' | 'add' | 'remove';

export interface TextDiffEntry {
  type: DiffType;
  text: string;
  left?: number;
  right?: number;
}

// Hard bounds keep line splitting and the LCS pass predictable for very large inputs.
const MAX_TOTAL_CHARS = 1_000_000;
const MAX_TOTAL_LINES = 6000;

function splitLines(input: string, maxLines: number): { lines: string[]; trailingNewline: boolean } {
  const lines: string[] = [];
  let start = 0;
  let index = 0;
  let trailingNewline = false;
  while (index < input.length) {
    const code = input.charCodeAt(index);
    if (code !== 10 && code !== 13) {
      index++;
      continue;
    }
    if (lines.length >= maxLines) throw new RangeError('文本行数过多，无法比较');
    lines.push(input.slice(start, index));
    if (code === 13 && index + 1 < input.length && input.charCodeAt(index + 1) === 10) index++;
    index++;
    start = index;
    trailingNewline = index === input.length;
  }
  if (start < input.length) {
    if (lines.length >= maxLines) throw new RangeError('文本行数过多，无法比较');
    lines.push(input.slice(start));
    trailingNewline = false;
  }
  return { lines, trailingNewline };
}

function forwardLengths(a: Int32Array, b: Int32Array, aStart: number, aEnd: number, bStart: number, bEnd: number) {
  const width = bEnd - bStart;
  let previous = new Int32Array(width + 1);
  let current = new Int32Array(width + 1);
  for (let i = aStart; i < aEnd; i++) {
    current[0] = 0;
    const value = a[i];
    for (let j = 1; j <= width; j++) {
      if (value === b[bStart + j - 1]) current[j] = previous[j - 1] + 1;
      else {
        const up = previous[j];
        const left = current[j - 1];
        current[j] = up > left ? up : left;
      }
    }
    const swap = previous;
    previous = current;
    current = swap;
  }
  return previous;
}

function backwardLengths(a: Int32Array, b: Int32Array, aStart: number, aEnd: number, bStart: number, bEnd: number) {
  const width = bEnd - bStart;
  let next = new Int32Array(width + 1);
  let current = new Int32Array(width + 1);
  for (let i = aEnd - 1; i >= aStart; i--) {
    current[width] = 0;
    const value = a[i];
    for (let j = width - 1; j >= 0; j--) {
      if (value === b[bStart + j]) current[j] = next[j + 1] + 1;
      else {
        const skipA = next[j];
        const skipB = current[j + 1];
        current[j] = skipA > skipB ? skipA : skipB;
      }
    }
    const swap = next;
    next = current;
    current = swap;
  }
  return next;
}

// Hirschberg's linear-space LCS: O(n*m) time, O(n+m) memory, deterministic for repeated lines.
function collectMatches(a: Int32Array, b: Int32Array, aStart: number, aEnd: number,
  bStart: number, bEnd: number, out: Array<[number, number]>) {
  if (aStart >= aEnd || bStart >= bEnd) return;
  if (aEnd - aStart === 1) {
    const value = a[aStart];
    for (let j = bStart; j < bEnd; j++) {
      if (b[j] === value) {
        out.push([aStart, j]);
        return;
      }
    }
    return;
  }
  if (bEnd - bStart === 1) {
    const value = b[bStart];
    for (let i = aStart; i < aEnd; i++) {
      if (a[i] === value) {
        out.push([i, bStart]);
        return;
      }
    }
    return;
  }
  const middle = (aStart + aEnd) >> 1;
  const left = forwardLengths(a, b, aStart, middle, bStart, bEnd);
  const right = backwardLengths(a, b, middle, aEnd, bStart, bEnd);
  const width = bEnd - bStart;
  let best = 0;
  let bestSplit = 0;
  for (let k = 0; k <= width; k++) {
    const score = left[k] + right[k];
    if (score > best) {
      best = score;
      bestSplit = k;
    }
  }
  if (best === 0) return;
  collectMatches(a, b, aStart, middle, bStart, bStart + bestSplit, out);
  collectMatches(a, b, middle, aEnd, bStart + bestSplit, bEnd, out);
}

export function diffText(left: string, right: string): TextDiffEntry[] {
  if (typeof left !== 'string' || typeof right !== 'string') throw new TypeError('比较内容必须是字符串');
  if (left.length + right.length > MAX_TOTAL_CHARS) throw new RangeError('文本过大，无法比较');
  const leftSplit = splitLines(left, MAX_TOTAL_LINES);
  const rightSplit = splitLines(right, MAX_TOTAL_LINES);
  const leftLines = leftSplit.lines;
  const rightLines = rightSplit.lines;
  if (leftLines.length + rightLines.length > MAX_TOTAL_LINES) {
    throw new RangeError('文本行数过多，无法比较');
  }
  const ids = new Map<string, number>();
  const intern = (lines: string[]) => {
    const encoded = new Int32Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      let id = ids.get(lines[i]);
      if (id === undefined) {
        id = ids.size + 1;
        ids.set(lines[i], id);
      }
      encoded[i] = id;
    }
    return encoded;
  };
  const leftIds = intern(leftLines);
  const rightIds = intern(rightLines);

  let prefix = 0;
  const shortest = Math.min(leftLines.length, rightLines.length);
  while (prefix < shortest && leftLines[prefix] === rightLines[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shortest - prefix &&
    leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]) suffix++;

  const matches: Array<[number, number]> = [];
  for (let i = 0; i < prefix; i++) matches.push([i, i]);
  const leftCoreEnd = leftLines.length - suffix;
  const rightCoreEnd = rightLines.length - suffix;
  if (prefix < leftCoreEnd && prefix < rightCoreEnd) {
    collectMatches(leftIds, rightIds, prefix, leftCoreEnd, prefix, rightCoreEnd, matches);
  }
  for (let i = 0; i < suffix; i++) {
    matches.push([leftLines.length - suffix + i, rightLines.length - suffix + i]);
  }

  const result: TextDiffEntry[] = [];
  let i = 0;
  let j = 0;
  for (const [matchLeft, matchRight] of matches) {
    while (i < matchLeft) {
      result.push({ type: 'remove', text: leftLines[i], left: i + 1 });
      i++;
    }
    while (j < matchRight) {
      result.push({ type: 'add', text: rightLines[j], right: j + 1 });
      j++;
    }
    result.push({ type: 'same', text: leftLines[i], left: i + 1, right: j + 1 });
    i++;
    j++;
  }
  while (i < leftLines.length) {
    result.push({ type: 'remove', text: leftLines[i], left: i + 1 });
    i++;
  }
  while (j < rightLines.length) {
    result.push({ type: 'add', text: rightLines[j], right: j + 1 });
    j++;
  }

  // A trailing newline on only one side is represented as an empty boundary line.
  if (leftSplit.trailingNewline !== rightSplit.trailingNewline) {
    if (rightSplit.trailingNewline) {
      result.push({ type: 'add', text: '', right: rightLines.length + 1 });
    } else {
      result.push({ type: 'remove', text: '', left: leftLines.length + 1 });
    }
  }
  return result;
}
