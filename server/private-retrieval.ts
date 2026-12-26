import { canStore, privateTurn, type Facts, type Memory } from './domain'
import { asksForRecall, activeStyle, recall, type Related } from './recall'

// Deliberately separate from public retrieval. Never write private vectors, use
// a shared result cache, make a remote call, or keep a transaction open in ONNX.
export async function transientScores(
  text: string,
  f: Facts,
  cards: Memory[],
  signal?: AbortSignal,
  check?: () => Promise<void>,
  encodeOverride?: (s: string, query?: boolean) => Promise<string>,
): Promise<Related[]> {
  if (!cards.length || privateTurn(f) || f.critical || f.checkSafety || f.finish) return []
  const known = new Set(recall(text, f, cards).map((c) => c.id))
  const wider = asksForRecall(text)
  const pool = cards
    .filter((c) => (known.has(c.id) || wider) && canStore(c.text) && !activeStyle(c))
    .sort((a, b) => Number(known.has(b.id)) - Number(known.has(a.id)))
    .slice(0, 12)
  if (!pool.length) return []
  const start = performance.now()
  const scores: Related[] = []
  const local = async (s: string, query = false): Promise<number[]> => {
    const encode = encodeOverride ?? (await import('./encoder')).encode
    const vector: unknown = JSON.parse(await encode(s, query))
    if (!Array.isArray(vector) || vector.length !== 512 || !vector.every(Number.isFinite))
      throw Error('INVALID_VECTOR')
    return vector
  }
  await check?.()
  signal?.throwIfAborted()
  let query: number[]
  try {
    query = await local(text, true)
  } catch {
    return []
  }
  for (const card of pool) {
    signal?.throwIfAborted()
    if (performance.now() - start > 1400) break
    if (scores.length % 4 === 0) await check?.()
    try {
      const embedding = await local(card.text)
      const score = embedding.reduce((v, x, i) => v + x * query[i], 0)
      scores.push({ id: card.id, score })
    } catch {
      return []
    }
  }
  await check?.()
  signal?.throwIfAborted()
  return scores
}
