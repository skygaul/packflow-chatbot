import type { Judgement } from './judge.ts'

/**
 * Human feedback (PRD §4-7). Stored only in this browser (localStorage); never sent to a server.
 * A record holds the question, answer, evidence, and automatic judgement so it can be compared with the judge after export.
 */
export type Vote = 'up' | 'down'

export interface FeedbackRecord {
  /** Same as the conversation turn id */
  id: string
  at: string
  updatedAt: string
  question: string
  answer: string
  sources: { id: string; via: string[]; cosine?: number; bm25?: number; rerank?: number }[]
  cited: string[]
  /** Content sentences with a source, counted in code (fluency is judge.fluent) */
  coverage?: { sourced: number; total: number }
  weak: boolean
  status: string
  settings: Record<string, unknown>
  /** Generated once more because the first answer had no citation; firstAnswer is that first answer */
  retried?: boolean
  firstAnswer?: string
  judge?: Judgement
  vote: Vote | null
  memo: string
}

const KEY = 'pf.feedback.v1'

export function loadFeedback(): FeedbackRecord[] {
  try {
    const raw = localStorage.getItem(KEY)
    const v = raw ? JSON.parse(raw) : []
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

/** Returns whether saving succeeded. False when storage is blocked or full. */
export function saveFeedback(list: FeedbackRecord[]): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(list))
    return true
  } catch {
    return false
  }
}

/** Replaces the record with the same id, or appends it to the end if there is none. Records with neither a vote nor a memo are removed. */
export function upsert(list: FeedbackRecord[], rec: FeedbackRecord): FeedbackRecord[] {
  const empty = rec.vote === null && rec.memo.trim() === ''
  const rest = list.filter((r) => r.id !== rec.id)
  if (empty) return rest
  const i = list.findIndex((r) => r.id === rec.id)
  if (i < 0) return [...rest, rec]
  const next = [...list]
  next[i] = rec
  return next
}

/** Automatic judgement counts as a "pass" at score 4 or higher (minor issues only, or no problems). */
export const judgePass = (j: Judgement) => j.score >= 4

/** Agreement between automatic judgement and human evaluation. Counts only records that have both a judgement and a vote. */
export function agreement(list: FeedbackRecord[]) {
  const both = list.filter((r) => r.vote && r.judge)
  const same = both.filter((r) => (r.vote === 'up') === judgePass(r.judge!))
  return { n: both.length, same: same.length }
}

/** Downloads the full feedback list as one JSON file. */
export function exportFeedback(list: FeedbackRecord[]) {
  const a = agreement(list)
  const payload = {
    exportedAt: new Date().toISOString(),
    count: list.length,
    agreement: { ...a, rule: '자동 판정 점수 4 이상을 합격으로 보고, 좋아요와 같으면 일치' },
    records: list,
  }
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `packflow-feedback-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
