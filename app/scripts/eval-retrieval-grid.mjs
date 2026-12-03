// 검색 설정 비교표: 검색 방식 4종 × 근거 개수(top-N) 3·6·8. 모델 서버 없이 돈다.
// 사용: node scripts/eval-retrieval-grid.mjs [질문파일...]   (기본: questions.json + calibration.json, 45문항)
// 결과: ../eval/results/retrieval-grid.json 과 마크다운 표(콘솔)
import { pipeline } from '@huggingface/transformers'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { buildBm25 } from '../src/lib/bm25.ts'
import { retrieve } from '../src/lib/pipeline.ts'

const files = process.argv.slice(2).length ? process.argv.slice(2) : ['../eval/questions.json', '../eval/calibration.json']
const qs = files.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')))
const vf = JSON.parse(readFileSync('public/vectors.onnx.json', 'utf8'))
const chunks = JSON.parse(readFileSync('public/chunks.json', 'utf8'))
const byId = new Map(chunks.map((c) => [c.id, c]))
const bm25 = buildBm25(chunks)
const store = {
  search: (q, k) =>
    vf.vectors
      .map((v, i) => ({ chunk: byId.get(vf.ids[i]), score: v.reduce((a, x, j) => a + x * q[j], 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k),
}
const ex = await pipeline('feature-extraction', vf.model, { dtype: vf.dtype })

const METHODS = [
  ['벡터', { hybrid: false, rerank: false }],
  ['하이브리드', { hybrid: true, rerank: false }],
  ['벡터+재순위', { hybrid: false, rerank: true }],
  ['하이브리드+재순위', { hybrid: true, rerank: true }],
]
const TOP_NS = [3, 6, 8]

const acc = {}
for (const q of qs) {
  const v = Array.from((await ex(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })).data)
  const exp = q.expected_chunks ?? []
  for (const [method, o] of METHODS) {
    for (const topN of TOP_NS) {
      const r = await retrieve(q.question, v, store, bm25, byId, { ...o, topN, siblings: true })
      const ids = r.final.map((c) => c.chunk.id)
      const a = (acc[`${method}|${topN}`] ??= { method, topN, withExp: 0, cover: 0, hit: 0, top1: 0, size: 0, n: 0, weak: {} })
      a.n++
      a.size += ids.length
      const w = (a.weak[q.category] ??= { weak: 0, n: 0 })
      w.n++
      if (r.weak) w.weak++
      if (exp.length) {
        a.withExp++
        a.cover += ids.filter((id) => exp.includes(id)).length / exp.length
        if (ids.some((id) => exp.includes(id))) a.hit++
        if (exp.includes(ids[0])) a.top1++
      }
    }
  }
  process.stdout.write('.')
}

const rows = Object.values(acc).map((a) => ({
  method: a.method,
  topN: a.topN,
  questions: a.n,
  withExpected: a.withExp,
  coverage: +(a.cover / a.withExp).toFixed(3),
  hit: a.hit,
  top1: a.top1,
  meanChunks: +(a.size / a.n).toFixed(1),
  weak: a.weak,
}))
mkdirSync('../eval/results', { recursive: true })
writeFileSync('../eval/results/retrieval-grid.json', JSON.stringify({ at: new Date().toISOString(), files, rows }, null, 2))

const f = (x, n) => `${x}/${n}`
console.log(`\n\n| 검색 방식 | top-N | 기대 조각 커버율 | 기대 조각 1개 이상 | 1위가 기대 조각 | 평균 근거 수 | 자료 밖 "약함" 탐지 | 자료 안 "약함" 오탐 |`)
console.log('|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  const n = r.withExpected
  console.log(
    `| ${r.method} | ${r.topN} | ${r.coverage.toFixed(2)} | ${f(r.hit, n)} | ${f(r.top1, n)} | ${r.meanChunks} | ${f(r.weak.out?.weak ?? 0, r.weak.out?.n ?? 0)} | ${f(r.weak.in?.weak ?? 0, r.weak.in?.n ?? 0)} |`,
  )
}
console.log('\n저장: ../eval/results/retrieval-grid.json')
