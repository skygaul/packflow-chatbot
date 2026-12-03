// 이미 만든 답변(answers-*.json)을 다른 판정 모델로 다시 판정한다. 답변은 그대로 두므로 판정 모델끼리만 비교된다.
// 사용: PF_JUDGE_URL=... PF_JUDGE_MODEL=... [PF_JUDGE_KEY=... 또는 node --env-file=...(PF_GEMINI_KEY)] PF_LABEL=이름 node scripts/rejudge.mjs <answers 파일>
// 결과: 같은 폴더에 answers-<시각>-<PF_LABEL>.json. 원래 판정은 행마다 judgeBefore로 남긴다.
import { readFileSync, writeFileSync } from 'node:fs'
import { judgeAnswer } from '../src/lib/judge.ts'
import { LlmError, isGoogle } from '../src/lib/llm.ts'

const [, , file] = process.argv
if (!file) throw new Error('다시 판정할 answers 파일을 주세요')
const judgeCfg = { baseUrl: process.env.PF_JUDGE_URL ?? '', apiKey: process.env.PF_JUDGE_KEY ?? '', model: process.env.PF_JUDGE_MODEL ?? '' }
if (!judgeCfg.baseUrl || !judgeCfg.model) throw new Error('PF_JUDGE_URL, PF_JUDGE_MODEL 환경 변수가 필요합니다')
// Gemini 키는 Google 주소로만 보낸다
if (!judgeCfg.apiKey && isGoogle(judgeCfg.baseUrl)) judgeCfg.apiKey = process.env.PF_GEMINI_KEY ?? ''

const PACE_MS = Number(process.env.PF_PACE_MS ?? 0)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function call(fn) {
  for (let attempt = 0; ; attempt++) {
    if (PACE_MS) await sleep(PACE_MS)
    try {
      return await fn()
    } catch (e) {
      // 429(한도)와 503(일시 과부하)은 기다렸다 다시
      const retryable = e instanceof LlmError && (e.kind === 'rate_limit' || e.status === 503)
      if (!retryable || attempt >= 4) throw e
      const wait = 15000 * 2 ** attempt
      console.log(`  ${e.status}, ${wait / 1000}초 뒤 다시`)
      await sleep(wait)
    }
  }
}

const run = JSON.parse(readFileSync(file, 'utf8'))
const byId = new Map(JSON.parse(readFileSync('public/chunks.json', 'utf8')).map((c) => [c.id, c]))
for (const row of run.rows) {
  if (row.answer === undefined) continue
  row.judgeBefore = row.judge
  delete row.judge
  delete row.judgeError
  try {
    const t0 = Date.now()
    const ctx = row.sources.map((id) => byId.get(id))
    row.judge = await call(() => judgeAnswer(judgeCfg, row.question, ctx, row.answer, row.cited ?? [], { criteria: row.pass }))
    row.judgeMs = Date.now() - t0 - PACE_MS
  } catch (e) {
    row.judgeError = String(e.message ?? e)
  }
  const a = row.judgeBefore
  const b = row.judge
  console.log(row.id, a ? `${a.score}점` : '-', '→', b ? `${b.score}점` : `판정실패 ${row.judgeError?.slice(0, 50)}`)
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const out = file.replace(/answers-.*\.json$/, `answers-${stamp}-${process.env.PF_LABEL ?? 'rejudge'}.json`)
writeFileSync(out, JSON.stringify({ ...run, at: new Date().toISOString(), judgeModel: judgeCfg.model, rejudgedFrom: file.split(/[\\/]/).pop() }, null, 2))
console.log('저장:', out)
