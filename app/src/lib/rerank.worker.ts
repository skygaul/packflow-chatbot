/// <reference lib="webworker" />
// Runs the reranker off the main thread. Scoring 20 question-chunk pairs on WASM took 20–35 s and froze the page
// (clicks and the live clock stopped). In a worker the page stays responsive while it computes.
import { loadReranker, rerankScores, type RerankProgress } from './rerank.ts'
import { hadCacheMiss } from './modelCache.ts'
import type { Chunk } from './types.ts'

export type ToWorker = { type: 'load' } | { type: 'score'; id: number; query: string; chunks: Chunk[] }
export type FromWorker =
  | { type: 'progress'; p: RerankProgress; miss: boolean }
  | { type: 'ready'; miss: boolean }
  | { type: 'load-error'; message: string }
  | { type: 'scores'; id: number; scores: number[] }
  | { type: 'score-error'; id: number; message: string }

const post = (m: FromWorker) => self.postMessage(m)
const msg = (e: unknown) => String((e as Error)?.message ?? e)

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const m = e.data
  if (m.type === 'load') {
    try {
      await loadReranker((p) => post({ type: 'progress', p, miss: hadCacheMiss() }))
      post({ type: 'ready', miss: hadCacheMiss() })
    } catch (err) {
      post({ type: 'load-error', message: msg(err) })
    }
  } else if (m.type === 'score') {
    try {
      post({ type: 'scores', id: m.id, scores: await rerankScores(m.query, m.chunks) })
    } catch (err) {
      post({ type: 'score-error', id: m.id, message: msg(err) })
    }
  }
}
