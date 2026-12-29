import { spawn } from "node:child_process"
import type { RemoteCommand, RemoteCommandTransport, RemoteCommandResult } from "../application/ports.ts"
import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"
import { encodeRemoteNotificationCommand } from "../domain/remote-notification.ts"

export class SshCommandTransport implements RemoteCommandTransport {
  execute(endpoint: RemoteEndpoint, command: RemoteCommand, options: { timeoutMs?: number; maxOutputBytes?: number } = {}): Promise<RemoteCommandResult> {
    return new Promise(resolve => {
      const timeoutMs = options.timeoutMs ?? endpoint.connectTimeoutMs
      const maxOutputBytes = options.maxOutputBytes ?? 1024 * 1024
      if (!/^[A-Za-z0-9._-]+$/.test(endpoint.user) || endpoint.user.startsWith("-")) {
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: "invalid remote user", timedOut: false })
        return
      }
      if (endpoint.host && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(endpoint.host)) {
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: "invalid remote host", timedOut: false })
        return
      }
      if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: "invalid remote port", timedOut: false })
        return
      }
      const target = endpoint.host ? `${endpoint.user}@${endpoint.host}` : `${endpoint.user}@localhost`
      const remoteCommand = typeof command === "string" ? command : encodeRemoteNotificationCommand(command)
      const args = [
        "-T",
        "-o", "BatchMode=yes",
        "-o", `ConnectTimeout=${Math.max(1, Math.ceil(endpoint.connectTimeoutMs / 1000))}`,
        "-o", "StrictHostKeyChecking=yes",
        "-i", endpoint.identityFile,
        ...(!endpoint.host ? ["-p", String(endpoint.port)] : []),
        target,
        "--",
        remoteCommand,
      ]
      const child = spawn("ssh", args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
      const stdout: Buffer[] = []
      const stderr: Buffer[] = []
      let outputSize = 0
      let errorSize = 0
      let timedOut = false
      let overflow = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill("SIGKILL")
      }, timeoutMs)
      child.stdout.on("data", (chunk: Buffer) => {
        outputSize += chunk.length
        if (outputSize > maxOutputBytes) {
          overflow = true
          child.kill("SIGKILL")
          return
        }
        stdout.push(Buffer.from(chunk))
      })
      child.stderr.on("data", (chunk: Buffer) => {
        errorSize += chunk.length
        if (errorSize <= 64 * 1024) stderr.push(Buffer.from(chunk))
      })
      child.on("error", error => {
        clearTimeout(timer)
        resolve({ ok: false, stdout: Buffer.alloc(0), stderr: error.message, timedOut: false })
      })
      child.on("close", code => {
        clearTimeout(timer)
        resolve({
          ok: code === 0 && !overflow && !timedOut,
          stdout: Buffer.concat(stdout),
          stderr: overflow ? "remote command output exceeded configured limit" : Buffer.concat(stderr).toString("utf8"),
          timedOut,
        })
      })
    })
  }
}
