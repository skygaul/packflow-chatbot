export interface LlmConfig {
  baseUrl: string // 예: https://xxxx.ngrok-free.app (끝의 /v1 은 있어도 없어도 됨)
  apiKey: string // 서버에 키가 없으면 빈 값
  model: string
}

export type LlmErrorKind = 'network' | 'unauthorized' | 'not_found' | 'rate_limit' | 'server' | 'bad_request' | 'unknown'

export class LlmError extends Error {
  kind: LlmErrorKind
  status?: number
  constructor(kind: LlmErrorKind, message: string, status?: number) {
    super(message)
    this.kind = kind
    this.status = status
  }
}

export const ERROR_TEXT: Record<LlmErrorKind, string> = {
  network: '서버에 연결하지 못했어요. 주소가 맞는지, Colab 서버와 ngrok이 실행 중인지 확인해 주세요.',
  unauthorized: '인증에 실패했어요(401). API 키를 확인해 주세요.',
  not_found: '모델이나 경로를 찾지 못했어요(404). 모델명과 주소를 확인해 주세요.',
  rate_limit: '요청이 너무 많아요(429). 잠시 후 다시 시도해 주세요.',
  server: '서버 오류가 났어요(5xx). Colab 런타임 상태를 확인해 주세요.',
  bad_request: '요청 형식 오류예요(400). 입력이 너무 길거나 설정이 맞지 않을 수 있어요.',
  unknown: '알 수 없는 오류가 났어요.',
}

/** Gemini has no Colab runtime or ngrok to check, so these kinds say something else there. */
const GEMINI_ERROR_TEXT: Partial<Record<LlmErrorKind, string>> = {
  network: 'Gemini에 연결하지 못했어요. 인터넷 연결을 확인하고 잠시 후 다시 시도해 주세요.',
  unauthorized: '인증에 실패했어요(401/403). Gemini API 키가 맞는지 확인해 주세요.',
  rate_limit: '요청이 너무 많아요(429). 무료 키는 횟수 제한이 있으니 잠시 후 다시 시도해 주세요.',
  server: 'Gemini 서버 오류가 났어요(5xx). 잠시 후 다시 시도해 주세요.',
}

/** The message for an error kind, worded for the server in use. */
export function errorText(kind: LlmErrorKind, cfg: LlmConfig): string {
  return (isGoogle(cfg.baseUrl) && GEMINI_ERROR_TEXT[kind]) || ERROR_TEXT[kind]
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl.trim()).hostname
  } catch {
    return ''
  }
}

/** 주소에 경로가 없으면(ngrok·vLLM 루트) /v1을 붙이고, 경로가 있으면 그대로 쓴다(예: Gemini의 /v1beta/openai). */
export function apiRoot(baseUrl: string) {
  const u = baseUrl.trim().replace(/\/+$/, '')
  try {
    if (new URL(u).pathname.replace(/\/+$/, '') !== '') return u
  } catch {
    /* 주소 형식이 아니면 아래처럼 붙여 두고, 요청이 실패하면 network 오류로 알린다 */
  }
  return `${u}/v1`
}

/** ngrok 무료 주소인지. 경고 페이지를 건너뛰는 헤더는 ngrok에만 보낸다(다른 서버에는 CORS 사전 요청만 늘린다). */
export function isNgrok(baseUrl: string): boolean {
  return /(^|\.)ngrok(-free)?\.(app|dev|io)$/.test(hostOf(baseUrl))
}

/** vLLM 전용 옵션(chat_template_kwargs)을 받지 않는 OpenAI 호환 서버 */
export function isGoogle(baseUrl: string): boolean {
  return hostOf(baseUrl) === 'generativelanguage.googleapis.com'
}

/** Qwen3 계열 생각 단계 끄기/켜기. vLLM에만 보내고, Gemini 같은 다른 서버에는 보내지 않는다. */
function thinkingParams(cfg: LlmConfig, thinking: boolean) {
  return isGoogle(cfg.baseUrl) ? {} : { chat_template_kwargs: { enable_thinking: thinking } }
}

function headers(cfg: LlmConfig): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  // ngrok 무료 주소는 브라우저 요청에 경고 페이지를 끼워 넣는다. 이 헤더로 건너뛴다.
  if (isNgrok(cfg.baseUrl)) h['ngrok-skip-browser-warning'] = '1'
  if (cfg.apiKey.trim()) h.Authorization = `Bearer ${cfg.apiKey.trim()}`
  return h
}

