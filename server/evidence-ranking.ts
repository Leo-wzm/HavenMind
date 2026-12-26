// OpenClaw's hybrid scoring and MMR inspired these alternatives. Only reorder
// sources already admitted by rankKnowledge. Never retrieve, change the text,
// recalibrate confidence, or admit a source on the strength of diversity.
import type { Source } from './knowledge'

export const rankingMethods = [
  'current',
  'weighted',
  'mmr',
  'weightedMmr',
  'coverage',
  'tagCoverage',
  'routed',
] as const
export type RankingMethod = (typeof rankingMethods)[number]
type Hit = { id: string; score: number }

function tokens(text: string, withSingles = true) {
  const out = new Set<string>()
  for (const part of text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? []) {
    if (/^[a-z0-9]/.test(part)) {
      out.add(part)
      continue
    }
    const chars = Array.from(part)
    for (let i = 0; i < chars.length; i++) {
      if (withSingles) out.add(chars[i])
      if (i) out.add(chars[i - 1] + chars[i])
    }
  }
  return out
}

function similarity(left: Set<string>, right: Set<string>) {
  let common = 0
  for (const w of left) if (right.has(w)) common++
  const n = left.size + right.size - common
  return n ? common / n : 0
}

export function meanOverlap(rows: readonly Source[]) {
  const words = rows.map((r) => tokens(r.text))
  let pairs = 0,
    total = 0
  for (let i = 0; i < words.length; i++)
    for (let j = i + 1; j < words.length; j++) {
      total += similarity(words[i], words[j])
      pairs++
    }
  return pairs ? total / pairs : null
}

// Only promote a *different* source when a separate clause has text support.
// Generic question wording must not count as evidence for an additional need.
const generic =
  /^(?:怎么|如何|什么|请问|一下|想查|能否|帮我|最近|现在|资料|了解|想要|可以|需要|咨询|关于|帮助|希望|想知|知道|想找|看看|有关|哪些|建议|办法|我想|自己|想看|应该|时候|问题|起来|查查|还有|同时|另外|的话|以及)$/
function facets(query: string, rows: readonly Source[], tags?: ReadonlyMap<string, string>) {
  const clauses = query
    .split(/[，。！？?；;、,!\n]|同时|另外|还想|也想|以及|顺便|还有/u)
    .map((p) => [...tokens(p, false)].filter((token) => !generic.test(token)))
    .filter((terms) => terms.length)
  if (clauses.length < 2) return []
  const subjects = rows.map((row) =>
    tokens(row.title + ' ' + (tags ? (tags.get(row.id) ?? '') : row.text), false),
  )
  const interests = new Set<number>()
  for (const terms of clauses) {
    const scores = subjects.map((set) => terms.reduce((acc, w) => acc + Number(set.has(w)), 0))
    const best = Math.max(...scores)
    if (best > 0 && scores.indexOf(best) === scores.lastIndexOf(best))
      interests.add(scores.indexOf(best))
  }
  // With curated metadata, promote only if the first answer is independently
  // supported and there is exactly one other unambiguous interest.
  if (tags && (!interests.has(0) || interests.size !== 2)) return []
  return interests.size >= 2 ? [...interests] : []
}

export function protectFacets(
  query: string,
  pool: readonly Source[],
  tags: ReadonlyMap<string, string>,
) {
  if (!/另外|另一个|也想|还想|以及|同时|一方面|另一方面|分别|顺便|还有|[？?].+?[？?]/u.test(query))
    return []
  return facets(query, pool, tags).map((i) => pool[i].id)
}
export function selectEvidence(
  pool: readonly Source[],
  lex: readonly Hit[],
  dense: readonly Hit[],
  method: RankingMethod = 'current',
  query = '',
  tags: ReadonlyMap<string, string> = new Map(),
): Source[] {
  if (!pool.length) return []
  if (method === 'current' || pool.length === 1) return pool.slice(0, 3)
  const weighted = method === 'weighted' || method === 'weightedMmr'
  // Two clauses can simply be a description followed by one question.
  // Only enable the second-topic bonus for a coordinated request.
  const paired =
    /另外|另一个|也想|还想|以及|同时|一方面|另一方面|分别|顺便|还有|[？?].+?[？?]/u.test(query)
  const primary =
    method === 'coverage'
      ? facets(query, pool)
      : method === 'tagCoverage' || (method === 'routed' && paired)
        ? facets(query, pool, tags)
        : []
  if (method === 'coverage' && !primary.length) return pool.slice(0, 3)
  const keywords = new Map(lex.map((hit) => [hit.id, hit.score]))
  const cos = new Map(dense.map((hit) => [hit.id, hit.score]))
  // Local BM25 produces unbounded positive scores. Saturate and scale it
  // relative to the strongest eligible cosine, not the raw BM25 magnitude.
  const maxLex = Math.max(0, ...pool.map((r) => keywords.get(r.id) ?? 0))
  const maxVector = Math.max(0, ...pool.map((r) => cos.get(r.id) ?? 0))
  const items = pool.map((row, index) => {
    const bm = keywords.get(row.id) ?? 0
    const semantic = cos.get(row.id) ?? 0
    const kw = maxLex > 0 ? Math.min(bm / (1 + bm), (bm / maxLex) * (maxVector || 1)) : 0
    const score = weighted ? 0.7 * semantic + 0.3 * kw : (row.rank ?? 0)
    return { row, index, score, words: tokens(row.text) }
  })
  if (method === 'weighted')
    return items
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, 3)
      .map((t) => t.row)
  const high = Math.max(...items.map((i) => i.score)),
    low = Math.min(...items.map((i) => i.score))
  const chosen: typeof items = []
  while (items.length && chosen.length < 3) {
    let best = 0,
      bestValue = -Infinity
    for (const [k, item] of items.entries()) {
      const relevance = high === low ? 1 : (item.score - low) / (high - low)
      const redundancy = Math.max(0, ...chosen.map((t) => similarity(item.words, t.words)))
      // First keep the strongest answer. Then give up to half of relevance
      // weight to a document independently supported by a query clause.
      const utility =
        chosen.length && primary.length && (method === 'coverage' || chosen.length === 1)
          ? 0.5 * relevance + 0.5 * Number(primary.includes(item.index))
          : relevance
      const value = 0.7 * utility - 0.3 * redundancy
      if (value > bestValue || (value === bestValue && item.score > items[best].score)) {
        best = k
        bestValue = value
      }
    }
    chosen.push(items.splice(best, 1)[0])
  }
  return chosen.map((t) => t.row)
}
