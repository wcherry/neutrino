/** What changed between two texts, for showing one version of a document against another. */

export type DiffToken = { type: 'equal' | 'insert' | 'delete'; text: string };

/** The most cells the comparison table may have: about 16 MB. */
const MAX_CELLS = 4_000_000;

const words = (text: string) => text.match(/\S+|\s+/g) ?? [];
const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

/**
 * The words added and removed. Texts with too many changes for that are compared line by line, and
 * past that as a whole, so a long document can't use up the tab's memory.
 */
export function diffText(before: string, after: string): DiffToken[] {
  return diff(words(before), words(after)) ?? diff(lines(before), lines(after)) ?? [
    { type: 'delete', text: before },
    { type: 'insert', text: after },
  ];
}

function diff(before: string[], after: string[]): DiffToken[] | null {
  let start = 0;
  let [m, n] = [before.length, after.length];
  while (start < m && start < n && before[start] === after[start]) start++;
  while (m > start && n > start && before[m - 1] === after[n - 1]) { m--; n--; }

  const [rows, columns] = [m - start + 1, n - start + 1];
  if (rows * columns > MAX_CELLS) return null;
  // `common[i, j]`: how many tokens the rests from `i` and `j` on have in common, in order.
  const common = new Uint32Array(rows * columns);
  const at = (i: number, j: number) => common[(i - start) * columns + (j - start)];
  for (let i = m - 1; i >= start; i--) {
    for (let j = n - 1; j >= start; j--) {
      common[(i - start) * columns + (j - start)] = before[i] === after[j]
        ? 1 + at(i + 1, j + 1)
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }

  const result: DiffToken[] = [];
  const push = (type: DiffToken['type'], text: string) => {
    const last = result[result.length - 1];
    if (last?.type === type) last.text += text;
    else if (text) result.push({ type, text });
  };
  push('equal', before.slice(0, start).join(''));
  let [i, j] = [start, start];
  while (i < m || j < n) {
    if (i < m && j < n && before[i] === after[j]) { push('equal', before[i]); i++; j++; }
    else if (i < m && (j >= n || at(i + 1, j) >= at(i, j + 1))) push('delete', before[i++]);
    else push('insert', after[j++]);
  }
  push('equal', before.slice(m).join(''));
  return result;
}
