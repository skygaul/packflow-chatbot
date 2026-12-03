import type { Chunk } from './types.ts'

/** 한국어는 조사가 붙어 어절이 달라지므로, 어절 전체 + 글자 2-gram을 함께 토큰으로 쓴다. */
export function tokenize(s: string): string[] {
  const out: string[] = []
  for (const w of s.toLowerCase().split(/[^\p{L}\p{N}_]+/u)) {
    if (!w) continue
    out.push(w)
    if (/\p{Script=Hangul}/u.test(w) && w.length >= 2) {
      for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2))
    }
  }
  return out
}

export interface Bm25Index {
  docs: { id: string; tf: Map<string, number>; len: number }[]
  df: Map<string, number>
  avgLen: number
}

export function buildBm25(chunks: Chunk[]): Bm25Index {
  const docs = chunks.map((c) => {
    const toks = tokenize(`${c.section} ${c.text}`)
    const tf = new Map<string, number>()
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1)
    return { id: c.id, tf, len: toks.length }
  })
  const df = new Map<string, number>()
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1)
  const avgLen = docs.reduce((a, d) => a + d.len, 0) / docs.length
  return { docs, df, avgLen }
}

export function bm25Search(idx: Bm25Index, query: string, k = 10, k1 = 1.2, b = 0.75) {
  const q = [...new Set(tokenize(query))]
  const N = idx.docs.length
  return idx.docs
    .map((d) => {
      let score = 0
      for (const t of q) {
        const f = d.tf.get(t)
        if (!f) continue
        const n = idx.df.get(t) ?? 0
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
        score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / idx.avgLen))
      }
      return { id: d.id, score }
    })
    .filter((x) => x.score > 0)
    .sort((a, b2) => b2.score - a.score)
    .slice(0, k)
}
