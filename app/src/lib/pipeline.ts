import { bm25Search, type Bm25Index } from './bm25.ts'
import { rerankScores, WEAK_RERANK } from './rerank.ts'
import type { Chunk } from './types.ts'

export interface Candidate {
  chunk: Chunk
  cosine?: number
  bm25?: number
  /** vector·bm25: 검색으로 찾음. sibling: 같은 섹션의 다른 조각이라 함께 넣음 */
  via: ('vector' | 'bm25' | 'sibling')[]
  rerank?: number
}

export interface SearchOptions {
  hybrid: boolean
  rerank: boolean
  topN: number
  /** 같은 원문 섹션에서 나뉜 청크를 함께 넣는다(기본 켬) */
  siblings?: boolean
  /** 벡터·BM25에서 각각 몇 개씩 후보로 가져올지(기본 5). 재순위 시간은 후보 수에 비례한다. */
  perSource?: number
}

/**
 * 벡터·BM25 후보 기본 개수. 2026-12-03 측정(eval/results/rerank-speed.json, 45문항): 각 10개(합집합 평균 14.5개)에서
 * 각 5개(평균 7.8개)로 줄이고 재순위 읽는 길이를 384로 줄이면 재순위가 2.7배 빠르고 기대 조각 커버율은 0.86 → 0.89.
 */
export const DEFAULT_PER_SOURCE = 5

export interface SearchResult {
  candidates: Candidate[] // 재순위 전 후보(합집합)
  final: Candidate[] // 최종 근거(상위 N + 형제 청크)
  weak: boolean
}

export interface VectorSearcher {
  search(q: number[], k: number): { chunk: Chunk; score: number }[]
}

/** 기본 근거 개수. 질문 45개(15+보정 30)에서 6개 + 형제 확장이 평균 6.4개로 커버율 0.86이었다(5개 0.80, 8개 0.89). */
export const DEFAULT_TOP_N = 6

/** 재순위 점수와 (후보 안에서 0~1로 맞춘) 코사인을 섞는 비율. 질문 15개 격자 탐색에서 0.5~0.7이 안정적이었다. */
export const FUSE_RERANK_WEIGHT = 0.5

/** 벡터 순위와 BM25 순위를 합치는 RRF(Reciprocal Rank Fusion) 상수 */
const RRF_K = 60

/** "기술 명세 › 4. 상태 전이 (구매)" → "기술 명세 › 4. 상태 전이". 한 섹션을 나눈 청크는 끝의 괄호만 다르다. */
export function sectionStem(section: string): string {
  return section.replace(/\s*\([^)]*\)\s*$/, '')
}

/**
 * 고른 청크마다 같은 섹션의 다른 조각을 바로 뒤에 붙인다.
 * 예: 판매 상태 전이(PF-023)가 뽑히면 구매 상태 전이(PF-022)도 넣는다.
 * 표만 있는 조각은 검색 점수가 낮게 나오기 쉬워서, 원문을 고치지 않고 이웃 조각으로 보완한다.
 */
function addSiblings(picked: Candidate[], chunkById: Map<string, Chunk>, cosOf: Map<string, number>, known: Map<string, Candidate>) {
  const groups = new Map<string, Chunk[]>()
  for (const c of chunkById.values()) {
    const s = sectionStem(c.section)
    groups.set(s, [...(groups.get(s) ?? []), c])
  }
  const out: Candidate[] = []
  const seen = new Set<string>()
  for (const p of picked) {
    for (const ch of [p.chunk, ...(groups.get(sectionStem(p.chunk.section)) ?? [])]) {
      if (seen.has(ch.id)) continue
      seen.add(ch.id)
      out.push(ch.id === p.chunk.id ? p : (known.get(ch.id) ?? { chunk: ch, cosine: cosOf.get(ch.id), via: ['sibling'] }))
    }
  }
  return out
}

/**
 * 벡터 상위 perSource개 + (하이브리드면) BM25 상위 perSource개 합집합.
 * 재순위를 끄면 RRF 순서로, 켜면 재순위·코사인을 섞은 점수 순서로 상위 N을 고르고, 형제 청크를 붙인다.
 */
export async function retrieve(
  query: string,
  queryVec: number[],
  store: VectorSearcher,
  bm25: Bm25Index,
  chunkById: Map<string, Chunk>,
  opt: SearchOptions,
  /** Reranker. The app passes one that runs in a Web Worker; Node scripts use the default. */
  scorer: (query: string, chunks: Chunk[]) => Promise<number[]> = rerankScores,
): Promise<SearchResult> {
  const all = store.search(queryVec, Number.MAX_SAFE_INTEGER)
  const cosOf = new Map(all.map((h) => [h.chunk.id, h.score]))
  const map = new Map<string, Candidate & { rrf: number }>()
  const perSource = opt.perSource ?? DEFAULT_PER_SOURCE
  all.slice(0, perSource).forEach((h, i) => {
    map.set(h.chunk.id, { chunk: h.chunk, cosine: h.score, via: ['vector'], rrf: 1 / (RRF_K + i + 1) })
  })
  if (opt.hybrid) {
    bm25Search(bm25, query, perSource).forEach((h, i) => {
      const add = 1 / (RRF_K + i + 1)
      const c = map.get(h.id)
      if (c) {
        c.bm25 = h.score
        c.via.push('bm25')
        c.rrf += add
      } else {
        map.set(h.id, { chunk: chunkById.get(h.id)!, cosine: cosOf.get(h.id), bm25: h.score, via: ['bm25'], rrf: add })
      }
    })
  }
  const candidates = [...map.values()]
  const finish = (ordered: Candidate[], weak: boolean): SearchResult => {
    const top = ordered.slice(0, opt.topN)
    const final = opt.siblings === false ? top : addSiblings(top, chunkById, cosOf, map)
    return { candidates, final, weak }
  }
  if (!opt.rerank) {
    const ordered = [...candidates].sort((a, b) => b.rrf - a.rrf)
    return finish(ordered, Math.max(...candidates.map((c) => c.cosine ?? 0)) < 0.55)
  }
  const scores = await scorer(query, candidates.map((c) => c.chunk))
  candidates.forEach((c, i) => (c.rerank = scores[i]))
  // 재순위만으로 정렬하면 일반 청크(개요·README)가 위로 올라오는 경우가 있어 코사인과 섞는다.
  const cos = candidates.map((c) => c.cosine ?? 0)
  const lo = Math.min(...cos)
  const span = Math.max(...cos) - lo + 1e-9
  const fused = new Map(
    candidates.map((c) => [c, FUSE_RERANK_WEIGHT * c.rerank! + (1 - FUSE_RERANK_WEIGHT) * (((c.cosine ?? 0) - lo) / span)]),
  )
  const ordered = [...candidates].sort((a, b) => fused.get(b)! - fused.get(a)!)
  // 근거 약함 판정은 순서와 무관하게 후보 중 최고 재순위 점수로 한다.
  return finish(ordered, Math.max(...scores) < WEAK_RERANK)
}
