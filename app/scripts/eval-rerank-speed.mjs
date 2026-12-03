// 재순위 속도와 품질: 후보 수(벡터·BM25 각각 몇 개) × 읽는 길이(max_length) 조합을 45문항으로 비교한다. 모델 서버 없이 돈다.
// 사용: node scripts/eval-rerank-speed.mjs [질문파일...]
// 결과: ../eval/results/rerank-speed.json 과 마크다운 표(콘솔)
// 시간은 Node(onnxruntime-node)에서 잰 값이라 브라우저(WASM)와 절대값이 다르다. 조합끼리의 비율을 본다.
import { pipeline } from '@huggingface/transformers'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { buildBm25 } from '../src/lib/bm25.ts'
import { retrieve, DEFAULT_TOP_N } from '../src/lib/pipeline.ts'
import { rerankScores, loadReranker } from '../src/lib/rerank.ts'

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
await loadReranker()

const PER_SOURCE = [10, 7, 5]
const MAX_LENGTH = [512, 384, 256]
const CONFIGS = PER_SOURCE.flatMap((perSource) => MAX_LENGTH.map((maxLength) => ({ perSource, maxLength })))
const key = (c) => `${c.perSource}|${c.maxLength}`

// 첫 호출은 그래프 준비 시간이 섞이므로 버린다
await rerankScores('준비', chunks.slice(0, 4))

const acc = Object.fromEntries(CONFIGS.map((c) => [key(c), { ...c, n: 0, withExp: 0, cover: 0, hit: 0, top1: 0, cands: 0, ms: [], same: 0, weak: {} }]))
for (const q of qs) {
  const v = Array.from((await ex(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })).data)
  const exp = q.expected_chunks ?? []
  let base
  // 조합 순서를 질문마다 돌려서, 캐시·발열 같은 순서 효과가 한쪽에 몰리지 않게 한다
  const order = CONFIGS.map((_, i) => CONFIGS[(i + acc[key(CONFIGS[0])].n) % CONFIGS.length])
  const results = new Map()
  for (const c of order) {
    let ms = 0
    const scorer = async (query, cs) => {
      const t0 = performance.now()
      const s = await rerankScores(query, cs, c.maxLength)
      ms = performance.now() - t0
      return s
    }
    const r = await retrieve(q.question, v, store, bm25, byId, { hybrid: true, rerank: true, topN: DEFAULT_TOP_N, siblings: true, perSource: c.perSource }, scorer)
    results.set(key(c), { r, ms })
  }
  base = results.get('10|512').r.final.map((x) => x.chunk.id)
  for (const c of CONFIGS) {
    const { r, ms } = results.get(key(c))
    const ids = r.final.map((x) => x.chunk.id)
    const a = acc[key(c)]
    a.n++
    a.cands += r.candidates.length
    a.ms.push(ms)
    if (ids.length === base.length && ids.every((id) => base.includes(id))) a.same++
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
  process.stdout.write('.')
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]
const baseMs = median(acc['10|512'].ms)
const rows = Object.values(acc).map((a) => ({
  perSource: a.perSource,
  maxLength: a.maxLength,
  meanCandidates: +(a.cands / a.n).toFixed(1),
  medianMs: Math.round(median(a.ms)),
  speedup: +(baseMs / median(a.ms)).toFixed(2),
  coverage: +(a.cover / a.withExp).toFixed(3),
  hit: a.hit,
  top1: a.top1,
  withExpected: a.withExp,
  sameAsBaseline: a.same,
  questions: a.n,
  weak: a.weak,
}))
mkdirSync('../eval/results', { recursive: true })
writeFileSync('../eval/results/rerank-speed.json', JSON.stringify({ at: new Date().toISOString(), files, note: 'Node(onnxruntime-node) 시간. 브라우저와 절대값이 다르므로 비율로 본다.', rows }, null, 2))

const f = (w) => (w ? `${w.weak}/${w.n}` : '-')
console.log('\n\n| 후보(각각) | 읽는 길이 | 평균 후보 수 | 재순위 시간(중앙값) | 지금 대비 | 기대 조각 커버율 | 1위가 기대 조각 | 지금과 같은 근거 | 자료 밖 "약함" 탐지 | 자료 안 "약함" 오탐 |')
console.log('|---|---|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  console.log(
    `| ${r.perSource} | ${r.maxLength} | ${r.meanCandidates} | ${r.medianMs}ms | ${r.speedup}배 | ${r.coverage.toFixed(2)} | ${r.top1}/${r.withExpected} | ${r.sameAsBaseline}/${r.questions} | ${f(r.weak.out)} | ${f(r.weak.in)} |`,
  )
}
console.log('\n저장: ../eval/results/rerank-speed.json')
