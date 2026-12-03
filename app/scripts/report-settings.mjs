// 설정별 성능 비교표를 만든다: 답변 평가(answers-*-<라벨>.json)와 검색 비교(retrieval-grid.json)를 읽어
// ../eval/results/settings-comparison.md 로 쓴다. 같은 라벨이 여러 번 있으면 가장 최근 것을 쓴다.
// 사용: node scripts/report-settings.mjs
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'

const DIR = '../eval/results'
const BASELINE = ['set-baseline', '현재 설정 (하이브리드+재순위, top 6, 규칙 프롬프트, 출처 재시도)']
const SETTINGS = [
  BASELINE,
  ['set-vector', '검색: 벡터만, 재순위 없음'],
  ['set-top3', '근거 개수: top 3'],
  ['set-top8', '근거 개수: top 8'],
  ['set-basic-prompt', '프롬프트: 규칙 없는 기본 프롬프트, 재시도 없음'],
]
const CYCLES = [
  ['set-baseline', '사이클 2 전 (기존 프롬프트)'],
  ['cycle2', '사이클 2 (범위 구분·단정 금지 + "질문에 답하는 문장만")'],
  ['cycle2b', '사이클 2b (범위 구분·단정 금지 + 3~6문장, 조건·예외 유지)'],
  ['cycle2b-fast', '사이클 2b + 빠른 재순위 (후보 각 5개, 384토큰)'],
]
const ENGINES = [
  ['set-baseline', 'Qwen 답변 + Qwen 판정 (기존 프롬프트)'],
  ['eng-qwen-gemjudge', '같은 Qwen 답변 + Gemini 판정 (다시 판정)'],
  ['cycle2', 'Qwen 답변 + Qwen 판정 (사이클 2 프롬프트)'],
  ['eng-gemini', 'Gemini 답변 + Gemini 판정 (사이클 2 프롬프트)'],
]

// 사람(수동 검수) 판정. 같은 답변을 다시 판정한 파일은 원래 파일의 사람 판정을 쓴다.
const human = existsSync(`${DIR}/human-verdicts.json`) ? JSON.parse(readFileSync(`${DIR}/human-verdicts.json`, 'utf8')).runs : {}
const humanFor = (file, from) => Object.values(human).find((h) => h.file === file || h.file === from)

const latest = (label) =>
  readdirSync(DIR)
    .filter((f) => f.startsWith('answers-') && f.endsWith(`-${label}.json`))
    .sort()
    .pop()

const ratio = (a, b) => (b ? `${a}/${b} (${Math.round((a / b) * 100)}%)` : '-')
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0)

function summarize([label, desc]) {
  const file = latest(label)
  if (!file) return null
  const { rows, settings, model, judgeModel, rejudgedFrom } = JSON.parse(readFileSync(`${DIR}/${file}`, 'utf8'))
  const h = humanFor(file, rejudgedFrom)
  const hp = h ? rows.filter((r) => h.pass[r.id] !== undefined) : []
  const agree = hp.filter((r) => r.judge && (r.judge.score >= 4) === h.pass[r.id])
  const ok = rows.filter((r) => r.answer !== undefined)
  const judged = rows.filter((r) => r.judge)
  const inRows = rows.filter((r) => r.category === 'in')
  const outRows = rows.filter((r) => r.category === 'out')
  const withExp = rows.filter((r) => r.expected.length)
  return {
    label,
    desc,
    file,
    settings,
    model,
    judgeModel: judgeModel ?? model,
    n: rows.length,
    coverage: ratio(sum(ok, (r) => r.coverage?.sourced ?? 0), sum(ok, (r) => r.coverage?.total ?? 0)),
    inCited: ratio(inRows.filter((r) => r.cited?.length).length, inRows.length),
    outRefusal: ratio(outRows.filter((r) => r.judge?.refusal).length, outRows.length),
    fluent: ratio(judged.filter((r) => r.judge.fluent).length, judged.length),
    grounded: ratio(judged.filter((r) => r.judge.grounded).length, judged.length),
    noHalluc: ratio(judged.filter((r) => r.judge.noHalluc).length, judged.length),
    criteriaMet: ratio(judged.filter((r) => r.judge.criteriaMet).length, judged.length),
    passed: ratio(judged.filter((r) => r.judge.score >= 4).length, judged.length),
    humanPass: h ? ratio(hp.filter((r) => h.pass[r.id]).length, hp.length) : '-',
    agreement: h ? ratio(agree.length, hp.filter((r) => r.judge).length) : '-',
    score: judged.length ? (sum(judged, (r) => r.judge.score) / judged.length).toFixed(2) : '-',
    retried: rows.filter((r) => r.retried).length,
    evidence: withExp.length ? (sum(withExp, (r) => r.sources.filter((id) => r.expected.includes(id)).length / r.expected.length) / withExp.length).toFixed(2) : '-',
    genSec: ok.length ? (sum(ok, (r) => r.genMs ?? 0) / ok.length / 1000).toFixed(1) : '-',
    judgeSec: judged.length ? (sum(judged, (r) => r.judgeMs ?? 0) / judged.length / 1000).toFixed(1) : '-',
    fails: rows.filter((r) => r.genError || (r.answer !== undefined && !r.judge)).length,
  }
}

