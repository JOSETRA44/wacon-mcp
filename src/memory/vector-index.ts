import { VECTOR_DIM, cosine } from "./vectorizer.js";

/** One semantic candidate: the message's rowid and its cosine with the query. */
export interface SemanticHit {
  rowid: number;
  sim: number;
}

const ROW_BYTES = VECTOR_DIM * 4;

/**
 * The message vectors of ONE database, held in memory so recall() does not
 * re-read every blob from SQLite on each query (docs/EXPERIMENTO-RUST.md §0:
 * that read was 59 % of recall() at 100k messages).
 *
 * Layout (variant N1 of that experiment): a contiguous Float32Array of
 * n × 256, plus the rowid and an interned chat id per row. Rows are not kept
 * in rowid order (a delete moves the last row into the hole), so ties are
 * broken by rowid explicitly. `topK` returns exactly what the SQLite scan +
 * stable sort + slice did: the same `cosine()` over the same float32 values
 * (bit-identical similarities), ordered by (sim desc, rowid asc).
 *
 * It knows nothing about SQLite: the Store owns it and keeps it in sync.
 */
export class VectorIndex {
  private matrix: Float32Array;
  private rowids: Float64Array;
  private chats: Int32Array;
  private readonly slotOf = new Map<number, number>();
  private readonly chatIds = new Map<string, number>();
  private n = 0;

  constructor(initialCapacity = 0) {
    const cap = Math.max(16, initialCapacity);
    this.matrix = new Float32Array(cap * VECTOR_DIM);
    this.rowids = new Float64Array(cap);
    this.chats = new Int32Array(cap);
  }

  get size(): number {
    return this.n;
  }

  /** Bytes held by the typed arrays (the bulk of the footprint). */
  get bytes(): number {
    return this.matrix.byteLength + this.rowids.byteLength + this.chats.byteLength;
  }

  /**
   * Insert or replace the vector of `rowid`. `vec` is the stored blob (or a
   * Float32Array). A blob shorter than 256 floats is dropped: production's
   * cosine over it is NaN, which never passes the similarity floor.
   */
  upsert(rowid: number, chatJid: string, vec: Uint8Array | Float32Array): void {
    const bytes = vec instanceof Float32Array ? new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength) : vec;
    if (bytes.byteLength < ROW_BYTES) {
      this.remove(rowid);
      return;
    }
    let slot = this.slotOf.get(rowid);
    if (slot === undefined) {
      if (this.n === this.rowids.length) this.grow();
      slot = this.n++;
      this.slotOf.set(rowid, slot);
      this.rowids[slot] = rowid;
    }
    let chat = this.chatIds.get(chatJid);
    if (chat === undefined) this.chatIds.set(chatJid, (chat = this.chatIds.size));
    this.chats[slot] = chat;
    new Uint8Array(this.matrix.buffer, slot * ROW_BYTES, ROW_BYTES).set(bytes.subarray(0, ROW_BYTES));
  }

  remove(rowid: number): void {
    const slot = this.slotOf.get(rowid);
    if (slot === undefined) return;
    this.slotOf.delete(rowid);
    const last = --this.n;
    if (slot !== last) {
      const moved = this.rowids[last]!;
      this.rowids[slot] = moved;
      this.chats[slot] = this.chats[last]!;
      this.matrix.copyWithin(slot * VECTOR_DIM, last * VECTOR_DIM, (last + 1) * VECTOR_DIM);
      this.slotOf.set(moved, slot);
    }
  }

  private grow(): void {
    const cap = Math.ceil(this.rowids.length * 1.5) + 1024;
    const matrix = new Float32Array(cap * VECTOR_DIM);
    matrix.set(this.matrix.subarray(0, this.n * VECTOR_DIM));
    const rowids = new Float64Array(cap);
    rowids.set(this.rowids.subarray(0, this.n));
    const chats = new Int32Array(cap);
    chats.set(this.chats.subarray(0, this.n));
    this.matrix = matrix;
    this.rowids = rowids;
    this.chats = chats;
  }

  /**
   * Up to `k` rows (of one chat, or all) with cosine > `minSim`, ordered by
   * (sim desc, rowid asc), via a bounded heap instead of sorting everything.
   */
  topK(query: Float32Array, chatJid: string | undefined, k: number, minSim: number): SemanticHit[] {
    let chat = -1;
    if (chatJid !== undefined) {
      const c = this.chatIds.get(chatJid);
      if (c === undefined) return [];
      chat = c;
    }
    if (k <= 0) return [];
    const sims = new Float64Array(k);
    const ids = new Float64Array(k);
    // Root = the worst kept hit: lower sim, or equal sim and higher rowid.
    const worse = (a: number, b: number) => sims[a]! < sims[b]! || (sims[a] === sims[b] && ids[a]! > ids[b]!);
    const swap = (a: number, b: number) => {
      const s = sims[a]!, r = ids[a]!;
      sims[a] = sims[b]!; ids[a] = ids[b]!;
      sims[b] = s; ids[b] = r;
    };
    const { matrix, rowids, chats, n } = this;
    let size = 0;
    for (let i = 0; i < n; i++) {
      if (chat >= 0 && chats[i] !== chat) continue;
      const s = cosine(query, matrix.subarray(i * VECTOR_DIM, (i + 1) * VECTOR_DIM));
      if (!(s > minSim)) continue;
      const rowid = rowids[i]!;
      if (size < k) {
        sims[size] = s; ids[size] = rowid;
        let c = size++;
        while (c > 0) {
          const p = (c - 1) >> 1;
          if (worse(c, p)) { swap(c, p); c = p; } else break;
        }
      } else if (s > sims[0]! || (s === sims[0] && rowid < ids[0]!)) {
        sims[0] = s; ids[0] = rowid;
        let p = 0;
        for (;;) {
          const l = 2 * p + 1, r = l + 1;
          let w = p;
          if (l < size && worse(l, w)) w = l;
          if (r < size && worse(r, w)) w = r;
          if (w === p) break;
          swap(p, w); p = w;
        }
      }
    }
    const out: SemanticHit[] = [];
    for (let j = 0; j < size; j++) out.push({ rowid: ids[j]!, sim: sims[j]! });
    out.sort((a, b) => b.sim - a.sim || a.rowid - b.rowid);
    return out;
  }
}

/**
 * The pre-index semantic stage, unchanged: scan rows in SQLite order (rowid
 * asc), keep sim > minSim, stable sort by sim desc, first k. It is the
 * fallback with the index switched off, and the reference the tests hold
 * the index to.
 */
export function scanTopK(
  rows: Iterable<{ rowid: number; vec: Uint8Array }>,
  query: Float32Array,
  k: number,
  minSim: number
): SemanticHit[] {
  const scored: SemanticHit[] = [];
  for (const row of rows) {
    const sim = cosine(query, new Float32Array(row.vec.buffer, row.vec.byteOffset, row.vec.byteLength / 4));
    if (sim > minSim) scored.push({ rowid: row.rowid, sim });
  }
  scored.sort((a, b) => b.sim - a.sim);
  return scored.slice(0, k);
}
