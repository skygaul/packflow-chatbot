import { AutoTokenizer, AutoModelForSequenceClassification } from '@huggingface/transformers'
import type { Chunk } from './types.ts'
import './modelCache.ts'

export const RERANK_MODEL = 'Horizon-Labs/multilingual-reranker-small'
export const RERANK_DTYPE = 'q8'
/**
 * 후보 중 최고 재순위 점수가 이보다 낮으면 "근거 약함" 경고(차단하지 않음).
 * 보정 질문 30개(eval/calibration.json): 0.1에서 자료 안 오탐 2/15, 자료 밖 탐지 7/8. 실험에서 조정한다.
 * 최종 거절 판단은 프롬프트(LLM)와 자동 판정(refusal)이 맡는다.
 */
export const WEAK_RERANK = 0.1

export interface RerankProgress {
  status: string
  file?: string
  progress?: number
}

let loading: Promise<{ tok: any; model: any }> | null = null

export function loadReranker(onProgress?: (p: RerankProgress) => void) {
  if (!loading) {
    loading = (async () => {
      const progress_callback = (p: RerankProgress) => onProgress?.(p)
      const tok = await AutoTokenizer.from_pretrained(RERANK_MODEL, { progress_callback })
      const model = await AutoModelForSequenceClassification.from_pretrained(RERANK_MODEL, {
        dtype: RERANK_DTYPE,
        progress_callback,
      })
      return { tok, model }
    })()
  }
  return loading
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x))

/**
 * 질문+조각을 몇 토큰까지 읽을지. 계산량은 이 길이보다 빠르게 늘어난다.
 * 512 → 384: 같은 후보에서 1.4배 빠르고 커버율 0.86 → 0.85(eval/results/rerank-speed.json).
 */
export const RERANK_MAX_LENGTH = 384

/** 질문-청크 쌍 점수(0~1). 입력 순서대로 반환한다. */
export async function rerankScores(query: string, chunks: Chunk[], maxLength = RERANK_MAX_LENGTH): Promise<number[]> {
  const { tok, model } = await loadReranker()
  const inputs = tok(Array(chunks.length).fill(query), {
    text_pair: chunks.map((c) => `${c.section}\n${c.text}`.slice(0, 1500)),
    padding: true,
    truncation: true,
    max_length: maxLength,
  })
  const { logits } = await model(inputs)
  return Array.from(logits.data as Float32Array, sigmoid)
}
