import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import catalog from '../content/skills.json'
import type { Skill } from './domain'
const cache = new Map<Skill, string>()
export function loadSkill(key: Skill) {
  if (!Object.hasOwn(catalog, key)) throw Error('UNKNOWN_SKILL')
  const meta = catalog[key]
  if (!cache.has(key)) {
    const body = readFileSync(join('content', 'skills', key, 'SKILL.md'), 'utf8').trim()
    if (!body.startsWith('# ' + meta.name) || !body.includes(meta.exit))
      throw Error('INVALID_SKILL')
    cache.set(key, body)
  }
  return { ...meta, body: cache.get(key)! }
}