const out = []

/** Answer-quality table for a list of runs. `withEngine` adds model columns and judge time. */
function qualityTable(runs, { withEngine = false } = {}) {
  if (!runs.length) {
    out.push('_아직 결과가 없습니다._', '')
    return
  }
  const engineHead = withEngine ? ' 답변 모델 | 판정 모델 |' : ''
  const engineRule = withEngine ? '---|---|' : ''
  out.push(`| 설정 |${engineHead} **사람 판정 합격** | 판정·사람 일치 | 출처 문장 | 자료 안 답에 출처 | 자료 밖 거절 | 유창함 | 근거성 | 지어냄 없음 | 합격 기준 | 4점 이상 | 평균 점수 | 기대 조각 커버율 | 출처 재생성 | 평균 생성 시간 |${withEngine ? ' 평균 판정 시간 |' : ''}`)
  out.push(`|---|${engineRule}---|---|---|---|---|---|---|---|---|---|---|---|---|---|${withEngine ? '---|' : ''}`)
  for (const r of runs) {
    const engine = withEngine ? ` \`${r.model}\` | \`${r.judgeModel}\` |` : ''
    out.push(`| ${r.desc} |${engine} ${r.humanPass} | ${r.agreement} | ${r.coverage} | ${r.inCited} | ${r.outRefusal} | ${r.fluent} | ${r.grounded} | ${r.noHalluc} | ${r.criteriaMet} | ${r.passed} | ${r.score} | ${r.evidence} | ${r.retried} | ${r.genSec}초 |${withEngine ? ` ${r.judgeSec}초 |` : ''}`)
  }
  out.push('', '원본 결과 파일:', ...runs.map((r) => `- ${r.desc}: [${r.file}](${r.file})${r.fails ? ` (생성·판정 실패 ${r.fails}개)` : ''}`), '')
}

const pick = (list) => list.map(summarize).filter(Boolean)

out.push('# 설정별 성능 비교', '')
out.push(`만든 때: ${new Date().toISOString().slice(0, 10)}. 질문 세트: [questions.json](../questions.json) 15개 + [calibration.json](../calibration.json) 30개 = 45문항 (자료 안·경계·자료 밖).`, '')
out.push('표의 항목:', '')
out.push('- **출처 문장**: 출처가 필요한 내용 문장 중 근거 조각 ID가 붙은 비율. 코드로 셉니다.')
out.push('- **유창함**: 자동 판정의 `fluent`. 사실·출처와 상관없이 글이 자연스러운지만 봅니다. 출처 문장 비율과 따로 읽어야 합니다.')
out.push('- **근거성·지어냄 없음·합격 기준·점수**: 자동 판정(참고용). 점수는 판정 항목에서 코드로 계산하고, 4점 이상을 합격으로 셉니다.')
out.push('- **기대 조각 커버율**: 질문마다 정해 둔 기대 근거 조각 중 모델에게 실제로 넘어간 비율(검색 단계 성능).')
out.push('- **사람 판정 합격**: 답을 하나씩 직접 읽고 합격 기준을 채웠는지 본 결과([human-verdicts.json](human-verdicts.json)). 수동 검수한 실행에만 있습니다. **판정·사람 일치**: 판정 모델의 4점 이상 여부가 사람 판정과 같은 비율.')
out.push('- Gemini 실행의 생성·판정 시간에는 무료 한도 때문에 넣은 요청 간격(4초)이 들어 있습니다(다시 판정한 행의 판정 시간은 뺐음).', '')

out.push('## 1. 답변 품질: 설정을 하나씩 바꿨을 때', '')
out.push('한 번에 한 가지만 바꿨습니다. 생성·판정 모델은 모두 `cyankiwi/Qwen3.5-4B-AWQ-4bit`(Colab vLLM)입니다.', '')
qualityTable(pick(SETTINGS))

