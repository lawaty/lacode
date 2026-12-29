export type RemoteEndpoint = {
  user: string
  host: string
  port: number
  identityFile: string
  connectTimeoutMs: number
}

export function isRemoteExecution(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.SSH_CLIENT || env.SSH_TTY || env.OC_LOCAL_USER)
}

export function resolveRemoteEndpoint(env: NodeJS.ProcessEnv): RemoteEndpoint | undefined {
  const user = env.OC_LOCAL_USER?.trim()
  if (!user) return undefined
  const host = env.OC_LOCAL_HOST?.trim() ?? ""
  const portValue = Number(env.OC_TUNNEL_PORT)
  const timeoutValue = Number(env.OC_CONNECT_TIMEOUT_MS)
  return {
    user,
    host,
    port: Number.isFinite(portValue) && portValue > 0 ? Math.floor(portValue) : 10022,
    identityFile: pick("OC_NOTIFY_KEY")?.trim() || `${env.HOME || "~"}/.ssh/lacode_notify`,
    connectTimeoutMs: Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : 5000,
  }
}
