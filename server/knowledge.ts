import { ranks } from './cache'
import { selectFacets } from './facet-ranker'
import { q } from './db'
export type Source = {
  id: string
  doc: string
  title: string
  source: string
  url: string
  text: string
  sha256: string
  mode: string
  cache?: string
  revision?: string
  fetched?: string
  rank?: number
  facet?: boolean
}
export function terms(input: string) {
  const words: string[] = input.toLowerCase().match(/[a-z0-9]+/g) ?? []
  for (const seq of input.match(/[\p{Script=Han}]+/gu) ?? []) {
    for (let i = 0; i < seq.length; i++) {
      if (!'的了你我他她是一个很在有吗怎么什么为什么请能些给不啊呢就'.includes(seq[i]))
        words.push(seq[i])
      if (i > 0) words.push(seq.slice(i - 1, i + 1))
    }
  }
  return words
}
export function lexical(rows: Record<string, any>[], query: string) {
  const docs = rows.map((x) => terms(x.data.title + ' ' + x.data.tags + ' ' + x.data.text))
  const mean = docs.reduce((s, d) => s + d.length, 0) / docs.length
  const weights = [...new Set(terms(query))].map((t) => {
    const df = docs.filter((d) => d.includes(t)).length
    return [
      t,
      Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)) * (t.length === 1 ? 0.28 : 1),
    ] as const
  })
  return docs
    .map((d, i) => ({
      id: rows[i].id,
      score: weights.reduce((s, [t, idf]) => {
        const f = d.filter((x) => x === t).length
        return s + (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.length) / mean))
      }, 0),
    }))
    .filter((x) => x.score > 0.25)
    .sort((a, b) => b.score - a.score)
}
export async function retrieve(query: string, hybrid = true, facets = true): Promise<Source[]> {
  const rows = await q('SELECT id,doc,data FROM knowledge WHERE active ORDER BY id')
  if (!rows.length || !query.trim()) return []
  const lex = lexical(rows, query)
  let dense: { id: string; score: number }[] = [],
    mode = 'bm25'
  let cache = 'bypass'
  if (hybrid)
    try {
      const hit = await ranks(
        query,
        JSON.stringify(rows.map((r) => [r.id, r.data.revision])),
        async () => {
          const { encode } = await import('./encoder')
          const v = await encode(query, true)
          return (
            await q(
              'SELECT id,1-(embedding <=> $1::vector) AS score FROM knowledge WHERE active AND embedding IS NOT NULL ORDER BY embedding <=> $1::vector LIMIT 12',
              [v],
            )
          ).filter((x) => x.score > 0.5) as typeof dense
        },
      )
      dense = hit.list
      cache = hit.cache
      mode = 'hybrid'
    } catch {
      mode = 'bm25_fallback'
    }
  // In normal operation reject empty semantic candidate sets instead of relying
  // on a coincidental pair of characters in the body. If encoding actually failed,
  // lexical results require an explicit subject match in public title/tags.
  if (mode === 'hybrid' && !dense.length) return []
  const allowed =
    mode === 'hybrid'
      ? lex
      : lex.filter((hit) => {
          const row = rows.find((r) => r.id === hit.id)
          return (
            row &&
            terms(query).some(
              (w) =>
                w.length > 1 &&
                !/^(?:资料|查询|查一|如何|怎样|可以|什么|怎么|关于|帮助|问题|日常|需要|一下)$/.test(
                  w,
                ) &&
                (row.data.title + ' ' + row.data.tags).includes(w),
            )
          )
        })
  const pool = rankKnowledge(rows, query, allowed, dense, mode, cache)
  if (mode !== 'hybrid' || !facets) return pool
  // A hard upper bound of two public subqueries. No recursive split or new document.
  return selectFacets(query, pool, (part) => retrieve(part, true, false), 'margin')
}
// Pure ranking stage shared with the component evaluation. No prompt/agent routing here.
export function rankKnowledge(
  rows: Record<string, any>[],
  query: string,
  lex: { id: string; score: number }[],
  dense: { id: string; score: number }[],
  mode: string,
  cache = 'bypass',
  rerank = true,
  maxResults = 3,
) {
  const ids = new Map<string, number>()
  for (const list of [lex, dense])
    list.slice(0, 10).forEach((d, i) => ids.set(d.id, (ids.get(d.id) ?? 0) + 1 / (20 + i + 1)))
  const seen = new Set<string>(),
    result: Source[] = []
  const phrases = [
    ...new Set(
      terms(query).filter(
        (t) =>
          t.length > 1 &&
          !['资料', '一下', '关于', '想查', '查一', '怎么', '如何', '什么'].includes(t),
      ),
    ),
  ]
  const ranked = [...ids]
    .map(([id, rrf]) => {
      const item = rows.find((r) => r.id === id)?.data
      const hits = phrases.filter((t) => (item?.title + ' ' + item?.tags).includes(t)).length
      const score = !rerank
        ? rrf
        : rrf * 10 +
          0.4 * (dense.find((v) => v.id === id)?.score ?? 0) +
          Math.min(0.45, hits * 0.15)
      return { id, score }
    })
    .sort((a, b) => b.score - a.score)
  for (const { id, score } of ranked) {
    const row = rows.find((r) => r.id === id)
    if (!row || seen.has(row.doc)) continue
    const { title, url, text, source, sha256 } = row.data
    if (!/^https:\/\/www\.(nhs\.uk|nimh\.nih\.gov)\//.test(url)) continue
    const strong = terms(query).some(
      (t) =>
        t.length > 1 &&
        ![
          '什么',
          '怎么',
          '可以',
          '不能',
          '不是',
          '一个',
          '时候',
          '一些',
          '最近',
          '帮助',
          '关于',
          '资料',
          '如何',
          '能够',
          '有什',
        ].includes(t) &&
        (title + row.data.tags + text).includes(t),
    )
    if (
      !(strong && lex.some((l) => l.id === id && l.score >= 1.05)) &&
      !dense.some((d) => d.id === id && d.score >= 0.64)
    )
      continue
    result.push({
      id,
      doc: row.doc,
      title,
      url,
      text,
      source,
      sha256,
      mode,
      cache,
      revision: row.data.revision,
      fetched: row.data.fetched,
      rank: Number(score.toFixed(4)),
    })
    seen.add(row.doc)
    if (result.length >= maxResults) break
  }
  return result
}