out.push('## 2. 개선 사이클: 실패 분석 전후', '')
out.push('실패 분석([검토 메모](review-2026-12-03T07-19-46-set-baseline.md))에서 가장 큰 원인으로 나온 "경계 질문에서 자료 밖 단정·범위 구분 누락"을 프롬프트 규칙으로 고친 뒤, 같은 45문항을 다시 돌렸습니다. 나머지 설정은 같습니다.', '')
qualityTable(pick(CYCLES))

out.push('## 3. 엔진 비교: Qwen(Colab) 과 Gemini', '')
out.push('검색·재시도 설정은 1번 표의 현재 설정과 같습니다. 답변 엔진은 같은 프롬프트끼리 비교합니다(Gemini는 사이클 2 프롬프트로 돌렸으므로 Qwen 사이클 2 행과 비교). "다시 판정" 행은 기존 Qwen 답변을 그대로 두고 판정 모델만 Gemini로 바꾼 결과라, 판정 모델끼리의 차이를 보여 줍니다.', '')
qualityTable(pick(ENGINES), { withEngine: true })

out.push('## 4. 검색 설정 (모델 서버 없이, 45문항)', '')
if (existsSync(`${DIR}/retrieval-grid.json`)) {
  const { rows } = JSON.parse(readFileSync(`${DIR}/retrieval-grid.json`, 'utf8'))
  out.push('- **기대 조각 커버율**: 기대 근거 조각 중 최종 근거에 들어간 비율의 평균. **1개 이상**: 기대 조각이 하나라도 들어간 질문 수.')
  out.push('- **"약함" 탐지/오탐**: 가장 높은 재순위 점수가 0.1 미만(재순위 없으면 코사인 0.55 미만)이라 약한 근거 경고("이 질문에 딱 맞는 문서를 못 찾았어요")가 붙은 질문 수.', '')
  out.push('| 검색 방식 | top-N | 기대 조각 커버율 | 기대 조각 1개 이상 | 1위가 기대 조각 | 평균 근거 수 | 자료 밖 "약함" 탐지 | 자료 안 "약함" 오탐 |')
  out.push('|---|---|---|---|---|---|---|---|')
  const f = (w) => (w ? `${w.weak}/${w.n}` : '-')
  for (const r of rows) {
    out.push(`| ${r.method} | ${r.topN} | ${r.coverage.toFixed(2)} | ${r.hit}/${r.withExpected} | ${r.top1}/${r.withExpected} | ${r.meanChunks} | ${f(r.weak.out)} | ${f(r.weak.in)} |`)
  }
  out.push('')
} else out.push('_검색 비교 결과(retrieval-grid.json)가 없습니다._', '')

out.push('## 5. 재순위 속도: 후보 수와 입력 길이 (모델 서버 없이, 45문항)', '')
if (existsSync(`${DIR}/rerank-speed.json`)) {
  const speed = JSON.parse(readFileSync(`${DIR}/rerank-speed.json`, 'utf8'))
  const rows = speed.rows ?? speed
  out.push('브라우저에서 검색·재순위가 20초 넘게 걸려, 재순위에 넣는 후보 수(벡터·BM25 각 N개)와 입력 길이(토큰)를 줄여 봤습니다. 하이브리드+재순위, top 6. 시간은 Node에서 잰 질문당 중앙값이고, 배율은 각 10개·512토큰 대비입니다. 앱 기본값은 각 5개·384토큰입니다([사이클 2b + 빠른 재순위 검수](review-2026-12-03T08-59-29-cycle2b-fast.md): 사람 판정 32/45, 바꾸기 전 33/45).', '')
  out.push('| 후보(각) | 입력 길이 | 평균 후보 수 | 재순위 시간 | 빨라진 배율 | 기대 조각 커버율 | 1위가 기대 조각 | 최종 근거가 기존과 같음 | 자료 밖 "약함" 탐지 | 자료 안 "약함" 오탐 |')
  out.push('|---|---|---|---|---|---|---|---|---|---|')
  const f = (w) => (w ? `${w.weak}/${w.n}` : '-')
  for (const r of rows) {
    const mark = r.perSource === 5 && r.maxLength === 384 ? ' (앱 기본값)' : ''
    out.push(`| ${r.perSource}${mark} | ${r.maxLength} | ${r.meanCandidates} | ${r.medianMs}ms | ${r.speedup}배 | ${r.coverage.toFixed(2)} | ${r.top1}/${r.withExpected} | ${r.sameAsBaseline}/${r.questions} | ${f(r.weak.out)} | ${f(r.weak.in)} |`)
  }
  out.push('')
} else out.push('_재순위 속도 결과(rerank-speed.json)가 없습니다._', '')

writeFileSync(`${DIR}/settings-comparison.md`, out.join('\n'))
console.log(out.join('\n'))
