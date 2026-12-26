// Preserve the original role union. A v3.1 model invocation never acquires
// permissions introduced after its snapshot.
import type { Provider } from '../../server/model'
import type { Provider as Before } from './control31/server/model'
export function forControl(provider: Provider): Before {
  return async (role, ...args) => {
    const result = await provider(role, ...args)
    if (result.usage.role !== role) throw Error('ROLE_MISMATCH')
    return { ...result, usage: { ...result.usage, role } }
  }
}
