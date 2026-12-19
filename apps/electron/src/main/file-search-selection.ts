import { setImmediate } from 'node:timers/promises';

interface SelectedEntry<T> {
  value: T;
  ordinal: number;
}

/** Retains the first K values of a stable sort, building a max-heap only on overflow. */
export class BoundedStableSelection<T> {
  private readonly entries: SelectedEntry<T>[] = [];
  private count = 0;
  private heapified = false;

  constructor(
    private readonly limit: number,
    private readonly compare: (left: T, right: T) => number,
  ) {}

  get size(): number { return this.entries.length; }
  get total(): number { return this.count; }

  private compareEntries(left: SelectedEntry<T>, right: SelectedEntry<T>): number {
    return this.compare(left.value, right.value) || left.ordinal - right.ordinal;
  }

  add(value: T): void {
    const entry = { value, ordinal: this.count++ };
    if (this.entries.length < this.limit) {
      this.entries.push(entry);
      return;
    }
    if (!this.heapified) {
      for (let index = Math.floor(this.entries.length / 2) - 1; index >= 0; index -= 1) {
        this.siftDown(index, this.entries[index]!);
      }
      this.heapified = true;
    }
    if (this.compareEntries(entry, this.entries[0]!) >= 0) return;
    this.siftDown(0, entry);
  }

  private siftDown(index: number, entry: SelectedEntry<T>): void {
    while (index * 2 + 1 < this.entries.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.entries.length && this.compareEntries(this.entries[child + 1]!, this.entries[child]!) > 0) {
        child += 1;
      }
      if (this.compareEntries(entry, this.entries[child]!) >= 0) break;
      this.entries[index] = this.entries[child]!;
      index = child;
    }
    this.entries[index] = entry;
  }

  sorted(): T[] {
    return this.entries.slice().sort((left, right) => this.compareEntries(left, right)).map((entry) => entry.value);
  }
}

export async function alphabeticalDirectoryPrefix<T extends { name: string }>(
  entries: AsyncIterable<T>,
  limit: number,
): Promise<T[]> {
  const selected = new BoundedStableSelection<T>(limit, (left, right) => (
    left.name.localeCompare(right.name)
    // Equivalent Unicode spellings have no reliable native enumeration order.
    // Use exact UTF-16 name order to make the capped prefix deterministic.
    || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  ));
  for await (const entry of entries) {
    selected.add(entry);
    // Exact alphabetical membership requires scanning even an oversized directory.
    if (selected.total % 1_024 === 0) await setImmediate();
  }
  return selected.sorted();
}
