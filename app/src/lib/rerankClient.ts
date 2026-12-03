// Browser side of the reranker worker. Same shape as loadReranker / rerankScores in rerank.ts,
// but the model lives in a Web Worker so scoring does not freeze the page. Node scripts use rerank.ts directly.
import type { RerankProgress } from './rerank.ts'
import type { Chunk } from './types.ts'
import type { FromWorker, ToWorker } from './rerank.worker.ts'

let worker: Worker | null = null
let ready: Promise<void> | null = null
let missed = false
let nextId = 1
const pending = new Map<number, { resolve: (s: number[]) => void; reject: (e: Error) => void }>()
let onProgress: ((p: RerankProgress) => void) | undefined

/** Whether any reranker file was not in the browser cache (i.e. it is being downloaded) */
export const rerankCacheMiss = () => missed

function start(): Worker {
  if (worker) return worker
  worker = new Worker(new URL('./rerank.worker.ts', import.meta.url), { type: 'module' })
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data
    if (m.type === 'progress') {
      missed ||= m.miss
      onProgress?.(m.p)
    } else if (m.type === 'scores') {
      pending.get(m.id)?.resolve(m.scores)
      pending.delete(m.id)
    } else if (m.type === 'score-error') {
      pending.get(m.id)?.reject(new Error(m.message))
      pending.delete(m.id)
    }
  }
  return worker
}

export function loadRerankerInWorker(progress?: (p: RerankProgress) => void): Promise<void> {
  onProgress = progress
  if (!ready) {
    const w = start()
    ready = new Promise<void>((resolve, reject) => {
      const listen = (e: MessageEvent<FromWorker>) => {
        if (e.data.type === 'ready') {
          missed ||= e.data.miss
          w.removeEventListener('message', listen)
          resolve()
        } else if (e.data.type === 'load-error') {
          w.removeEventListener('message', listen)
          ready = null
          reject(new Error(e.data.message))
        }
      }
      w.addEventListener('message', listen)
      w.onerror = (e) => reject(new Error(e.message || '재순위 작업자를 시작하지 못했어요'))
    })
    w.postMessage({ type: 'load' } satisfies ToWorker)
  }
  return ready
}

/** Question-chunk scores (0–1) in input order, computed in the worker */
export async function rerankInWorker(query: string, chunks: Chunk[]): Promise<number[]> {
  await loadRerankerInWorker(onProgress)
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    start().postMessage({ type: 'score', id, query, chunks } satisfies ToWorker)
  })
}
