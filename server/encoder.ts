import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { Tokenizer } from '@huggingface/tokenizers'
import * as ort from 'onnxruntime-web'
const asset = (file: string, sha: string) => {
  const data = readFileSync('assets/encoder/' + file)
  if (createHash('sha256').update(data).digest('hex') !== sha)
    throw new Error('encoder checksum mismatch')
  return data
}
async function setup() {
  ort.env.wasm.numThreads = 1
  const tok = new Tokenizer(
    JSON.parse(
      asset(
        'tokenizer.json',
        '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
      ).toString(),
    ),
    JSON.parse(
      asset(
        'tokenizer_config.json',
        'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
      ).toString(),
    ),
  )
  const model = await ort.InferenceSession.create(
    new Uint8Array(
      asset(
        'model_quantized.onnx',
        '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
      ),
    ),
    { executionProviders: ['wasm'] },
  )
  return { tok, model }
}
let encoder: ReturnType<typeof setup> | undefined
export async function encode(text: string, query = false) {
  const { tok, model } = await (encoder ??= setup())
  const ids = tok.encode(
    (query ? '为这个句子生成表示以用于检索相关文章：' : '') + text.slice(0, 350),
  ).ids
  const feeds: Record<string, ort.Tensor> = {}
  for (const name of model.inputNames) {
    const tokens = name === 'input_ids' ? ids : ids.map(() => (name === 'attention_mask' ? 1 : 0))
    feeds[name] = new ort.Tensor('int64', BigInt64Array.from(tokens.map((n) => BigInt(n))), [
      1,
      ids.length,
    ])
  }
  const out = await model.run(feeds)
  const hidden = out.last_hidden_state ?? out[model.outputNames[0]]
  const cls = Array.from(hidden.data as Float32Array).slice(0, 512)
  const norm = Math.hypot(...cls)
  if (cls.length !== 512 || !norm) throw new Error('embedding error')
  return JSON.stringify(cls.map((v) => v / norm))
}
