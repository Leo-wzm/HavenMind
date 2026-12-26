// Optional stage after full-query admission. Independent read-only public search
// may support switching slots 2 and 3; it cannot add a source, replace its text
// with another chunk from the same article, or change the original first choice.
import type { Source } from './knowledge'

type Pair = readonly [string, string]
export type FacetPolicy = 'withinPool' | 'strict' | 'sameChunk' | 'margin'
export type FacetSearch = (query: string) => Promise<readonly Source[]>
const additive = /另外|另一个问题是|顺便|还想|也想|同时想|以及|还有[，,]|再了解|另一方面/u

export function splitQuestions(query: string): Pair | undefined {
  const text = query.normalize('NFKC').trim()
  if (!text || text.length > 180) return
  // Punctuation inside reported speech cannot open an additional search.
  const visible = text.replace(/“[^”]*”|「[^」]*」|"[^"]*"/gu, (s) => ' '.repeat(s.length))
  const question = visible.indexOf('?')
  const cut =
    question >= 0 && visible.slice(question + 1).trim().length >= 5
      ? question + 1
      : visible.search(additive)
  if (cut < 0) return
  const left = text.slice(0, cut).trim()
  const right = text
    .slice(cut)
    .replace(/^[\s,。?;!]+/u, '')
    .trim()
  if ([left, right].some((s) => s.replace(/[^\p{L}\p{N}]/gu, '').length < 5)) return
  if (!visible.includes('?') && !additive.test(visible)) return
  return [left, right]
}

function agrees(entry: Source, candidate: Source) {
  return (
    entry.doc === candidate.doc &&
    entry.sha256 === candidate.sha256 &&
    entry.revision === candidate.revision &&
    entry.url === candidate.url
  )
}

function eligibleIndex(original: readonly Source[], hits: readonly Source[], policy: FacetPolicy) {
  const first =
    policy === 'withinPool' ? hits.find((r) => original.some((s) => agrees(s, r))) : hits[0]
  if (!first) return -1
  const i = original.findIndex((s) => agrees(s, first))
  if (i < 0 || (policy === 'sameChunk' && original[i].id !== first.id)) return -1
  if (policy === 'margin') {
    const other = hits.find((s) => s.doc !== first.doc)
    if (
      !Number.isFinite(first.rank) ||
      (other && (!Number.isFinite(other.rank) || (first.rank ?? 0) - (other.rank ?? 0) < 0.05))
    )
      return -1
  }
  return i
}

// Require two distinct admitted articles. Matching a document does not imply
// two chunks from that article contain the same claim.
export function pivot(
  pool: readonly Source[],
  branches: readonly [readonly Source[], readonly Source[]],
  policy: FacetPolicy = 'strict',
): Source[] {
  const original = pool.slice(0, 3)
  if (original.length < 3 || new Set(original.map((s) => s.doc)).size !== 3) return original
  const indices = branches.map((hits) => eligibleIndex(original, hits, policy))
  if (indices.includes(-1)) return original
  if (indices[0] === indices[1] || !indices.includes(0)) return original
  const secondary = indices[0] || indices[1]
  const ordered = [original[0], original[secondary], original[3 - secondary]]
  return ordered.map((r, index) => (index < 2 ? { ...r, facet: true } : r))
}

// Pass a non-recursive lookup. Serial calls bound local encoder concurrency.
// Fall back to the exact initial evidence if either branch lacks semantic results.
export async function selectFacets(
  query: string,
  pool: readonly Source[],
  search: FacetSearch,
  policy: FacetPolicy = 'strict',
): Promise<Source[]> {
  const base = pool.slice(0, 3)
  if (base.length !== 3 || base.some((r) => r.mode !== 'hybrid')) return base
  const pair = splitQuestions(query)
  if (!pair) return base
  try {
    const a = await search(pair[0])
    if (!a.length || a.some((r) => r.mode !== 'hybrid')) return base
    // No second search can repair a failed first-branch proof.
    if (eligibleIndex(base, a, policy) < 0) return base
    const b = await search(pair[1])
    if (!b.length || b.some((r) => r.mode !== 'hybrid')) return base
    return pivot(base, [a, b], policy)
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err
    return base
  }
}