function classify(status: number): LlmErrorKind {
  if (status === 401 || status === 403) return 'unauthorized'
  if (status === 404) return 'not_found'
  if (status === 429) return 'rate_limit'
  if (status === 400 || status === 422) return 'bad_request'
  if (status >= 500) return 'server'
  return 'unknown'
}

async function request(cfg: LlmConfig, path: string, init: RequestInit) {
  let res: Response
  try {
    res = await fetch(`${apiRoot(cfg.baseUrl)}${path}`, { ...init, headers: headers(cfg) })
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e
    throw new LlmError('network', errorText('network', cfg))
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    const kind = classify(res.status)
    throw new LlmError(kind, `${errorText(kind, cfg)}${body ? `\n${body.slice(0, 300)}` : ''}`, res.status)
  }
  return res
}

/** 연결 확인: 모델 목록을 받아 설정한 모델이 있는지 본다 */
export async function checkConnection(cfg: LlmConfig): Promise<string[]> {
  const res = await request(cfg, '/models', { method: 'GET', signal: AbortSignal.timeout(15000) })
  const json = await res.json()
  // Gemini는 모델 ID를 "models/gemini-…"로 돌려준다. 요청에는 앞부분 없이 쓰므로 맞춰서 비교한다.
  const ids: string[] = (json.data ?? []).map((m: { id: string }) => m.id.replace(/^models\//, ''))
  if (cfg.model && !ids.includes(cfg.model)) {
    throw new LlmError('not_found', `${ERROR_TEXT.not_found}\n서버의 모델: ${ids.join(', ') || '(없음)'}`, 404)
  }
  return ids
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/**
 * 스트리밍 없이 JSON 한 덩어리를 받는다(판정용).
 * vLLM 구조화 출력(response_format json_schema)으로 형식을 강제하고, 그래도 깨지면 본문에서 { … }를 찾아 읽는다.
 */
export async function chatJson<T>(
  cfg: LlmConfig,
  messages: ChatMessage[],
  schema: { name: string; schema: object },
  signal?: AbortSignal,
): Promise<{ value: T; raw: string }> {
  const res = await request(cfg, '/chat/completions', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      model: cfg.model,
      messages,
      stream: false,
      temperature: 0,
      max_tokens: 1200,
      ...thinkingParams(cfg, false),
      response_format: { type: 'json_schema', json_schema: { name: schema.name, schema: schema.schema } },
    }),
  })
  const json = await res.json()
  const raw: string = json.choices?.[0]?.message?.content ?? ''
  try {
    return { value: JSON.parse(raw) as T, raw }
  } catch {
    const m = raw.match(/\{[\s\S]*\}/)
    if (m) {
      try {
        return { value: JSON.parse(m[0]) as T, raw }
      } catch {
        /* 아래에서 오류 */
      }
    }
    throw new LlmError('unknown', `판정 결과를 JSON으로 읽지 못했어요.\n${raw.slice(0, 200)}`)
  }
}

/**
 * OpenAI 호환 스트리밍. 토큰이 올 때마다 onDelta를 부르고, 끝나면 전체 답변을 돌려준다.
 * 중지(signal abort)하면 AbortError를 던지며, 그때까지 받은 글자는 onDelta로 이미 전달돼 있다.
 */
export async function streamChat(
  cfg: LlmConfig,
  messages: ChatMessage[],
  onDelta: (text: string) => void,
  signal?: AbortSignal,
  opts: { temperature?: number; maxTokens?: number; thinking?: boolean } = {},
): Promise<string> {
  const res = await request(cfg, '/chat/completions', {
    method: 'POST',
    signal,
    body: JSON.stringify({
      model: cfg.model,
      messages,
      stream: true,
      temperature: opts.temperature ?? 0.2,
      // 생각을 켜면 생각 토큰도 이 한도에 들어가므로 넉넉히 준다
      max_tokens: opts.maxTokens ?? (opts.thinking ? 3000 : 800),
      // Qwen3 계열 생각(thinking) 단계 켜기/끄기(vLLM chat_template_kwargs). 생각 내용은 reasoning_content로 오고 버린다.
      ...thinkingParams(cfg, !!opts.thinking),
    }),
  })
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let full = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') return full
      try {
        const json = JSON.parse(data)
        if (json.error) throw new LlmError('server', `${errorText('server', cfg)}\n${json.error.message ?? ''}`)
        // reasoning_content(생각)는 버리고 content만 쓴다
        const piece: string = json.choices?.[0]?.delta?.content ?? ''
        if (piece) {
          full += piece
          onDelta(piece)
        }
      } catch (e) {
        if (e instanceof LlmError) throw e
      }
    }
  }
  return full
}
