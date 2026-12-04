import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { embedQuery, loadEmbedder, type Progress } from './lib/embed.ts'
import { hadCacheMiss } from './lib/modelCache.ts'
import { loadStore, type VectorStore } from './lib/vectorStore.ts'
import { buildBm25 } from './lib/bm25.ts'
import { WEAK_RERANK } from './lib/rerank.ts'
import { loadRerankerInWorker, rerankCacheMiss, rerankInWorker } from './lib/rerankClient.ts'
import { retrieve, DEFAULT_TOP_N, type Candidate } from './lib/pipeline.ts'
import { buildMessages, citedIds, needsCitationRetry, retryMessages, sourceCoverage } from './lib/prompt.ts'
import { checkConnection, isGoogle, streamChat, LlmError, type LlmConfig } from './lib/llm.ts'
import { judgeAnswer, type Judgement } from './lib/judge.ts'
import { agreement, exportFeedback, judgePass, loadFeedback, saveFeedback, upsert, type FeedbackRecord, type Vote } from './lib/feedback.ts'

/** Example questions, in order. Once one is answered, the next one shows. Taken from the answerable eval questions (Q01 to Q06). */
const EXAMPLES = [
  '입고를 취소하면 재고는 어떻게 돼?',
  '재고보다 많은 수량을 출고하면 어떻게 돼?',
  'AI 에이전트는 어떤 작업을 사람 확인 없이 실행해?',
  '일괄 등록에서 같은 송장번호가 있으면 어떻게 처리돼?',
  '사용자마다 데이터는 어떻게 분리돼?',
  '발주서 초안의 추천 수량은 AI가 계산해?',
]

/** Shown as buttons under the greeting until the first question is asked (design/mockups/starter-questions.html). */
const STARTERS = EXAMPLES.slice(0, 3)

/** The first example not yet answered. After all are answered, start over from the top. */
function nextExample(answered: string[]): string {
  const done = new Set(answered.map((s) => s.trim()))
  return EXAMPLES.find((e) => !done.has(e)) ?? EXAMPLES[answered.length % EXAMPLES.length]
}
const DEFAULT_MODEL = 'cyankiwi/Qwen3.5-4B-AWQ-4bit'

/**
 * Two ways to connect (design/mockups/conn-modes.html): a Colab vLLM server behind ngrok, or Gemini with only an API key.
 * Gemini's OpenAI-compatible address is public and the same for everyone, so it is filled in here; the key never is.
 */
type Mode = 'colab' | 'gemini'
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
const GEMINI_MODEL = 'gemini-3.5-flash-lite'
type Conn = { state: 'checking' | 'ok' | 'bad'; text: string } | null
const REPO = 'https://github.com/eple-lab/pack-flow'

type Stage = 'idle' | 'embed' | 'search' | 'generate' | 'retry' | 'judge'
const STAGES: Exclude<Stage, 'idle'>[] = ['embed', 'search', 'generate', 'retry', 'judge']
const STAGE_TEXT: Record<Stage, string> = { idle: '', embed: '임베딩', search: '검색·재순위', generate: '생성', retry: '재생성', judge: '판정' }

// The address and model name are stored only in this browser (localStorage); the key is cleared when the tab closes (sessionStorage).
// They are never put in the code, repository or bundle (PRD §6).
function readStore(k: string, session = false): string {
  try {
    return (session ? sessionStorage : localStorage).getItem(k) ?? ''
  } catch {
    return ''
  }
}
function writeStore(k: string, v: string, session = false) {
  try {
    ;(session ? sessionStorage : localStorage).setItem(k, v)
  } catch {
    /* ignore environments where storage is unavailable */
  }
}

/**
 * Before the two modes existed, Gemini was used by typing its address into the server fields.
 * Move such saved values to the Gemini mode once, so the Colab fields start clean.
 */
function moveSavedGemini() {
  if (!isGoogle(readStore('pf.baseUrl'))) return
  const key = readStore('pf.apiKey', true)
  if (key && !readStore('pf.geminiKey', true)) writeStore('pf.geminiKey', key, true)
  writeStore('pf.baseUrl', '')
  writeStore('pf.apiKey', '', true)
  writeStore('pf.model', DEFAULT_MODEL)
  writeStore('pf.mode', 'gemini')
}

interface Lap {
  name: string
  ms: number
}

interface Turn {
  /** Key for linking human feedback to this answer */
  id: string
  question: string
  answer: string
  sources: Candidate[]
  cited: string[]
  weak: boolean
  status: 'searching' | 'streaming' | 'done' | 'stopped' | 'error'
  error?: string
  laps: Lap[]
  judge?: Judgement
  judgeState?: 'running' | 'done' | 'failed' | 'skipped'
  judgeError?: string
  /** The first answer had content but no citation, so it was generated once more */
  retried?: boolean
  firstAnswer?: string
  settings: { hybrid: boolean; rerank: boolean; topN: number; siblings: boolean; model: string }
}

