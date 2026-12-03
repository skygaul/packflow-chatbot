// 질문 세트를 검색 → 생성 → 자동 판정까지 돌리고 결과를 eval/results/에 저장한다.
// 사용: PF_LLM_URL=https://xxxx.ngrok-free.app node scripts/eval-answers.mjs [질문파일...]
//   기본 질문 파일: ../eval/questions.json ../eval/calibration.json
//   PF_LABEL=이름 을 주면 결과 파일 이름에 붙는다(설정 비교용). 주소·키는 환경 변수로만 받는다.
import { pipeline } from '@huggingface/transformers'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { buildBm25 } from '../src/lib/bm25.ts'
import { retrieve, DEFAULT_TOP_N } from '../src/lib/pipeline.ts'
import { buildMessages, citedIds, needsCitationRetry, retryMessages, sourceCoverage } from '../src/lib/prompt.ts'
import { streamChat } from '../src/lib/llm.ts'
import { judgeAnswer } from '../src/lib/judge.ts'

const cfg = {
  baseUrl: process.env.PF_LLM_URL ?? '',
  apiKey: process.env.PF_LLM_KEY ?? '',
  model: process.env.PF_LLM_MODEL ?? 'cyankiwi/Qwen3.5-4B-AWQ-4bit',
}
if (!cfg.baseUrl) throw new Error('PF_LLM_URL 환경 변수가 필요합니다')
const files = process.argv.slice(2).length ? process.argv.slice(2) : ['../eval/questions.json', '../eval/calibration.json']
const settings = { hybrid: true, rerank: true, topN: DEFAULT_TOP_N, siblings: true }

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

const rows = []
for (const file of files) {
  for (const q of JSON.parse(readFileSync(file, 'utf8'))) {
    const v = Array.from((await ex(`task: search result | query: ${q.question}`, { pooling: 'mean', normalize: true })).data)
    const r = await retrieve(q.question, v, store, bm25, byId, settings)
    const ctx = r.final.map((c) => c.chunk)
    const ids = ctx.map((c) => c.id)
    const row = { id: q.id, category: q.category, question: q.question, pass: q.pass, expected: q.expected_chunks ?? [], sources: ids, weak: r.weak }
    try {
      const t0 = Date.now()
      const allowed = new Set(ids)
      const messages = buildMessages(q.question, ctx, r.weak)
      row.answer = await streamChat(cfg, messages, () => {})
      // Same as the app: one more try when the answer has content but no citation
      if (needsCitationRetry(row.answer, allowed)) {
        row.retried = true
        row.firstAnswer = row.answer
        row.answer = await streamChat(cfg, retryMessages(messages, row.firstAnswer), () => {})
      }
      row.genMs = Date.now() - t0
      row.cited = citedIds(row.answer, allowed)
      row.coverage = sourceCoverage(row.answer, allowed)
    } catch (e) {
      row.genError = String(e.message ?? e)
    }
    if (row.answer !== undefined) {
      try {
        const t0 = Date.now()
        row.judge = await judgeAnswer(cfg, q.question, ctx, row.answer, row.cited, { criteria: q.pass })
        row.judgeMs = Date.now() - t0
      } catch (e) {
        row.judgeError = String(e.message ?? e)
      }
    }
    rows.push(row)
    const j = row.judge
    console.log(
      q.id,
      q.category.padEnd(8),
      row.genError
        ? `생성실패 ${row.genError.slice(0, 60)}`
        : `출처 문장 ${row.coverage.sourced}/${row.coverage.total}${row.retried ? ' (재생성)' : ''}`,
      j ? `| 유창 ${j.fluent ? 'O' : 'X'} 근거 ${j.grounded ? 'O' : 'X'} 지어냄없음 ${j.noHalluc ? 'O' : 'X'} 거절 ${j.refusal ? 'O' : 'X'} 기준 ${j.criteriaMet ? 'O' : 'X'} ${j.score}점` : `| 판정실패 ${row.judgeError?.slice(0, 60) ?? ''}`,
    )
  }
}

// 카테고리별 요약
const pct = (a, b) => (b ? `${a}/${b}` : '-')
const summary = {}
for (const cat of ['in', 'boundary', 'out']) {
  const rs = rows.filter((r) => r.category === cat)
  const js = rs.filter((r) => r.judge)
  summary[cat] = {
    n: rs.length,
    genFail: rs.filter((r) => r.genError).length,
    judgeFail: rs.filter((r) => r.answer !== undefined && !r.judge).length,
    cited: pct(rs.filter((r) => r.cited?.length).length, rs.length),
    refusal: pct(js.filter((r) => r.judge.refusal).length, js.length),
    grounded: pct(js.filter((r) => r.judge.grounded).length, js.length),
    noHalluc: pct(js.filter((r) => r.judge.noHalluc).length, js.length),
    criteriaMet: pct(js.filter((r) => r.judge.criteriaMet).length, js.length),
    meanScore: js.length ? +(js.reduce((a, r) => a + r.judge.score, 0) / js.length).toFixed(2) : null,
  }
}
console.log('\n카테고리별 요약')
console.table(summary)

mkdirSync('../eval/results', { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const out = `../eval/results/answers-${stamp}${process.env.PF_LABEL ? '-' + process.env.PF_LABEL : ''}.json`
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), model: cfg.model, settings, files, summary, rows }, null, 2))
console.log('저장:', out)
