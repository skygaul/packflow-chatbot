// chunks.json -> public/vectors.onnx.json (브라우저와 같은 모델·dtype·프롬프트로 임베딩)
import { pipeline } from '@huggingface/transformers'
import { readFileSync, writeFileSync } from 'node:fs'

const MODEL = 'onnx-community/embeddinggemma-300m-ONNX'
const DTYPE = 'q8'
const chunks = JSON.parse(readFileSync('public/chunks.json', 'utf8'))

const ex = await pipeline('feature-extraction', MODEL, { dtype: DTYPE })
const ids = []
const vectors = []
for (const c of chunks) {
  const out = await ex(`title: ${c.section} | text: ${c.text}`, { pooling: 'mean', normalize: true })
  ids.push(c.id)
  vectors.push(Array.from(out.data).map((x) => Math.round(x * 1e6) / 1e6))
  console.log(c.id, vectors.at(-1).length)
}
writeFileSync(
  'public/vectors.onnx.json',
  JSON.stringify({ engine: 'onnx', model: MODEL, dtype: DTYPE, dim: vectors[0].length, ids, vectors }),
)
console.log('saved', ids.length)