export default function App() {
  const [vs, setVs] = useState<VectorStore | null>(null)
  const [embReady, setEmbReady] = useState<boolean | string>(false)
  const [rrReady, setRrReady] = useState<boolean | string>(false)
  const [files, setFiles] = useState<Record<string, number>>({})

  const [mode, setModeState] = useState<Mode>(() => {
    moveSavedGemini() // runs before the Colab fields below are read
    return readStore('pf.mode') === 'gemini' ? 'gemini' : 'colab'
  })
  // Each mode keeps its own values and connection result, so switching back and forth loses nothing.
  const [colab, setColab] = useState<LlmConfig>(() => ({
    baseUrl: readStore('pf.baseUrl'),
    apiKey: readStore('pf.apiKey', true),
    model: readStore('pf.model') || DEFAULT_MODEL,
  }))
  const [geminiKey, setGeminiKey] = useState(() => readStore('pf.geminiKey', true))
  const cfgOf = (m: Mode): LlmConfig => (m === 'gemini' ? { baseUrl: GEMINI_URL, apiKey: geminiKey, model: GEMINI_MODEL } : colab)
  const cfg = cfgOf(mode)
  /** The chosen mode has what it needs to send a request (Colab: an address; Gemini: a key). */
  const configured = mode === 'gemini' ? !!geminiKey.trim() : !!colab.baseUrl.trim()
  const [conns, setConns] = useState<Record<Mode, Conn>>({ colab: null, gemini: null })
  const conn = conns[mode]
  const setConn = (m: Mode, c: Conn) => setConns((s) => ({ ...s, [m]: c }))

  const [q, setQ] = useState('')
  const [hybrid, setHybrid] = useState(true)
  const [rerank, setRerank] = useState(true)
  const [topN, setTopN] = useState(DEFAULT_TOP_N)
  const [siblings, setSiblings] = useState(true)
  const [stage, setStage] = useState<Stage>('idle')
  const [turns, setTurns] = useState<Turn[]>([])
  const [open, setOpen] = useState<{ turn: number; id: string } | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  // The connection settings live in a popup opened from the top bar (design/mockups/conn-popup.html).
  // On a first visit (no saved address) it opens by itself.
  const popRef = useRef<HTMLDialogElement | null>(null)
  const openConn = () => popRef.current?.showModal()
  useEffect(() => {
    if (!configured) openConn()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  // Only answered turns move the example on; a failed or stopped question keeps the same example for a retry
  // A question being answered counts as used, so the input never suggests the question just sent. Stopped or failed ones come back.
  const example = useMemo(
    () => nextExample(turns.filter((t) => t.status === 'done' || t.status === 'searching' || t.status === 'streaming').map((t) => t.question)),
    [turns],
  )
  const [feedback, setFeedback] = useState<FeedbackRecord[]>(loadFeedback)
  const [fbSaveFailed, setFbSaveFailed] = useState(false)

  function commitFeedback(next: FeedbackRecord[]) {
    setFeedback(next)
    setFbSaveFailed(!saveFeedback(next))
  }

  /** Saves a vote or memo for an answer. Clicking the same vote again cancels it. */
  function rate(t: Turn, patch: { vote?: Vote | null; memo?: string }) {
    const prev = feedback.find((r) => r.id === t.id)
    const now = new Date().toISOString()
    const rec: FeedbackRecord = {
      id: t.id,
      at: prev?.at ?? now,
      updatedAt: now,
      question: t.question,
      answer: t.answer,
      sources: t.sources.map((s) => ({ id: s.chunk.id, via: s.via, cosine: s.cosine, bm25: s.bm25, rerank: s.rerank })),
      cited: t.cited,
      coverage: sourceCoverage(t.answer, new Set(t.sources.map((s) => s.chunk.id))),
      weak: t.weak,
      status: t.status,
      settings: { ...t.settings, laps: t.laps },
      retried: t.retried,
      firstAnswer: t.firstAnswer,
      judge: t.judge,
      vote: patch.vote !== undefined ? patch.vote : (prev?.vote ?? null),
      memo: patch.memo !== undefined ? patch.memo : (prev?.memo ?? ''),
    }
    commitFeedback(upsert(feedback, rec))
  }

  function clearFeedback() {
    if (!window.confirm(`저장된 평가 ${feedback.length}개를 모두 지울까요? 되돌릴 수 없습니다. 먼저 JSON으로 내보내 두는 것을 권합니다.`)) return
    commitFeedback([])
  }

  const bm25 = useMemo(() => (vs ? buildBm25(vs.allChunks) : null), [vs])
  const byId = useMemo(() => new Map((vs?.allChunks ?? []).map((c) => [c.id, c])), [vs])

  useEffect(() => {
    loadStore().then(setVs)
    const onP = (p: Progress) => {
      if (p.status === 'progress' && p.file) setFiles((f) => ({ ...f, [p.file!]: p.progress ?? 0 }))
    }
    loadEmbedder(onP)
      .then(() => setEmbReady(true))
      .catch((e) => setEmbReady(String(e)))
    loadRerankerInWorker(onP)
      .then(() => setRrReady(true))
      .catch((e) => setRrReady(String(e)))
  }, [])

  function updateColab(patch: Partial<LlmConfig>) {
    const next = { ...colab, ...patch }
    setColab(next)
    writeStore('pf.baseUrl', next.baseUrl)
    writeStore('pf.model', next.model)
    writeStore('pf.apiKey', next.apiKey, true)
    setConn('colab', null)
  }
  function updateGeminiKey(key: string) {
    setGeminiKey(key)
    writeStore('pf.geminiKey', key, true)
    setConn('gemini', null)
  }

  async function testConnection(m: Mode = mode) {
    setConn(m, { state: 'checking', text: '연결 확인 중' })
    try {
      const models = await checkConnection(cfgOf(m))
      // Gemini lists dozens of models; name only the one in use.
      setConn(m, { state: 'ok', text: m === 'gemini' ? `연결됨, 모델 ${GEMINI_MODEL}` : `연결됨, 서버 모델 ${models.join(', ')}` })
    } catch (e) {
      setConn(m, { state: 'bad', text: e instanceof LlmError ? e.message : String(e) })
    }
  }

  function setMode(m: Mode) {
    setModeState(m)
    writeStore('pf.mode', m)
    // First time on this mode in this visit: check it right away if it is already filled in.
    const ok = m === 'gemini' ? !!geminiKey.trim() : !!colab.baseUrl.trim()
    if (ok && !conns[m]) testConnection(m)
  }

  // If the chosen mode is already filled in, check the connection once when the page opens so the status shows right away.
  useEffect(() => {
    if (configured) testConnection()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** Update only the last turn */
  const patchLast = (f: (t: Turn) => Turn) => setTurns((ts) => (ts.length ? [...ts.slice(0, -1), f(ts[ts.length - 1])] : ts))

  async function ask(question = q) {
    if (!vs || !bm25 || !question.trim() || stage !== 'idle') return
    const laps: Lap[] = []
    let t0 = performance.now()
    const lap = (name: string) => {
      laps.push({ name, ms: Math.round(performance.now() - t0) })
      t0 = performance.now()
    }
    const settings = { hybrid, rerank, topN, siblings, model: cfg.model }
    setOpen(null)
    setQ('')
    const id = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`
    setTurns((ts) => [...ts, { id, question, answer: '', sources: [], cited: [], weak: false, status: 'searching', laps: [], settings }])
    setStage('embed')
    let r: Awaited<ReturnType<typeof retrieve>>
    try {
      const v = await embedQuery(question)
      lap('임베딩')
      setStage('search')
      r = await retrieve(question, v, vs, bm25, byId, { hybrid, rerank, topN, siblings }, rerankInWorker)
      lap(rerank ? '검색·재순위' : '검색')
    } catch (e) {
      // If embedding or search fails, still return the stage to idle so the next question can be sent.
      patchLast((t) => ({ ...t, status: 'error', error: `근거를 찾지 못했어요. 모델을 불러오는 중이었거나 오류가 났습니다. 다시 시도해 주세요.\n${String((e as Error)?.message ?? e)}`, laps: [...laps] }))
      setStage('idle')
      return
    }
    const allowed = new Set(r.final.map((c) => c.chunk.id))
    const base: Turn = { id, question, answer: '', sources: r.final, cited: [], weak: r.weak, status: 'streaming', laps: [...laps], settings }
    patchLast(() => base)
    setStage('generate')

    const ac = new AbortController()
    abortRef.current = ac
    let answer = ''
    const finish = (patch: Partial<Turn>) => patchLast(() => ({ ...base, answer, cited: citedIds(answer, allowed), laps: [...laps], ...patch }))
    const onDelta = (d: string) => {
      answer += d
      patchLast((t) => ({ ...t, answer, cited: citedIds(answer, allowed) }))
    }
    let lapName = '생성'
    let retry: Partial<Turn> = {}
    try {
      const messages = buildMessages(question, r.final.map((c) => c.chunk), r.weak)
      await streamChat(cfg, messages, onDelta, ac.signal)
      lap('생성')
      // An answer with content but no citation gets one more try with the same sources (pure refusals are left alone)
      if (needsCitationRetry(answer, allowed)) {
        const firstAnswer = answer
        retry = { retried: true, firstAnswer }
        lapName = '재생성'
        answer = ''
        patchLast((t) => ({ ...t, ...retry, answer, cited: [], laps: [...laps] }))
        setStage('retry')
        await streamChat(cfg, retryMessages(messages, firstAnswer), onDelta, ac.signal)
        lap('재생성')
      }
      finish({ ...retry, status: 'done', judgeState: 'running' })
    } catch (e) {
      lap(lapName)
      // Keep the answer received so far and its sources even on stop or error (PRD §4-4). Unfinished answers are not judged.
      if ((e as Error).name === 'AbortError') finish({ ...retry, status: 'stopped', judgeState: 'skipped' })
      else finish({ ...retry, status: 'error', error: e instanceof LlmError ? e.message : String(e), judgeState: 'skipped' })
      abortRef.current = null
      setStage('idle')
      return
    }

    // Automatic judging. If it fails, keep the answer and only show that judging failed (PRD §4-6).
    setStage('judge')
    try {
      const j = await judgeAnswer(cfg, question, r.final.map((c) => c.chunk), answer, citedIds(answer, allowed), { signal: ac.signal })
      lap('판정')
      patchLast((t) => ({ ...t, judge: j, judgeState: 'done', laps: [...laps] }))
      // If the person rated before judging finished, add the judgement to that record too
      setFeedback((list) => {
        if (!list.some((r) => r.id === id)) return list
        const next = list.map((r) => (r.id === id ? { ...r, judge: j } : r))
        setFbSaveFailed(!saveFeedback(next))
        return next
      })
    } catch (e) {
      lap('판정')
      const msg = (e as Error).name === 'AbortError' ? '판정을 중지했어요.' : e instanceof LlmError ? e.message : String(e)
      patchLast((t) => ({ ...t, judgeState: 'failed', judgeError: msg, laps: [...laps] }))
    } finally {
      abortRef.current = null
      setStage('idle')
    }
  }

  const downloading = Object.entries(files).filter(([, p]) => p < 100)
  const busy = stage !== 'idle'
  /** No question asked yet: show the starter buttons instead of the input's example. */
  const fresh = turns.length === 0
  const modelsReady = embReady === true && rrReady === true && !!vs
  const ready = !!vs && configured && !!cfg.model.trim()
  // When a question can't be sent or will be delayed, show the reason under the input (the button's title only shows on hover).
  const waitReason = !configured
    ? mode === 'gemini'
      ? '오른쪽 위 서버 연결에서 Gemini API 키를 먼저 입력하세요.'
      : '오른쪽 위 서버 연결에서 서버 주소를 먼저 입력하세요.'
    : !vs
      ? '근거 조각을 불러오는 중이에요.'
      : busy
        ? `이전 질문을 처리하는 중이에요(${STAGE_TEXT[stage]}). 끝나면 보낼 수 있어요.`
        : conn?.state === 'bad'
          ? mode === 'gemini'
            ? 'Gemini에 연결되지 않았어요. 오른쪽 위 서버 연결에서 키를 확인하고 연결 확인을 눌러 주세요.'
            : '모델 서버에 연결되지 않았어요. 오른쪽 위 서버 연결에서 주소를 확인하고 연결 확인을 눌러 주세요.'
          : !modelsReady
            ? '임베딩·재순위 모델을 준비하는 중이에요. 지금 보내면 준비가 끝난 뒤 시작합니다.'
            : null
  const toggle = (turn: number, id: string) => setOpen(open?.turn === turn && open.id === id ? null : { turn, id })
  const connState = conn?.state === 'ok' ? 'ok' : conn?.state === 'bad' ? 'bad' : 'idle'
  const connLabel =
    conn?.state === 'ok'
      ? mode === 'gemini'
        ? 'Gemini 연결됨'
        : '서버 연결됨'
      : conn?.state === 'checking'
        ? '연결 확인 중'
        : configured && !conn
          ? '연결 확인 전'
          : '서버 연결 안 됨'
  const needConn = !configured || conn?.state === 'bad'

  return (
    <>
      <header className="bar">
        <div className="wrap">
          <p className="brand">PackFlow</p>
          <span className="spacer" />
          <nav aria-label="페이지 안">
            <a href="#about">PackFlow란?</a>
            <a href="#bench">챗봇</a>
            <a href={REPO} target="_blank" rel="noopener noreferrer">저장소</a>
          </nav>
          <button className="conn-btn" type="button" data-state={connState} aria-haspopup="dialog" aria-controls="conn-pop" onClick={openConn}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 7V3M15 7V3M6 7h12v4a6 6 0 0 1-12 0V7ZM12 17v4" />
            </svg>
            <span className="lbl">{connLabel}</span>
          </button>
        </div>
      </header>

      <main>
        <section className="wrap intro" id="about" aria-labelledby="hero-title">
          <div>
            <h1 id="hero-title">PackFlow란?</h1>
            <p className="lede">엑셀과 메모로 따로 관리하던 구매부터 출고까지를 한 흐름으로 묶은, 소규모 판매자용 미니 ERP입니다.</p>
          </div>
          <ul className="facts">
            <li><span className="k">무엇</span><span>구매, 입고, 재고, 출고를 한 화면에서 관리</span></li>
            <li><span className="k">누구를 위해</span><span>혼자 또는 소수로 판매하는 사업자, 계정 하나가 사업자 하나</span></li>
            <li><span className="k">만든 때</span><span className="fig">2026-11-19 ~ 11-26 해커톤</span></li>
            <li><span className="k">AI 원칙</span><span>계산은 코드, 초안은 AI, 실행은 사람</span></li>
          </ul>
        </section>

        {/* The band sits inside the page column so its rules stop where the text stops (design/mockups/ask-band.html) */}
        <section className="wrap band-wrap" aria-labelledby="ask-title">
          <div className="ask-band">
            <div>
              <h2 id="ask-title">PackFlow 문서에 물어보세요</h2>
              <p>PackFlow의 공개 문서만 근거로 답하는 안내 챗봇입니다.</p>
            </div>
            <div className="actions">
              <a className="btn btn--ink" href="#bench">챗봇으로 물어보기</a>
              <a className="btn btn--quiet" href={REPO} target="_blank" rel="noopener noreferrer">저장소 보기</a>
            </div>
          </div>
        </section>

        <dialog
          ref={popRef}
          className="pop"
          id="conn-pop"
          aria-labelledby="pop-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) e.currentTarget.close()
          }}
        >
          <div className="pop-head">
            <div>
              <h2 id="pop-title">연결하고 물어보기</h2>
              <p>답을 만들 모델을 고르고 연결하면 챗봇이 답합니다.</p>
            </div>
            <button className="x" type="button" aria-label="닫기" onClick={() => popRef.current?.close()}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <path d="M6 6l12 12M18 6 6 18" />
              </svg>
            </button>
          </div>

          <div className="pop-body">
            <fieldset className="modes">
              <legend>연결 방식</legend>
              <div className="modes-row">
                <label className="mode">
                  <input type="radio" name="pf-mode" value="colab" checked={mode === 'colab'} disabled={busy} onChange={() => setMode('colab')} />
                  <span>
                    <b>Colab 서버</b>
                    <small>vLLM + ngrok 주소, Qwen3.5-4B</small>
                  </span>
                </label>
                <label className="mode">
                  <input type="radio" name="pf-mode" value="gemini" checked={mode === 'gemini'} disabled={busy} onChange={() => setMode('gemini')} />
                  <span>
                    <b>Gemini API 키</b>
                    <small>무료 키만 있으면 됨, {GEMINI_MODEL}</small>
                  </span>
                </label>
              </div>
            </fieldset>

            <div>
              <details className="about">
                <summary>이 챗봇이 답하는 방식</summary>
                <dl className="notes">
                  <div>
                    <dt>근거 원칙</dt>
                    <dd>저장소 문서에서 뽑은 {vs?.size ?? 40}조각에만 기대고 문장마다 출처를 붙입니다. 문서에 없으면 없다고 답하고, 출처를 누르면 원문 조각이 열립니다.</dd>
                  </div>
                  <div>
                    <dt>실행 구조</dt>
                    <dd>질문 임베딩과 재순위는 이 브라우저에서, 답변과 판정은 고른 모델이 만듭니다. 서버 주소와 키는 이 브라우저에만 남습니다.</dd>
                  </div>
                </dl>
              </details>
              <p className={`state ${conn?.state === 'ok' ? 'state--ok' : conn?.state === 'bad' ? 'state--bad' : ''}`} role="status">
                {conn ? conn.text : configured ? '연결 확인 전' : '연결 안 됨'}
              </p>
              {mode === 'colab' ? (
                <ol className="steps">
                  <li>Colab 노트북에서 vLLM 서버를 실행합니다.</li>
                  <li>출력된 ngrok 주소를 복사합니다.</li>
                  <li>서버 주소 칸에 붙여넣고 연결을 확인합니다.</li>
                </ol>
              ) : (
                <>
                  <ol className="steps">
                    <li>Google AI Studio에서 구글 계정으로 무료 키를 만듭니다(1분, 결제 정보 필요 없음).</li>
                    <li>만든 키를 복사해 Gemini API 키 칸에 붙여넣습니다.</li>
                    <li>연결을 확인합니다. 주소와 모델은 자동으로 채워집니다.</li>
                  </ol>
                  <div className="caution" role="note">
                    <ul>
                      <li>키는 각자 받아 주세요. 다른 사람의 키를 빌리면 그 사람의 무료 한도를 함께 쓰고, 키가 그대로 보입니다.</li>
                      <li>무료 키로 보낸 질문은 Google이 서비스 개선에 쓸 수 있어요. 개인정보는 넣지 마세요.</li>
                    </ul>
                  </div>
                </>
              )}
            </div>

            <div className="pop-form">
              {mode === 'colab' ? (
                <div className="pane">
                  <div className="field">
                    <label htmlFor="pf-url">서버 주소</label>
                    <input id="pf-url" className="mono" type="url" placeholder="https://xxxx.ngrok-free.app" value={colab.baseUrl} onChange={(e) => updateColab({ baseUrl: e.target.value })} />
                    <small>OpenAI 호환 주소, 끝의 /v1은 자동으로 붙습니다.</small>
                  </div>
                  <div className="field">
                    <label htmlFor="pf-key">API 키</label>
                    <input id="pf-key" type="password" placeholder="없으면 비워 두세요" value={colab.apiKey} onChange={(e) => updateColab({ apiKey: e.target.value })} />
                    <small>탭을 닫으면 지워집니다.</small>
                  </div>
                  <div className="field">
                    <label htmlFor="pf-model">모델 이름</label>
                    <input id="pf-model" className="mono" type="text" value={colab.model} onChange={(e) => updateColab({ model: e.target.value })} />
                  </div>
                </div>
              ) : (
                <div className="pane">
                  <div className="keyget">
                    <p>
                      <b>키가 없나요?</b>무료로 받을 수 있어요.
                    </p>
                    <a className="btn btn--quiet btn--small" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener noreferrer">
                      AI Studio에서 무료 키 받기
                    </a>
                  </div>
                  <div className="field">
                    <label htmlFor="pf-gkey">Gemini API 키</label>
                    <input id="pf-gkey" type="password" placeholder="AI Studio에서 받은 키" value={geminiKey} onChange={(e) => updateGeminiKey(e.target.value)} />
                    <small>탭을 닫으면 지워지고, Google에만 보냅니다.</small>
                  </div>
                  <details className="fixed">
                    <summary>주소와 모델 보기</summary>
                    <dl>
                      <div>
                        <dt>주소</dt>
                        <dd>{GEMINI_URL}</dd>
                      </div>
                      <div>
                        <dt>모델</dt>
                        <dd>{GEMINI_MODEL}</dd>
                      </div>
                    </dl>
                  </details>
                </div>
              )}
              <button className="btn btn--quiet" type="button" onClick={() => testConnection()} disabled={!configured || conn?.state === 'checking'}>
                연결 확인
              </button>

              <details className="settings">
                <summary>검색 설정(실험용)</summary>
                <label><input type="checkbox" checked={hybrid} onChange={(e) => setHybrid(e.target.checked)} /> 하이브리드(BM25)</label>
                <label><input type="checkbox" checked={rerank} onChange={(e) => setRerank(e.target.checked)} /> 재순위</label>
                <label><input type="checkbox" checked={siblings} onChange={(e) => setSiblings(e.target.checked)} /> 같은 섹션 조각 함께</label>
                <label>
                  근거
                  <select value={topN} onChange={(e) => setTopN(+e.target.value)}>
                    {[3, 5, 6, 8].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                  조각
                </label>
              </details>
            </div>
          </div>

          <div className="pop-foot">
            <div className="models" aria-live="polite">
              {modelsReady ? (
                <p>임베딩·재순위 모델 준비 완료, 조각 {vs!.size}개</p>
              ) : typeof embReady === 'string' || typeof rrReady === 'string' ? (
                <p>모델을 불러오지 못했습니다: {typeof embReady === 'string' ? embReady : rrReady}</p>
              ) : (
                <p>
                  {hadCacheMiss() || rerankCacheMiss()
                    ? '임베딩·재순위 모델(약 600MB)을 내려받는 중입니다. 받은 모델은 이 브라우저에 저장해 다음부터는 바로 불러옵니다.'
                    : '이 브라우저에 저장된 임베딩·재순위 모델을 불러오는 중입니다.'}
                </p>
              )}
              {downloading.map(([f, p]) => (
                <div key={f}>
                  <progress value={p} max={100} aria-label={f} />
                </div>
              ))}
            </div>
            <button className="btn btn--ink" type="button" onClick={() => popRef.current?.close()}>
              챗봇으로 돌아가기
            </button>
          </div>
        </dialog>

        <div className="wrap bench" id="bench">
          <section className="stock chat" aria-labelledby="chat-title">
            <div className="chat-head">
              <h2 id="chat-title">PackFlow 안내 챗봇</h2>
              <small>{cfg.model.split('/').pop()}</small>
            </div>

            <div className="chat-log" aria-live="polite">
              <div className="msg">
                <p>안녕하세요. PackFlow 안내 챗봇입니다.</p>
                <p>PackFlow의 기능, 사용법, 데이터 구조, 테스트 결과까지 무엇이든 물어보세요. 답은 공개 문서에서 찾은 근거로만 드리고, 문장마다 출처를 붙입니다.</p>
              </div>
              {needConn && (
                <div className={`banner need-conn${conn?.state === 'bad' ? ' banner--bad' : ''}`}>
                  <p>{conn?.state === 'bad' ? '모델 서버에 연결되지 않았어요.' : '모델 서버를 연결하면 챗봇이 답합니다.'}</p>
                  <button className="btn btn--ink btn--small" type="button" onClick={openConn}>
                    서버 연결하기
                  </button>
                </div>
              )}
              {fresh && (
                <div className="starters">
                  <p id="starters-title">이런 걸 물어볼 수 있어요</p>
                  <ul aria-labelledby="starters-title">
                    {STARTERS.map((s) => (
                      <li key={s}>
                        <button className="starter" type="button" disabled={busy || !ready} onClick={() => ask(s)}>
                          {s}
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {turns.map((t, i) => (
                <TurnView
                  key={t.id}
                  turn={t}
                  feedback={feedback.find((r) => r.id === t.id)}
                  onRate={(patch) => rate(t, patch)}
                  live={i === turns.length - 1 ? stage : 'idle'}
                  openId={open?.turn === i ? open.id : null}
                  onToggle={(id) => toggle(i, id)}
                  onRetry={() => ask(t.question)}
                />
              ))}
            </div>

            <form
              className="ask"
              onSubmit={(e) => {
                e.preventDefault()
                ask()
              }}
            >
              <input
                aria-label="질문"
                aria-describedby="ask-hint"
                placeholder={fresh ? '궁금한 점을 직접 입력해도 돼요' : `예: ${example}`}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                onKeyDown={(e) => {
                  // Pressing Tab in an empty input fills in the example. If there is text, Tab moves focus as usual.
                  // Before the first question the starter buttons carry the examples, so Tab moves focus as usual.
                  if (!fresh && e.key === 'Tab' && !e.shiftKey && !e.nativeEvent.isComposing && q === '') {
                    e.preventDefault()
                    setQ(example)
                  }
                }}
              />
              {stage === 'generate' || stage === 'judge' ? (
                <button className="btn btn--quiet" type="button" onClick={() => abortRef.current?.abort()}>
                  중지
                </button>
              ) : (
                <button className="btn btn--ink" type="submit" disabled={busy || !ready || !q.trim()} title={ready ? '' : '모델 서버 주소를 먼저 입력하세요'}>
                  {busy ? `${STAGE_TEXT[stage]} 중` : '질문'}
                </button>
              )}
            </form>
            <p className="hint" id="ask-hint" role="status">
              {waitReason ?? (fresh ? null : (
                <span className="kbd-hint">
                  빈 입력창에서 <kbd>Tab</kbd>을 누르면 예시 질문이 채워져요.
                </span>
              ))}
            </p>
            <Ledger list={feedback} saveFailed={fbSaveFailed} onClear={clearFeedback} />
          </section>
        </div>
      </main>

      <footer>
        <div className="wrap">
          <p>
            자료: <a href={REPO} target="_blank" rel="noopener noreferrer">PackFlow 공개 저장소</a> 문서 {vs?.size ?? 40}조각. 임베딩 embeddinggemma-300m, 재순위 multilingual-reranker-small(브라우저).
          </p>
        </div>
      </footer>
    </>
  )
}

function TurnView({
  turn,
  live,
  openId,
  onToggle,
  onRetry,
  feedback,
  onRate,
}: {
  turn: Turn
  live: Stage
  openId: string | null
  onToggle: (id: string) => void
  onRetry: () => void
  feedback?: FeedbackRecord
  onRate: (patch: { vote?: Vote | null; memo?: string }) => void
}) {
  // Human evaluation opens once the answer is finished (done, stopped, or errored with partial text). It is not shown while streaming.
  const rateable = turn.status === 'done' || ((turn.status === 'stopped' || turn.status === 'error') && turn.answer !== '')
  // Cited sources first (in citation order), uncited evidence after
  const chips = [...turn.sources].sort((a, b) => {
    const ia = turn.cited.indexOf(a.chunk.id)
    const ib = turn.cited.indexOf(b.chunk.id)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib)
  })
  const opened = turn.sources.find((s) => s.chunk.id === openId)
  const doneNames = new Set(turn.laps.map((l) => l.name))
  // Sources and automatic judgement stay folded until opened. A citation in the answer opens the sources fold.
  const [srcOpen, setSrcOpen] = useState(false)
  const openCite = (id: string) => {
    if (!srcOpen) {
      setSrcOpen(true)
      if (openId !== id) onToggle(id)
    } else onToggle(id)
  }
  const foldsRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (srcOpen && opened) foldsRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [srcOpen, opened])
  const nCited = chips.filter((c) => turn.cited.includes(c.chunk.id)).length

  return (
    <article className="turn">
      <div className="row row--me">
        <p className="bubble bubble--me">{turn.question}</p>
      </div>
      <div className="row row--bot">
        {turn.weak && (
          <p className="banner" title={`가장 높은 재순위 점수가 ${WEAK_RERANK}보다 낮음`}>
            이 질문에 딱 맞는 문서를 못 찾았어요. 그래서 이 답은 믿기 전에 확인해 보세요.
          </p>
        )}
        {(turn.answer || turn.status === 'searching' || turn.status === 'streaming') && (
          <p className="bubble bubble--bot answer" aria-busy={turn.status === 'searching' || turn.status === 'streaming'}>
            {turn.answer ? (
              <>
                <AnswerText text={turn.answer} allowed={turn.sources.map((s) => s.chunk.id)} openId={srcOpen ? openId : null} onToggle={openCite} />
                {turn.status === 'streaming' && <Dots />}
              </>
            ) : (
              <>
                {turn.status === 'searching' ? '근거를 찾는 중입니다' : turn.retried ? '출처를 붙여 다시 쓰는 중입니다' : '답변을 쓰는 중입니다'}
                <Dots />
              </>
            )}
          </p>
        )}
        <div className="under">
          <ul className="timing fig">
            {turn.laps.map((l) => (
              <li key={l.name}>
                <b>{l.name}</b>
                {l.ms.toLocaleString()}ms
              </li>
            ))}
            {live !== 'idle' &&
              STAGES.filter(
                (s) => !doneNames.has(STAGE_TEXT[s]) && !(s === 'search' && doneNames.has('검색')) && (s !== 'retry' || live === 'retry'),
              ).map((s) => (
                <li key={s} className={s === live ? 'now' : ''}>
                  <b>{STAGE_TEXT[s]}</b>
                  {s === live ? <LiveClock key={live} /> : '대기'}
                </li>
              ))}
          </ul>

          {turn.retried && turn.status !== 'streaming' && (
            <p className="quiet">
              {turn.cited.length > 0
                ? '첫 답변에 출처가 없어 한 번 더 생성했어요.'
                : // Warn only if the rewrite still has content without a source; a plain "not in the sources" reply is fine without one.
                  needsCitationRetry(turn.answer, new Set(turn.sources.map((c) => c.chunk.id)))
                  ? '한 번 더 생성해도 출처가 붙지 않았어요. 자료로 확인되지 않은 답일 수 있습니다.'
                  : '첫 답변이 끊기거나 출처가 없어 한 번 더 생성했어요.'}
            </p>
          )}
          {turn.status === 'stopped' && <p className="quiet">중지했어요. 여기까지 받은 답변과 출처는 그대로 둡니다.</p>}
          {turn.status === 'error' && (
            <div className="banner banner--bad" role="alert">
              <div style={{ whiteSpace: 'pre-wrap' }}>{turn.error}</div>
              <button className="btn btn--quiet btn--small" type="button" onClick={onRetry}>
                다시 시도
              </button>
            </div>
          )}

          {(chips.length > 0 || turn.judgeState || (rateable && turn.answer)) && (
            <div className="folds" ref={foldsRef}>
              {rateable && turn.answer && <Facts turn={turn} />}
              {chips.length > 0 && (
                <details className="fold" open={srcOpen} onToggle={(e) => setSrcOpen(e.currentTarget.open)}>
                  <summary>
                    <b>근거 조각</b>
                    <span>
                      {chips.length}개, 답변에 인용 {nCited}개
                    </span>
                  </summary>
                  <div className="fold-body">
                    <ul className="chips" aria-label="근거 조각">
                      {chips.map((c) => {
                        const cited = turn.cited.includes(c.chunk.id)
                        return (
                          <li key={c.chunk.id}>
                            <button
                              className={`chip ${cited ? 'cited' : ''}`}
                              type="button"
                              aria-expanded={openId === c.chunk.id}
                              title={`${c.chunk.section}${cited ? ', 답변에 인용됨' : ', 근거로 넣었지만 인용되지 않음'}`}
                              onClick={() => onToggle(c.chunk.id)}
                            >
                              {c.chunk.id}
                            </button>
                          </li>
                        )
                      })}
                    </ul>
                    {opened && <Sheet c={opened} cited={turn.cited.includes(opened.chunk.id)} answer={turn.answer} />}
                  </div>
                </details>
              )}
              {turn.judgeState && (
                <details className="fold">
                  <summary>
                    <b>자동 판정</b>
                    {turn.judgeState === 'done' && turn.judge ? (
                      <>
                        <span className={`fig ${judgePass(turn.judge) ? '' : 'low'}`}>{turn.judge.score} / 5</span>
                        <span>참고용</span>
                      </>
                    ) : (
                      <span>
                        {turn.judgeState === 'running' ? (
                          <>
                            판정 중<Dots />
                          </>
                        ) : turn.judgeState === 'failed' ? (
                          '실패'
                        ) : (
                          '하지 않음'
                        )}
                      </span>
                    )}
                  </summary>
                  <div className="fold-body">
                    <JudgePanel turn={turn} />
                  </div>
                </details>
              )}
            </div>
          )}

          {rateable && <HumanPanel feedback={feedback} judge={turn.judge} onRate={onRate} />}
        </div>
      </div>
    </article>
  )
}

/** Three dots that rise in turn, shown while something is still in progress. Decorative only. */
function Dots() {
  return (
    <span className="dots" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  )
}

/** Seconds since the current stage started, ticking every 0.1s. Remount (key) on each stage to restart from 0. */
function LiveClock() {
  const [start] = useState(() => performance.now())
  const [now, setNow] = useState(start)
  useEffect(() => {
    const id = setInterval(() => setNow(performance.now()), 100)
    return () => clearInterval(id)
  }, [])
  return <>{((now - start) / 1000).toFixed(1)}초</>
}

/** Turns [PF-000] in the answer into clickable source buttons and **bold** into strong. */
function AnswerText({ text, allowed, openId, onToggle }: { text: string; allowed: string[]; openId: string | null; onToggle: (id: string) => void }) {
  const parts: ReactNode[] = []
  const re = /\[((?:PF-\d{3}\s*,?\s*)+)\]/g
  let last = 0
  let k = 0
  for (const m of text.matchAll(re)) {
    parts.push(<Bold key={k++} text={text.slice(last, m.index)} />)
    for (const id of m[1].match(/PF-\d{3}/g) ?? []) {
      parts.push(
        allowed.includes(id) ? (
          <button key={k++} className="cite" type="button" aria-pressed={openId === id} onClick={() => onToggle(id)}>
            {id}
          </button>
        ) : (
          <code key={k++}>[{id}]</code>
        ),
      )
    }
    last = m.index! + m[0].length
  }
  parts.push(<Bold key={k++} text={text.slice(last)} />)
  return <>{parts}</>
}

/** Renders Markdown inline marks only: `code` as code, **bold** as strong. */
function Bold({ text }: { text: string }) {
  const segs = text.split(/(`[^`\n]+`|\*\*[^*\n]+?\*\*)/g)
  return (
    <>
      {segs.map((s, i) =>
        s.startsWith('`') && s.endsWith('`') && s.length > 2 ? (
          <code key={i}>{s.slice(1, -1)}</code>
        ) : s.startsWith('**') && s.endsWith('**') && s.length > 4 ? (
          <strong key={i}>{s.slice(2, -2)}</strong>
        ) : (
          <Fragment key={i}>{s}</Fragment>
        ),
      )}
    </>
  )
}

/** Source chunk sheet. Markdown tables are drawn as tables, and rows whose cell text appears in the answer are highlighted. */
function Sheet({ c, cited, answer }: { c: Candidate; cited: boolean; answer: string }) {
  // Find words (2+ chars) from each row's first cell in the answer, sum their lengths as the score, and highlight only the highest-scoring row.
  // Words like '고도화' that show up in every row would light up too many rows, so only the first cell (the row's subject) is compared.
  const ans = answer.replace(/[\s`*'"·]/g, '')
  const rowScore = (cells: string[]) =>
    (cells[0] ?? '')
      .split(/[\s,·()/]+/)
      .filter((w) => w.length >= 2 && ans.includes(w))
      .reduce((a, w) => a + w.length, 0)
  let best = 3 // below this score, highlight no row
  for (const line of c.chunk.text.split('\n')) {
    if (!line.trim().startsWith('|')) continue
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim())
    if (!cells.every((x) => /^:?-{2,}:?$/.test(x))) best = Math.max(best, rowScore(cells))
  }
  const hitRow = (cells: string[]) => best > 3 && rowScore(cells) === best

  const blocks: ReactNode[] = []
  const lines = c.chunk.text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim().startsWith('|')) {
      const rows: string[][] = []
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const cells = lines[i].trim().replace(/^\||\|$/g, '').split('|').map((x) => x.trim())
        if (!cells.every((x) => /^:?-{2,}:?$/.test(x))) rows.push(cells)
        i++
      }
      i--
      const [head, ...body] = rows
      blocks.push(
        <div className="table-scroll" key={i}>
          <table className="doc">
            <thead>
              <tr>{head.map((h, j) => <th key={j}><Bold text={h} /></th>)}</tr>
            </thead>
            <tbody>
              {body.map((r, j) => (
                <tr key={j} className={hitRow(r) ? 'hit' : ''}>
                  {r.map((x, l) => <td key={l}><Bold text={x} /></td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      )
    } else if (/^#{1,6}\s/.test(line)) {
      blocks.push(<h4 key={i}><Bold text={line.replace(/^#+\s*/, '')} /></h4>)
    } else if (line.trim()) {
      blocks.push(<p key={i}><Bold text={line} /></p>)
    }
  }

  return (
    <div className="sheet">
      <div className="sheet-head">
        <span>
          <code>{c.chunk.id}</code> <b>{c.chunk.section}</b>
        </span>
        <a href={c.chunk.url} target="_blank" rel="noreferrer">
          원문
        </a>
      </div>
      <p className="sheet-meta fig">
        검색 {c.via.join('+')}, 코사인 {c.cosine?.toFixed(3) ?? '-'}, BM25 {c.bm25?.toFixed(2) ?? '-'}
        {c.rerank !== undefined && `, 재순위 ${c.rerank.toFixed(3)}`}
      </p>
      <div className="sheet-body">{blocks}</div>
      {cited && (
        <span className="stamp" aria-hidden="true">
          인용됨
        </span>
      )}
    </div>
  )
}

/** Automatic judgement and copying the judgement/input JSON. The same LLM does the judging, so it is for reference only. */
/**
 * "Has sources" and "reads fluently" shown as two separate facts (PRD §3).
 * Sources are counted in code; fluency comes from the judge. A fluent answer is not a sourced or correct one.
 */
function Facts({ turn }: { turn: Turn }) {
  const cov = sourceCoverage(turn.answer, new Set(turn.sources.map((s) => s.chunk.id)))
  const missing = cov.total - cov.sourced
  const fluent = turn.judgeState === 'done' ? turn.judge?.fluent : undefined
  const fluentText = turn.judgeState === 'running' ? '판정 중' : fluent === undefined ? '판정 없음' : fluent ? '자연스러움' : '어색함'
  return (
    <details className="fold">
      <summary>
        <b>출처와 유창함</b>
        <span className={missing > 0 || fluent === false ? 'low' : ''}>
          {cov.total === 0 ? '출처가 필요한 문장 없음' : `출처 ${cov.total}문장 중 ${cov.sourced}문장`}, {fluentText}
          {turn.judgeState === 'running' && <Dots />}
        </span>
      </summary>
      <div className="fold-body">
        <ul className="answer-facts" aria-label="출처와 유창함">
          <li className={missing > 0 ? 'low' : ''}>
            <b>출처</b>
            {cov.total === 0 ? '출처가 필요한 문장 없음' : `내용 문장 ${cov.total}개 중 ${cov.sourced}개에 출처`}
            <small>코드로 확인</small>
          </li>
          <li className={fluent === false ? 'low' : ''}>
            <b>유창함</b>
            {fluentText}
            <small>자동 판정</small>
          </li>
        </ul>
        {fluent && missing > 0 && (
          <p className="quiet">문장은 자연스럽지만 출처 없는 문장이 {missing}개 있어요. 매끄러운 답이 곧 근거 있는 답은 아닙니다.</p>
        )}
      </div>
    </details>
  )
}

function JudgePanel({ turn }: { turn: Turn }) {
  const [copied, setCopied] = useState(false)
  if (!turn.judgeState) return null
  if (turn.judgeState === 'skipped') return <p className="quiet">완성되지 않은 답변이라 자동 판정은 하지 않았어요.</p>
  if (turn.judgeState === 'running') return <p className="quiet">자동 판정 중입니다.</p>
  if (turn.judgeState === 'failed') return <p className="quiet" style={{ whiteSpace: 'pre-wrap' }}>자동 판정에 실패했어요. 답변은 그대로입니다. {turn.judgeError}</p>
  const j = turn.judge!
  const copy = async () => {
    const payload = {
      question: turn.question,
      answer: turn.answer,
      sources: turn.sources.map((s) => ({ id: s.chunk.id, via: s.via, cosine: s.cosine, bm25: s.bm25, rerank: s.rerank })),
      weak: turn.weak,
      settings: turn.settings,
      laps: turn.laps,
      judgement: j,
      at: new Date().toISOString(),
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(payload, null, 2))
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  const checks: [string, boolean][] = [
    ['근거 있음', j.grounded],
    ['지어냄 없음', j.noHalluc],
    ['출처 인용', j.cited],
    ...(j.fluent === undefined ? [] : ([['자연스러움', j.fluent]] as [string, boolean][])),
  ]
  return (
    <div className="verdict">
      <div className="verdict-top">
        <span className="score">
          {j.score}
          <span> / 5</span>
        </span>
        <p>자동 판정(같은 모델, 참고용): {j.comment}</p>
      </div>
      <ul className="checks">
        {checks.map(([label, ok]) => (
          <li key={label} className={ok ? '' : 'no'}>
            {label} {ok ? '예' : '아니요'}
          </li>
        ))}
        <li>{j.refusal ? '자료에 없다고 답함' : '답변함'}</li>
      </ul>
      {j.issues.length > 0 && (
        <ul className="issues">
          {j.issues.map((s, i) => (
            <li key={i}>{s}</li>
          ))}
        </ul>
      )}
      <button className="btn btn--quiet btn--small" type="button" onClick={copy}>
        {copied ? '복사됨' : '판정·입력 JSON 복사'}
      </button>
    </div>
  )
}

/** Human evaluation: like/dislike and a one-line memo. Saved immediately to this browser (PRD §4-7). */
function HumanPanel({ feedback, judge, onRate }: { feedback?: FeedbackRecord; judge?: Judgement; onRate: (patch: { vote?: Vote | null; memo?: string }) => void }) {
  const [memo, setMemo] = useState(feedback?.memo ?? '')
  const saved = (feedback?.memo ?? '') === memo
  const vote = feedback?.vote ?? null
  const press = (v: Vote) => onRate({ vote: vote === v ? null : v })
  const commitMemo = () => {
    if (!saved) onRate({ memo: memo.trim() })
  }
  const agree = vote && judge ? (vote === 'up') === judgePass(judge) : null
  // The memo field opens only when asked for, or when a memo is already saved
  const [memoOpen, setMemoOpen] = useState(!!feedback?.memo)
  const status =
    vote === null && !feedback?.memo
      ? null
      : agree === null
        ? '저장했어요.'
        : agree
          ? '저장했어요. 자동 판정과 같은 의견이에요.'
          : '저장했어요. 자동 판정과 의견이 달라요.'
  return (
    <div className="rate-small" role="group" aria-label="사람 평가">
      <span title="평가는 이 브라우저에만 저장됩니다">도움이 됐나요?</span>
      <button className="linkbtn" type="button" aria-pressed={vote === 'up'} onClick={() => press('up')}>
        도움이 됐어요
      </button>
      <button className="linkbtn" type="button" aria-pressed={vote === 'down'} onClick={() => press('down')}>
        아니에요
      </button>
      <button className="linkbtn" type="button" aria-expanded={memoOpen} onClick={() => setMemoOpen(!memoOpen)}>
        {feedback?.memo ? '메모 보기' : '메모 남기기'}
      </button>
      {status && (
        <span className="saved" role="status">
          {status}
        </span>
      )}
      {memoOpen && (
        <form
          className="memo"
          onSubmit={(e) => {
            e.preventDefault()
            commitMemo()
          }}
        >
          <input
            type="text"
            aria-label="한 줄 메모"
            placeholder="한 줄 메모(무엇이 맞고 틀렸는지). 이 브라우저에만 저장됩니다."
            maxLength={200}
            value={memo}
            autoFocus={!feedback?.memo}
            onChange={(e) => setMemo(e.target.value)}
            onBlur={commitMemo}
          />
          <button className="btn btn--quiet btn--small" type="submit" disabled={saved}>
            {saved && memo ? '저장됨' : '저장'}
          </button>
        </form>
      )}
    </div>
  )
}

/** Count of saved evaluations, agreement with automatic judgement, a list, and JSON export. */
function Ledger({ list, saveFailed, onClear }: { list: FeedbackRecord[]; saveFailed: boolean; onClear: () => void }) {
  const a = agreement(list)
  const up = list.filter((r) => r.vote === 'up').length
  const down = list.filter((r) => r.vote === 'down').length
  return (
    <details className="ledger">
      <summary>
        저장된 평가 {list.length}개{list.length > 0 && <>, 좋아요 {up}, 싫어요 {down}{a.n > 0 && <>, 자동 판정과 일치 {a.same}/{a.n}</>}</>}
      </summary>
      {saveFailed && <p className="banner banner--bad">브라우저 저장소에 쓰지 못했어요. 지금 평가는 새로고침하면 사라지니 JSON으로 내보내 두세요.</p>}
      <p className="quiet">자동 판정 점수 4 이상을 합격으로 보고, 좋아요와 같으면 일치로 셉니다.</p>
      {list.length > 0 && (
        <div className="table-scroll">
          <table className="doc">
            <thead>
              <tr>
                <th>질문</th>
                <th>사람</th>
                <th>판정</th>
                <th>메모</th>
              </tr>
            </thead>
            <tbody>
              {[...list].reverse().map((r) => (
                <tr key={r.id}>
                  <td>{r.question}</td>
                  <td>{r.vote === 'up' ? '좋아요' : r.vote === 'down' ? '싫어요' : '-'}</td>
                  <td className="fig">{r.judge ? `${r.judge.score}/5` : '-'}</td>
                  <td>{r.memo || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="ledger-actions">
        <button className="btn btn--quiet btn--small" type="button" disabled={list.length === 0} onClick={() => exportFeedback(list)}>
          JSON 내보내기
        </button>
        <button className="btn btn--quiet btn--small" type="button" disabled={list.length === 0} onClick={onClear}>
          모두 지우기
        </button>
      </div>
    </details>
  )
}
