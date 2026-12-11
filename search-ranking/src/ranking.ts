import type {
  EvidenceSearchCandidate,
  EvidenceSearchHighlight,
  EvidenceSearchRankedCandidate,
} from "@outer/services/evidence-search"

const WORD_PATTERN = /[\p{L}\p{N}]+/gu
const MAX_EXCERPT_LENGTH = 240
const MAX_HIGHLIGHTS = 12
const RECENCY_HORIZON_DAYS = 365

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase("und").trim()
}

function queryTerms(value: string): ReadonlyArray<string> {
  return [...new Set(normalizeSearchText(value).match(WORD_PATTERN) ?? [])]
}

function keywordMatch(
  terms: ReadonlyArray<string>,
  fields: ReadonlyArray<{ readonly text: string }>,
) {
  if (terms.length === 0) return 0
  const words = new Set(
    fields.flatMap(
      (field) => normalizeSearchText(field.text).match(WORD_PATTERN) ?? [],
    ),
  )
  return terms.filter((term) => words.has(term)).length / terms.length
}

function exactPhraseBoost(
  query: string,
  fields: ReadonlyArray<{ readonly text: string }>,
) {
  const phrase = normalizeSearchText(query)
  return phrase.length > 0 &&
    fields.some((field) => normalizeSearchText(field.text).includes(phrase))
    ? 0.15
    : 0
}

function recencyBoost(lastActivityAt: string, newestMs: number) {
  const at = Date.parse(lastActivityAt)
  if (!Number.isFinite(at) || !Number.isFinite(newestMs)) return 0
  const ageDays = Math.max(0, newestMs - at) / 86_400_000
  return (
    0.15 *
    Math.max(
      0,
      1 - Math.min(RECENCY_HORIZON_DAYS, ageDays) / RECENCY_HORIZON_DAYS,
    )
  )
}

function snippets(
  candidate: EvidenceSearchCandidate,
  terms: ReadonlyArray<string>,
) {
  const highlights: EvidenceSearchHighlight[] = []
  const excerpts: string[] = []
  for (const field of candidate.fields) {
    const text = normalizeSearchText(field.text)
    let first = -1
    for (const term of terms) {
      const start = text.indexOf(term)
      if (start < 0) continue
      if (first < 0 || start < first) first = start
      if (highlights.length < MAX_HIGHLIGHTS)
        highlights.push({
          field: field.name,
          start,
          end: start + term.length,
          text: text.slice(start, start + term.length),
        })
    }
    if (first >= 0) {
      const from = Math.max(0, first - 80)
      excerpts.push(text.slice(from, from + MAX_EXCERPT_LENGTH))
    }
  }
  return { excerpts: excerpts.slice(0, 3), highlights }
}

export function rankCandidates(input: {
  readonly query: string
  readonly candidates: ReadonlyArray<EvidenceSearchCandidate>
}): ReadonlyArray<EvidenceSearchRankedCandidate> {
  const terms = queryTerms(input.query)
  let newestMs = Number.NEGATIVE_INFINITY
  for (const candidate of input.candidates) {
    const at = Date.parse(candidate.lastActivityAt)
    if (Number.isFinite(at) && at > newestMs) newestMs = at
  }
  return input.candidates.map((candidate) => {
    const score =
      0.7 * keywordMatch(terms, candidate.fields) +
      exactPhraseBoost(input.query, candidate.fields) +
      recencyBoost(candidate.lastActivityAt, newestMs)
    return {
      candidateId: candidate.candidateId,
      score: Math.min(1, Math.max(0, Number(score.toFixed(6)))),
      ...snippets(candidate, terms),
    }
  })
}
