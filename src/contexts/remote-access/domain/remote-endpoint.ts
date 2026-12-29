export type RemoteEndpoint = {
  user: string
  host: string
  port: number
  identityFile: string
  connectTimeoutMs: number
}

export function isRemoteExecution(env: NodeJS.ProcessEnv, marker: Record<string, string> = {}): boolean {
  return Boolean(env.SSH_CLIENT || env.SSH_TTY || env.OC_LOCAL_USER || marker.OC_LOCAL_USER)
}

export function resolveRemoteEndpoint(env: NodeJS.ProcessEnv, marker: Record<string, string> = {}): RemoteEndpoint | undefined {
  const pick = (key: string) => env[key] || marker[key]
  const user = pick("OC_LOCAL_USER")?.trim()
  if (!user) return undefined
  const host = pick("OC_LOCAL_HOST")?.trim() ?? ""
  const portValue = Number(pick("OC_TUNNEL_PORT"))
  const timeoutValue = Number(pick("OC_CONNECT_TIMEOUT_MS"))
  const home = env.HOME || marker.HOME
  return {
    user,
    host,
    port: Number.isFinite(portValue) && portValue > 0 ? Math.floor(portValue) : 10022,
    identityFile: pick("OC_NOTIFY_KEY")?.trim() || (home ? home.replace(/\\/$/, "") + "/.ssh/lacode_notify" : "~/.ssh/lacode_notify"),
    connectTimeoutMs: Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : 5000,
  }
}
