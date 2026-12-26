import { existsSync, mkdirSync } from 'node:fs'

// Keep new runs separate from the immutable, paired 3.2 results.
export function runFile(file: string) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(file) || file === '.' || file === '..') throw Error('Invalid result name')
  mkdirSync('evaluation/runs', { recursive: true })
  return 'evaluation/runs/' + file
}

// A standalone study may use a pinned input when its prerequisite has not been rerun.
export function studyInput(file: string) {
  const local = runFile(file)
  return existsSync(local) ? local : 'evaluation/evidence/' + file
}
