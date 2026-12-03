// 튜닝용: 질문 15개 × 청크 40개 전체에 대해 코사인·BM25·재순위 점수를 계산해 JSON으로 저장한다.
// 사용: node scripts/score-cache.mjs <출력경로> [질문파일]
import { pipeline } from '@huggingface/transformers'
import { readFileSync, writeFileSync } from 'node:fs'
import { buildBm25, bm25Search } from '../src/lib/bm25.ts'
import { rerankScores } from '../src/lib/rerank.ts'

const out = process.argv[2]
const vf = JSON.parse(readFileSync('public/vectors.onnx.json', 'utf8'))
const chunks = JSON.parse(readFileSync('public/chunks.json', 'utf8'))
const qs = JSON.parse(readFileSync(process.argv[3] ?? '../eval/questions.json', 'utf8'))
const bm = buildBm25(chunks)
const ex = await pipeline('feature-extraction', vf.model, { dtype: vf.dtype })
const result = []
for (const q of qs) {
  const e = (await ex(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })).data
  const cos = vf.vectors.map((w) => w.reduce((a, x, j) => a + x * e[j], 0))
  const bmMap = new Map(bm25Search(bm, q.question, 1000).map((h) => [h.id, h.score]))
  const rr = await rerankScores(q.question, chunks)
  result.push({
    id: q.id, category: q.category, expected: q.expected_chunks ?? [],
    cos, bm25: vf.ids.map((id) => bmMap.get(id) ?? 0), rr,
  })
  console.log(q.id)
}
writeFileSync(out, JSON.stringify({ ids: vf.ids, result }))
