// 임시 실험: 판정 모델이 정답/오답/거절을 제대로 가르는지. NORM=1 이면 유니코드 마이너스(U+2212)를 ASCII '-'로 바꿔 보낸다.
import { readFileSync } from 'node:fs'
import { judgeAnswer } from '../src/lib/judge.ts'

const chunks = Object.fromEntries(JSON.parse(readFileSync('public/chunks.json', 'utf8')).map((c) => [c.id, c]))
const cfg = { baseUrl: process.env.PF_LLM_URL, apiKey: '', model: 'cyankiwi/Qwen3.5-4B-AWQ-4bit' }
const fix = (s) => (process.env.NORM === '1' ? s.replaceAll('−', '-') : s)
const ctx = ['PF-008', 'PF-003', 'PF-004', 'PF-012', 'PF-023', 'PF-022', 'PF-013'].map((id) => ({ ...chunks[id], text: fix(chunks[id].text) }))
const cases = [
  ['틀린 답', '입고 취소는 반대 기록을 남겨 재고를 늘립니다 [PF-003]. 재고 부족 시에는 취소가 거부됩니다 [PF-012].'],
  ['맞는 답', '입고를 취소하면 재고가 줄어듭니다. 구매 상태 전이 표에서 입고완료→입고취소의 재고 영향은 −received_qty이고, 재고가 부족하면 거부됩니다 [PF-022].'],
  ['맞는 답(기호 없음)', '입고를 취소하면 받은 수량(received_qty)만큼 재고가 줄어들고, 재고가 부족하면 거부됩니다 [PF-022].'],
]
for (const [name, ans0] of cases) {
  const ans = fix(ans0)
  const t0 = Date.now()
  const j = await judgeAnswer(cfg, '입고를 취소하면 재고는 어떻게 돼?', ctx, ans, ans.match(/PF-\d{3}/g) ?? [])
  console.log(`${name} ${Date.now() - t0}ms grounded=${j.grounded} noHalluc=${j.noHalluc} score=${j.score} | ${j.comment}`)
}
