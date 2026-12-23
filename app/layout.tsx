import type { Metadata } from 'next'
import './style.css'
export const metadata: Metadata = { title: '心屿 · HavenMind', description: '按自己的节奏聊一聊。' }
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  )
}
