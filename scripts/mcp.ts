// stdio is deliberately restricted to the same public, read-only knowledge gateway.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { invoke, publicTools } from '../server/tools'
import { db } from '../server/db'
const srv = new McpServer({ name: 'havenmind-public', version: '3.0.0' })
for (const name of publicTools) {
  srv.registerTool(
    name,
    {
      description:
        name === 'knowledge_search'
          ? '查询心理支持公开资料及摘要'
          : '查询经核对的公开资料链接，不涉及个人数据',
      inputSchema: { query: z.string().trim().min(1).max(120) },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const hits = await invoke('public', name, { query }, publicTools, {})
      const records = hits.map((s) => ({
        title: s.title,
        id: s.id,
        url: s.url,
        source: s.source,
        ...(name === 'knowledge_search' ? { summary: s.text } : {}),
      }))
      return { content: [{ type: 'text', text: JSON.stringify(records) }] }
    },
  )
}
await srv.connect(new StdioServerTransport())
process.stdin.on('end', async () => {
  await db.end()
})
