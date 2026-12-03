// 재순위 후보 비교: 벡터 top-10을 cross-encoder로 재정렬하고 기대 청크 순위와 1위 점수 분리를 본다.
// 사용: node scripts/compare-rerankers.mjs <모델ID> [dtype]
import { pipeline, AutoTokenizer, AutoModelForSequenceClassification } from '@huggingface/transformers'
import { readFileSync } from 'node:fs'

const [modelId, dtype = 'q8'] = process.argv.slice(2)
const vf = JSON.parse(readFileSync('public/vectors.onnx.json', 'utf8'))
const chunks = Object.fromEntries(JSON.parse(readFileSync('public/chunks.json', 'utf8')).map((c) => [c.id, c]))
const qs = JSON.parse(readFileSync('../eval/questions.json', 'utf8'))

const emb = await pipeline('feature-extraction', vf.model, { dtype: vf.dtype })
const tok = await AutoTokenizer.from_pretrained(modelId)
const t0 = Date.now()
const model = await AutoModelForSequenceClassification.from_pretrained(modelId, { dtype })
console.log(`[${modelId}] 로드 ${((Date.now() - t0) / 1000).toFixed(1)}s`)

const sig = (x) => 1 / (1 + Math.exp(-x))
const rows = []
for (const q of qs) {
  const e = (await emb(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })).data
  const cand = vf.vectors
    .map((w, i) => ({ id: vf.ids[i], cos: w.reduce((a, x, j) => a + x * e[j], 0) }))
    .sort((a, b) => b.cos - a.cos)
    .slice(0, 10)
  const t1 = Date.now()
  const inputs = tok(Array(cand.length).fill(q.question), {
    text_pair: cand.map((c) => `${chunks[c.id].section}\n${chunks[c.id].text}`.slice(0, 1500)),
    padding: true,
    truncation: true,
    max_length: 512,
  })
  const { logits } = await model(inputs)
  const ms = Date.now() - t1
  const scored = cand.map((c, i) => ({ ...c, rr: sig(logits.data[i]) })).sort((a, b) => b.rr - a.rr)
  const exp = q.expected_chunks ?? []
  const before = cand.findIndex((c) => exp.includes(c.id)) + 1
  const after = scored.findIndex((c) => exp.includes(c.id)) + 1
  rows.push({ id: q.id, cat: q.category, before, after, top: scored[0].rr, hasExp: exp.length > 0 })
  console.log(q.id, q.category.padEnd(8), 'rank', before || '-', '->', after || '-', '| rr1', scored[0].rr.toFixed(3), scored[0].id, `| ${ms}ms`)
}
const e = rows.filter((r) => r.hasExp)
const hit1 = (k) => e.filter((r) => r[k] === 1).length
console.log(`기대 청크 있는 ${e.length}개: 1위 적중 ${hit1('before')} -> ${hit1('after')}`)
const by = (c) => rows.filter((r) => r.cat === c).map((r) => r.top)
for (const c of ['in', 'boundary', 'out']) {
  const v = by(c)
  console.log(c.padEnd(9), 'rr1 min', Math.min(...v).toFixed(3), 'max', Math.max(...v).toFixed(3))
}
