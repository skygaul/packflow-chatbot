// Embedding engine comparison: browser ONNX (q8) vs Ollama embeddinggemma, on the 45 questions. No model server needed.
// Needs a local Ollama with the model pulled: `ollama pull embeddinggemma` (PF_OLLAMA_URL, default http://127.0.0.1:11434).
// Use: node scripts/eval-embed-engines.mjs [question files...]   (default: questions.json + calibration.json)
// Writes: ../eval/results/vectors.ollama.json (chunk vectors, built once) and ../eval/results/embed-engines.json
import { pipeline } from '@huggingface/transformers'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { buildBm25 } from '../src/lib/bm25.ts'
import { retrieve } from '../src/lib/pipeline.ts'

const OLLAMA = (process.env.PF_OLLAMA_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '')
const OLLAMA_MODEL = 'embeddinggemma'
const OLLAMA_FILE = '../eval/results/vectors.ollama.json'

const files = process.argv.slice(2).length ? process.argv.slice(2) : ['../eval/questions.json', '../eval/calibration.json']
const qs = files.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')))
const chunks = JSON.parse(readFileSync('public/chunks.json', 'utf8'))
const byId = new Map(chunks.map((c) => [c.id, c]))
const bm25 = buildBm25(chunks)

// Same prompts as the app (embeddinggemma's document and query formats), so only the engine differs.
const docText = (c) => `title: ${c.section} | text: ${c.text}`
const queryText = (q) => `task: search result | query: ${q}`
const norm = (v) => {
  const n = Math.hypot(...v) || 1
  return v.map((x) => x / n)
}

async function ollamaEmbed(input) {
  const res = await fetch(`${OLLAMA}/api/embed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: OLLAMA_MODEL, input }),
  })
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`)
  return (await res.json()).embeddings.map(norm)
}

// 1. chunk vectors per engine
const onnx = JSON.parse(readFileSync('public/vectors.onnx.json', 'utf8'))
let ollama
if (existsSync(OLLAMA_FILE)) {
  ollama = JSON.parse(readFileSync(OLLAMA_FILE, 'utf8'))
} else {
  const t0 = performance.now()
  const vectors = []
  for (const c of chunks) vectors.push((await ollamaEmbed(docText(c)))[0].map((x) => Math.round(x * 1e6) / 1e6))
  const ms = Math.round(performance.now() - t0)
  ollama = { engine: 'ollama', model: OLLAMA_MODEL, dim: vectors[0].length, ids: chunks.map((c) => c.id), vectors, buildMs: ms }
  writeFileSync(OLLAMA_FILE, JSON.stringify(ollama))
  console.log(`Ollama chunk vectors: ${chunks.length} in ${ms}ms, dim ${ollama.dim}`)
}

const storeOf = (vf) => ({
  search: (q, k) =>
    vf.vectors
      .map((v, i) => ({ chunk: byId.get(vf.ids[i]), score: v.reduce((a, x, j) => a + x * q[j], 0) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k),
})

const ex = await pipeline('feature-extraction', onnx.model, { dtype: onnx.dtype })
await ex(queryText('warm up'), { pooling: 'mean', normalize: true })
await ollamaEmbed(queryText('warm up'))

const ENGINES = [
  ['ONNX (브라우저, q8)', onnx, async (q) => Array.from((await ex(queryText(q), { pooling: 'mean', normalize: true })).data)],
  ['Ollama', ollama, async (q) => (await ollamaEmbed(queryText(q)))[0]],
]
const METHODS = [
  ['벡터', { hybrid: false, rerank: false }],
  ['하이브리드+재순위', { hybrid: true, rerank: true }],
]
const TOP_N = 6

// 2. question vectors once per engine (timed), then the same retrieval code as the app
const acc = {}
const agree = { top1: 0, n: 0 }
for (const q of qs) {
  const exp = q.expected_chunks ?? []
  const firstIds = {}
  for (const [engine, vf, embed] of ENGINES) {
    const t0 = performance.now()
    const v = await embed(q.question)
    const embedMs = performance.now() - t0
    for (const [method, o] of METHODS) {
      const r = await retrieve(q.question, v, storeOf(vf), bm25, byId, { ...o, topN: TOP_N, siblings: true })
      const ids = r.final.map((c) => c.chunk.id)
      const a = (acc[`${engine}|${method}`] ??= { engine, method, n: 0, withExp: 0, cover: 0, hit: 0, top1: 0, embedMs: 0, weak: {} })
      a.n++
      a.embedMs += embedMs
      const w = (a.weak[q.category] ??= { weak: 0, n: 0 })
      w.n++
      if (r.weak) w.weak++
      if (exp.length) {
        a.withExp++
        a.cover += ids.filter((id) => exp.includes(id)).length / exp.length
        if (ids.some((id) => exp.includes(id))) a.hit++
        if (exp.includes(ids[0])) a.top1++
      }
      if (method === '벡터') firstIds[engine] = r.candidates.sort((x, y) => (y.cosine ?? 0) - (x.cosine ?? 0))[0]?.chunk.id
    }
  }
  agree.n++
  if (new Set(Object.values(firstIds)).size === 1) agree.top1++
  process.stdout.write('.')
}

const rows = Object.values(acc).map((a) => ({
  engine: a.engine,
  method: a.method,
  questions: a.n,
  withExpected: a.withExp,
  coverage: +(a.cover / a.withExp).toFixed(3),
  hit: a.hit,
  top1: a.top1,
  queryEmbedMs: Math.round(a.embedMs / a.n),
  weak: a.weak,
}))
writeFileSync(
  '../eval/results/embed-engines.json',
  JSON.stringify({ at: new Date().toISOString(), files, topN: TOP_N, ollamaModel: OLLAMA_MODEL, ollamaBuildMs: ollama.buildMs, vectorTop1Agreement: agree, rows }, null, 2),
)

const f = (x, n) => `${x}/${n}`
console.log(`\n\n| 엔진 | 검색 방식 | 기대 조각 커버율 | 기대 조각 1개 이상 | 1위가 기대 조각 | 질문 임베딩(평균) | 자료 밖 "약함" 탐지 | 자료 안 "약함" 오탐 |`)
console.log('|---|---|---|---|---|---|---|---|')
for (const r of rows) {
  const n = r.withExpected
  console.log(
    `| ${r.engine} | ${r.method} | ${r.coverage.toFixed(2)} | ${f(r.hit, n)} | ${f(r.top1, n)} | ${r.queryEmbedMs}ms | ${f(r.weak.out?.weak ?? 0, r.weak.out?.n ?? 0)} | ${f(r.weak.in?.weak ?? 0, r.weak.in?.n ?? 0)} |`,
  )
}
console.log(`\n벡터 검색 1위 조각이 두 엔진에서 같은 질문: ${agree.top1}/${agree.n}`)
console.log('저장: ../eval/results/embed-engines.json')
