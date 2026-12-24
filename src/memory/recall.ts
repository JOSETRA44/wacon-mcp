import type { Store, MessageRow } from "../core/store.js";
import { vectorize, cosine, fromBlob } from "./vectorizer.js";

export interface RecallHit {
  message: MessageRow;
  score: number;
  matchedBy: ("keyword" | "semantic" | "recency")[];
}

export interface EpisodeHit {
  id: number;
  chat_jid: string;
  start_ts: number;
  end_ts: number;
  message_count: number;
  summary: string;
  similarity: number;
}

export interface RecallResult {
  messages: RecallHit[];
  episodes: EpisodeHit[];
}

/**
 * Knobs of the fusion. The retrieval bench (tests/rag-bench.test.ts,
 * docs/EXPERIMENTO-RAG.md) measures alternatives against a fixture with known
 * answers. Change the defaults only when a candidate passes a rule sealed
 * there before measuring.
 */
export interface RecallTuning {
  /** Weight of the FTS5 keyword rank in the RRF sum. */
  keywordWeight: number;
  /** Weight of the hashed-vector (cosine) rank. */
  semanticWeight: number;
  /** Weight of the recency rank over the candidate union (a tie-breaker). */
  recencyWeight: number;
  /** RRF constant: lower values reward the top ranks more. */
  rrfK: number;
  /** Cosine floor for a message to enter the semantic candidate list. */
  semanticMinSim: number;
  /** FTS5 term semantics: every quoted term must match ("all") or any of them ("any"). */
  keywordMatch: "all" | "any";
  /** Order of FTS5 candidates before ranking: newest first ("recent") or BM25 ("bm25"). */
  keywordOrder: "recent" | "bm25";
}

/**
 * Adopted 2026-12-24 (candidate C2 of docs/EXPERIMENTO-RAG.md; it passed every
 * criterion of the sealed rule). Before: recencyWeight 0.5, rrfK 60, FTS
 * "all"/"recent". Any-term FTS ranked by BM25 gives long `situation` queries
 * keyword candidates at all (with "all" they almost never matched), and the
 * recency term lost more than it won on the bank, temporal queries included.
 */
export const DEFAULT_RECALL_TUNING: Readonly<RecallTuning> = Object.freeze({
  keywordWeight: 1,
  semanticWeight: 1,
  recencyWeight: 0,
  rrfK: 10,
  semanticMinSim: 0.08,
  keywordMatch: "any",
  keywordOrder: "bm25",
});

/**
 * Hybrid retrieval over the message history:
 *   1. keyword candidates from FTS5 (any term, BM25 order by default)
 *   2. semantic candidates from hashed-feature vectors (cosine order)
 *   3. optional recency ranking over the union (weight 0 by default)
 * fused with Reciprocal Rank Fusion — robust without score calibration.
 * Episode summaries written by agents are searched semantically as well,
 * so consolidated memories surface next to raw messages.
 */
export function recall(
  store: Store,
  query: string,
  opts: { chatJid?: string; limit?: number; tuning?: Partial<RecallTuning> } = {}
): RecallResult {
  const limit = opts.limit ?? 12;
  const t: RecallTuning = { ...DEFAULT_RECALL_TUNING, ...opts.tuning };
  const RRF_K = t.rrfK;
  const queryVec = vectorize(query);

  // 1) keyword candidates
  const ftsRows = store.searchMessages(query, {
    chatJid: opts.chatJid,
    limit: 150,
    match: t.keywordMatch,
    order: t.keywordOrder,
  });
  const keywordRank = new Map<string, number>();
  ftsRows.forEach((m, i) => keywordRank.set(`${m.chat_jid}|${m.id}`, i));

  // 2) semantic candidates (brute-force cosine over stored vectors). Measured
  //    2026-12-24 on a 1.5-CPU VM: the whole recall() over ~23k messages takes
  //    p50 ~72 ms, p95 ~160 ms (docs/EXPERIMENTO-RAG.md).
  const vecRows = store.vectorCandidates(opts.chatJid);
  const scored: { key: string; rowid: number; sim: number; ts: number }[] = [];
  for (const row of vecRows) {
    const sim = cosine(queryVec, fromBlob(row.vec));
    if (sim > t.semanticMinSim) scored.push({ key: "", rowid: row.rowid, sim, ts: row.timestamp });
  }
  scored.sort((a, b) => b.sim - a.sim);
  const topSemantic = scored.slice(0, 150);
  const semanticMsgs = store.messagesByRowids(topSemantic.map((s) => s.rowid));
  const semanticRank = new Map<string, number>();
  const rowidToKey = new Map<number, string>();
  semanticMsgs.forEach((m) => rowidToKey.set(m.rowid, `${m.chat_jid}|${m.id}`));
  topSemantic.forEach((s, i) => {
    const key = rowidToKey.get(s.rowid);
    if (key) semanticRank.set(key, i);
  });

  // 3) union + recency rank + RRF fusion
  const byKey = new Map<string, MessageRow>();
  for (const m of ftsRows) byKey.set(`${m.chat_jid}|${m.id}`, m);
  for (const m of semanticMsgs) byKey.set(`${m.chat_jid}|${m.id}`, m);

  const union = [...byKey.entries()];
  const recencyOrder = union
    .slice()
    .sort((a, b) => b[1].timestamp - a[1].timestamp)
    .map(([key]) => key);
  const recencyRank = new Map<string, number>();
  recencyOrder.forEach((key, i) => recencyRank.set(key, i));

  const hits: RecallHit[] = union.map(([key, message]) => {
    const matchedBy: RecallHit["matchedBy"] = [];
    let score = 0;
    const kw = keywordRank.get(key);
    if (kw !== undefined && t.keywordWeight > 0) {
      score += t.keywordWeight / (RRF_K + kw);
      matchedBy.push("keyword");
    }
    const sem = semanticRank.get(key);
    if (sem !== undefined && t.semanticWeight > 0) {
      score += t.semanticWeight / (RRF_K + sem);
      matchedBy.push("semantic");
    }
    const rec = recencyRank.get(key)!;
    score += t.recencyWeight / (RRF_K + rec); // recency is a tie-breaker
    if (rec < 20 && t.recencyWeight > 0) matchedBy.push("recency");
    return { message, score, matchedBy };
  });
  hits.sort((a, b) => b.score - a.score);

  // 4) episode summaries, semantically
  const episodes: EpisodeHit[] = [];
  for (const ep of store.episodesWithSummaries(opts.chatJid)) {
    const sim = cosine(queryVec, fromBlob(ep.summary_vec));
    if (sim > 0.12) {
      episodes.push({
        id: ep.id,
        chat_jid: ep.chat_jid,
        start_ts: ep.start_ts,
        end_ts: ep.end_ts,
        message_count: ep.message_count,
        summary: ep.summary,
        similarity: Number(sim.toFixed(3)),
      });
    }
  }
  episodes.sort((a, b) => b.similarity - a.similarity);

  return { messages: hits.slice(0, limit), episodes: episodes.slice(0, 3) };
}
