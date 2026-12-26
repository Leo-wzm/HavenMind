'use client'
// In-memory binding is not a session credential. Cookies stay httpOnly. A form
// left open in another tab must never submit its draft to a replacement account.
let binding = ''
let refreshing = false
const channel =
  typeof window !== 'undefined' && 'BroadcastChannel' in window
    ? new BroadcastChannel('hm-persistent-auth')
    : undefined
function clearView() {
  if (refreshing) return
  refreshing = true
  binding = ''
  document.documentElement.style.visibility = 'hidden'
  window.location.reload()
}
if (channel) channel.onmessage = clearView
if (typeof window !== 'undefined') {
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) clearView()
  })
  window.addEventListener('storage', (e) => {
    if (e.key === 'hm-persistent-auth-change') clearView()
  })
}
export async function sessionFetch(url: string, options: RequestInit = {}) {
  if (refreshing) throw Error('登录状态已变化')
  const headers = new Headers(options.headers)
  const auth = url === '/api/login' || url === '/api/register'
  if (binding && !auth) headers.set('x-haven-session', binding)
  const response = await fetch(url, { ...options, headers, cache: 'no-store' })
  if (
    (response.status === 401 && !auth && binding) ||
    response.headers.get('x-haven-stale') === '1'
  ) {
    clearView()
    throw Error('登录状态已变化')
  }
  const tag = response.headers.get('x-haven-session')
  if (response.ok && tag) {
    if (binding && tag !== binding && !auth) {
      clearView()
      throw Error('登录状态已变化')
    }
    binding = tag
  }
  if (response.ok && (auth || url === '/api/logout')) {
    if (!auth) binding = ''
    if (channel) channel.postMessage('changed')
    else
      try {
        localStorage.setItem('hm-persistent-auth-change', crypto.randomUUID())
      } catch {}
  }
  return response
}
