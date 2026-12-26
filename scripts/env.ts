import { randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
if (!existsSync('.env.local')) {
  const pw = randomBytes(24).toString('hex')
  writeFileSync(
    '.env.local',
    `PG_PASSWORD=${pw}
DATABASE_URL=postgresql://haven:${pw}@127.0.0.1:18464/havenmind_v3
DATA_KEY=${randomBytes(32).toString('hex')}
DEEPSEEK_API_KEY=
NEXT_TELEMETRY_DISABLED=1
`,
    { mode: 0o600, flag: 'wx' },
  )
  console.log('已创建 .env.local，请配置模型密钥。')
}
