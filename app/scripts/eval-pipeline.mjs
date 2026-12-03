// 검색 설정 4종 비교(벡터 / 하이브리드 / 벡터+재순위 / 하이브리드+재순위).
// 사용: node scripts/eval-pipeline.mjs [질문파일] [근거개수]   (기본: ../eval/questions.json, DEFAULT_TOP_N)
import { pipeline } from '@huggingface/transformers'
import { readFileSync } from 'node:fs'
import { buildBm25 } from '../src/lib/bm25.ts'
import { retrieve, DEFAULT_TOP_N } from '../src/lib/pipeline.ts'

const vf = JSON.parse(readFileSync('public/vectors.onnx.json', 'utf8'))
const chunks = JSON.parse(readFileSync('public/chunks.json', 'utf8'))
const byId = new Map(chunks.map((c) => [c.id, c]))
const qs = JSON.parse(readFileSync(process.argv[2] ?? '../eval/questions.json', 'utf8'))
const TOP_N = Number(process.argv[3] ?? DEFAULT_TOP_N)
const bm25 = buildBm25(chunks)
const store = {
  search: (q, k) =>
    vf.vectors
      .map((v, i) => ({ chunk: byId.get(vf.ids[i]), score: v.reduce((a, x, j) => a + x * q[j], 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k),
}
const ex = await pipeline('feature-extraction', vf.model, { dtype: vf.dtype })
const CONFIGS = [
  ['벡터', { hybrid: false, rerank: false }],
  ['하이브리드', { hybrid: true, rerank: false }],
  ['벡터+재순위', { hybrid: false, rerank: true }],
  ['하이브리드+재순위', { hybrid: true, rerank: true }],
]
const withExp = qs.filter((q) => (q.expected_chunks ?? []).length)
const stat = {}
const weakByCat = {}
for (const q of qs) {
  const v = Array.from((await ex(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })).data)
  const exp = q.expected_chunks ?? []
  const line = [q.id, q.category.padEnd(8)]
  for (const [name, o] of CONFIGS) {
    const r = await retrieve(q.question, v, store, bm25, byId, { ...o, topN: TOP_N })
    const ids = r.final.map((c) => c.chunk.id)
    const rank = ids.findIndex((id) => exp.includes(id)) + 1
    const candHit = r.candidates.some((c) => exp.includes(c.chunk.id))
    if (exp.length) {
      const s = (stat[name] ??= { top1: 0, top3: 0, top5: 0, cand: 0, cover: 0 })
      if (rank === 1) s.top1++
      if (rank >= 1 && rank <= 3) s.top3++
      if (rank >= 1) s.top5++
      if (candHit) s.cand++
      s.cover += ids.filter((id) => exp.includes(id)).length / exp.length
    }
    ;(weakByCat[name] ??= {})[q.category] ??= []
    weakByCat[name][q.category].push(r.weak)
    line.push(`${name}:${rank || '-'}`)
  }
  console.log(line.join('  '))
}
console.log(`\n기대 청크 있는 ${withExp.length}개 · 최종 근거 기준(상위 ${TOP_N} + 형제 청크)`)
for (const [name] of CONFIGS) {
  const s = stat[name]
  console.log(`${name.padEnd(10)} top1 ${s.top1}  top3 ${s.top3}  근거포함 ${s.top5}  후보포함 ${s.cand}  기대청크 평균 커버율 ${(s.cover / withExp.length).toFixed(2)}`)
}
console.log('\n"근거 약함" 판정 수 (카테고리별 약함/전체)')
for (const [name] of CONFIGS) {
  const w = weakByCat[name]
  console.log(name.padEnd(10), Object.entries(w).map(([c, a]) => `${c} ${a.filter(Boolean).length}/${a.length}`).join('  '))
}
