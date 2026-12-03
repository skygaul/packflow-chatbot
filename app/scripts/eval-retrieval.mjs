// 기대 근거 청크가 벡터 검색 상위 10개에 들어오는지 확인
import { pipeline } from '@huggingface/transformers'
import { readFileSync } from 'node:fs'

const vf = JSON.parse(readFileSync('public/vectors.onnx.json', 'utf8'))
const qs = JSON.parse(readFileSync('../eval/questions.json', 'utf8'))
const ex = await pipeline('feature-extraction', vf.model, { dtype: vf.dtype })
let n = 0, top1 = 0, any10 = 0
for (const q of qs) {
  const out = await ex(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })
  const v = out.data
  const hits = vf.vectors
    .map((w, i) => ({ id: vf.ids[i], s: w.reduce((a, x, j) => a + x * v[j], 0) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, 10)
  const exp = q.expected_chunks ?? []
  const rank = hits.findIndex((h) => exp.includes(h.id))
  if (exp.length) { n++; if (rank === 0) top1++; if (rank >= 0) any10++ }
  console.log(q.id, q.category.padEnd(8), 'top1=' + hits[0].s.toFixed(3), 'firstExpectedRank=' + (rank < 0 ? '-' : rank + 1), hits.slice(0, 3).map((h) => h.id).join(','), '| exp', exp.join(','))
}
console.log(`기대 청크 있는 질문 ${n}개: 1위 적중 ${top1}, 상위10 적중 ${any10}`)
