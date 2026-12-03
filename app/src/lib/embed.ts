import { pipeline, type FeatureExtractionPipeline } from '@huggingface/transformers'
import './modelCache.ts'

export const MODEL = 'onnx-community/embeddinggemma-300m-ONNX'
export const DTYPE = 'q8'

// EmbeddingGemma 권장 프롬프트 형식. 문서 쪽(scripts/embed-chunks.mjs)과 반드시 같아야 한다.
export const queryPrompt = (q: string) => `task: search result | query: ${q}`
export const docPrompt = (title: string, text: string) => `title: ${title} | text: ${text}`

export interface Progress {
  status: string
  file?: string
  progress?: number
}

let extractor: Promise<FeatureExtractionPipeline> | null = null
let cached = false

export function loadEmbedder(onProgress?: (p: Progress) => void) {
  if (!extractor) {
    extractor = pipeline('feature-extraction', MODEL, {
      dtype: DTYPE,
      device: 'wasm',
      progress_callback: (p: Progress) => {
        if (p.status === 'download' || p.status === 'progress') cached = false
        onProgress?.(p)
      },
    }) as Promise<FeatureExtractionPipeline>
  }
  return extractor
}

export const wasCached = () => cached

/** 질문을 768차원 L2 정규화 벡터로 변환 */
export async function embedQuery(q: string, onProgress?: (p: Progress) => void) {
  const ex = await loadEmbedder(onProgress)
  const out = await ex(queryPrompt(q), { pooling: 'mean', normalize: true })
  return Array.from(out.data as Float32Array)
}
