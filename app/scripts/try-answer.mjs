// 검색 → 프롬프트 → 스트리밍 답변을 Node에서 한 번에 확인한다. 브라우저 앱과 같은 모듈을 쓴다.
// 사용: PF_LLM_URL=https://xxxx.ngrok-free.app [PF_LLM_KEY=...] node scripts/try-answer.mjs "질문1" "질문2" ...
// PF_THINK=1 이면 생각(thinking) 단계를 켠다.
// 주소·키는 환경 변수로만 받는다(코드·저장소에 넣지 않음).
import { pipeline } from '@huggingface/transformers'
import { readFileSync } from 'node:fs'
import { buildBm25 } from '../src/lib/bm25.ts'
import { retrieve, DEFAULT_TOP_N } from '../src/lib/pipeline.ts'
import { buildMessages, citedIds, needsCitationRetry, retryMessages } from '../src/lib/prompt.ts'
import { streamChat } from '../src/lib/llm.ts'

const cfg = {
  baseUrl: process.env.PF_LLM_URL ?? '',
  apiKey: process.env.PF_LLM_KEY ?? '',
  model: process.env.PF_LLM_MODEL ?? 'cyankiwi/Qwen3.5-4B-AWQ-4bit',
}
if (!cfg.baseUrl) throw new Error('PF_LLM_URL 환경 변수가 필요합니다')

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

for (const question of process.argv.slice(2)) {
  const v = Array.from((await ex(`task: search result | query: ${question}`, { pooling: 'mean', normalize: true })).data)
  const r = await retrieve(question, v, store, bm25, byId, { hybrid: true, rerank: true, topN: DEFAULT_TOP_N })
  const ids = r.final.map((c) => c.chunk.id)
  console.log(`\n### ${question}\n근거: ${ids.join(', ')}${r.weak ? '  (근거 약함)' : ''}`)
  const t0 = Date.now()
  let first = 0
  const allowed = new Set(ids)
  const messages = buildMessages(question, r.final.map((c) => c.chunk), r.weak)
  const write = (d) => {
    if (!first) first = Date.now() - t0
    process.stdout.write(d)
  }
  let answer = await streamChat(cfg, messages, write, undefined, { thinking: process.env.PF_THINK === '1' })
  if (needsCitationRetry(answer, allowed)) {
    console.log('\n--- 출처 없음 → 재생성 ---')
    answer = await streamChat(cfg, retryMessages(messages, answer), write, undefined, { thinking: process.env.PF_THINK === '1' })
  }
  console.log(`\n→ 인용: ${citedIds(answer, allowed).join(', ') || '(없음)'} · 첫 토큰 ${first}ms · 전체 ${Date.now() - t0}ms`)
}
