import fs from 'fs'
import fsp from 'fs/promises'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import type { HibyWifiDevice } from '@shared/types'

export interface HibyRemoteEntry {
  path: string
  name: string
  ctime?: string
  size?: number
  isDir: boolean
}

const DEFAULT_HIBY_PORT = 4399
const CANDIDATE_SD_ROOTS = ['/data/mnt/sd_0/', '/mnt/sd_0/']

export function normalizeHibyHostPort(
  hostInput: string,
  portInput?: number
): { host: string; port: number } {
  let raw = (hostInput || '').trim()
  let port = portInput && portInput > 0 && portInput <= 65535 ? portInput : DEFAULT_HIBY_PORT

  if (!raw) {
    return { host: '', port }
  }

  // Allow user to paste a full URL like http://192.168.1.42:4399/
  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw)
      raw = parsed.hostname
      if (parsed.port) {
        const p = parseInt(parsed.port, 10)
        if (!isNaN(p) && p > 0 && p <= 65535) port = p
      }
      return { host: raw, port }
    } catch {
      raw = raw.replace(/^https?:\/\//i, '').split('/')[0]
    }
  }

  // Strip trailing slash or path
  raw = raw.split('/')[0]

  // Check host:port
  const colonIdx = raw.lastIndexOf(':')
  if (colonIdx > 0 && !raw.includes(']')) {
    const maybePort = parseInt(raw.slice(colonIdx + 1), 10)
    if (!isNaN(maybePort) && maybePort > 0 && maybePort <= 65535) {
      port = maybePort
      raw = raw.slice(0, colonIdx)
    }
  }

  return { host: raw.trim(), port }
}

export function normalizeRemoteDir(dirPath: string): string {
  const cleaned = dirPath.replace(/\\/g, '/').replace(/\/+/g, '/')
  return cleaned.endsWith('/') ? cleaned : `${cleaned}/`
}

export function resolveRemoteTargetRoot(sdRoot: string, basePath?: string): string {
  const root = normalizeRemoteDir(sdRoot)
  const sub = (basePath || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..')
  if (sub.length === 0) return root
  return `${root}${sub.join('/')}/`
}

export function joinRemoteRelPath(remoteRoot: string, relPosix: string): string {
  const root = normalizeRemoteDir(remoteRoot)
  const cleanRel = relPosix.replace(/\\/g, '/').replace(/^\/+/, '')
  return `${root}${cleanRel}`
}

export class HibyWifiService {
  private isTransientNetworkError(err: unknown): boolean {
    const code = (err as NodeJS.ErrnoException)?.code
    if (
      code === 'ETIMEDOUT' ||
      code === 'ECONNRESET' ||
      code === 'EPIPE' ||
      code === 'EAI_AGAIN'
    ) {
      return true
    }
    const msg = err instanceof Error ? err.message : String(err)
    return /timed out|socket hang up/i.test(msg)
  }

  private async withTransientRetry<T>(
    fn: (attempt: number) => Promise<T>,
    maxAttempts = 3,
    delayMs = 250
  ): Promise<T> {
    let lastErr: unknown
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await fn(attempt)
      } catch (err) {
        lastErr = err
        if (attempt + 1 >= maxAttempts || !this.isTransientNetworkError(err)) {
          throw err
        }
        await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)))
      }
    }
    throw lastErr
  }

  private httpGetTextOnce(
    host: string,
    port: number,
    urlPath: string,
    timeoutMs: number
  ): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const ipVersion = net.isIP(host)
      const req = http.request(
        {
          hostname: host,
          port,
          path: urlPath,
          method: 'GET',
          agent: false,
          family: ipVersion === 0 ? 4 : undefined,
          timeout: timeoutMs,
          headers: {
            Connection: 'close'
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            resolve({
              status: res.statusCode || 0,
              body: Buffer.concat(chunks).toString('utf-8')
            })
          })
          res.on('error', reject)
        }
      )
      req.on('timeout', () => {
        const err = new Error(`Connection timed out after ${timeoutMs}ms`) as NodeJS.ErrnoException
        err.code = 'ETIMEDOUT'
        req.destroy(err)
      })
      req.on('error', reject)
      req.end()
    })
  }

  private httpGetText(
    host: string,
    port: number,
    urlPath: string,
    timeoutMs = 4500,
    maxAttempts = 3
  ): Promise<{ status: number; body: string }> {
    return this.withTransientRetry(
      (attempt) => this.httpGetTextOnce(host, port, urlPath, timeoutMs + attempt * 2000),
      maxAttempts
    )
  }

  /**
   * HiBy's stock CGI download endpoint occasionally emits `Content-Length: 0` while still
   * streaming the real file bytes over the socket. Using HTTP/1.0 over a raw TCP socket
   * avoids Node's strict HTTP parser truncating the body at 0 bytes.
   */
  public downloadBuffer(
    host: string,
    port: number,
    remoteFilePath: string,
    timeoutMs = 8000
  ): Promise<Buffer | null> {
    return this.withTransientRetry(
      () =>
        new Promise<Buffer | null>((resolve, reject) => {
          const ipVersion = net.isIP(host)
          const socket = net.createConnection({
            host,
            port,
            family: ipVersion === 0 ? 4 : undefined
          })
          const chunks: Buffer[] = []
          let finished = false

          const timer = setTimeout(() => {
            if (!finished) {
              finished = true
              socket.destroy()
              const err = new Error('Wi-Fi download timed out') as NodeJS.ErrnoException
              err.code = 'ETIMEDOUT'
              reject(err)
            }
          }, timeoutMs)

          const finish = (fn: () => void): void => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            fn()
          }

          socket.on('connect', () => {
            const reqPath = `/download?path=${encodeURIComponent(remoteFilePath)}`
            socket.write(
              `GET ${reqPath} HTTP/1.0\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`
            )
          })

          socket.on('data', (chunk: Buffer) => chunks.push(chunk))

          socket.on('end', () => {
            finish(() => {
              const raw = Buffer.concat(chunks)
              const sepIdx = raw.indexOf('\r\n\r\n')
              if (sepIdx === -1) {
                resolve(null)
                return
              }
              const headerText = raw.subarray(0, sepIdx).toString('latin1')
              const statusLine = headerText.split('\r\n')[0] || ''
              const statusMatch = statusLine.match(/HTTP\/\d\.\d\s+(\d{3})/)
              const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : 0
              if (statusCode < 200 || statusCode >= 300) {
                resolve(null)
                return
              }
              resolve(raw.subarray(sepIdx + 4))
            })
          })

          socket.on('error', (err) => {
            finish(() => reject(err))
          })
        }),
      2
    )
  }

  private httpPostForm(
    host: string,
    port: number,
    urlPath: string,
    fields: Record<string, string>,
    timeoutMs = 6000
  ): Promise<{ status: number; body: string }> {
    const encoded = Object.entries(fields)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&')
    const payload = Buffer.from(encoded, 'utf-8')

    return this.withTransientRetry(
      () =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const ipVersion = net.isIP(host)
          const req = http.request(
            {
              hostname: host,
              port,
              path: urlPath,
              method: 'POST',
              agent: false,
              family: ipVersion === 0 ? 4 : undefined,
              timeout: timeoutMs,
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': payload.length,
                Connection: 'close'
              }
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (chunk: Buffer) => chunks.push(chunk))
              res.on('end', () => {
                resolve({
                  status: res.statusCode || 0,
                  body: Buffer.concat(chunks).toString('utf-8')
                })
              })
              res.on('error', reject)
            }
          )
          req.on('timeout', () => {
            const err = new Error(`POST ${urlPath} timed out`) as NodeJS.ErrnoException
            err.code = 'ETIMEDOUT'
            req.destroy(err)
          })
          req.on('error', reject)
          req.write(payload)
          req.end()
        }),
      2
    )
  }

  public async listDirectory(
    host: string,
    port: number,
    remoteDir: string,
    timeoutMs = 4500
  ): Promise<HibyRemoteEntry[] | null> {
    const dir = normalizeRemoteDir(remoteDir)
    const { status, body } = await this.httpGetText(
      host,
      port,
      `/list?path=${encodeURIComponent(dir)}`,
      timeoutMs
    )
    if (status === 404 || status === 400) {
      return null
    }
    if (status < 200 || status >= 300) {
      throw new Error(`HiBy list failed (HTTP ${status}) for ${dir}`)
    }
    try {
      const parsed = JSON.parse(body)
      if (!Array.isArray(parsed)) return null
      return parsed.map((entry: { path?: string; name?: string; ctime?: string; size?: number }) => {
        const isDir = entry.size === undefined || entry.size === null
        return {
          path: entry.path || `${dir}${entry.name || ''}${isDir ? '/' : ''}`,
          name: entry.name || '',
          ctime: entry.ctime,
          size: typeof entry.size === 'number' ? entry.size : undefined,
          isDir
        }
      })
    } catch {
      return null
    }
  }

  public async testConnection(hostInput: string, portInput?: number): Promise<HibyWifiDevice> {
    const { host, port } = normalizeHibyHostPort(hostInput, portInput)
    if (!host) {
      return {
        host: '',
        port,
        sdRoot: CANDIDATE_SD_ROOTS[0],
        reachable: false,
        error: 'Enter the HiBy R1 IP address shown under Wireless → Import music via WiFi.'
      }
    }

    let lastErrorMessage = ''

    for (const candidateRoot of CANDIDATE_SD_ROOTS) {
      try {
        const entries = await this.listDirectory(host, port, candidateRoot, 4500)
        if (entries !== null) {
          let deviceName = 'HiBy R1'
          try {
            const hn = await this.httpGetText(host, port, '/hostname', 2000, 1)
            if (hn.status >= 200 && hn.status < 300 && hn.body.trim()) {
              deviceName = hn.body.trim()
            }
          } catch {
            // /hostname is optional on older stock firmwares
          }
          return {
            host,
            port,
            name: deviceName,
            sdRoot: candidateRoot,
            reachable: true
          }
        }
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException)?.code
        const msg = err instanceof Error ? err.message : String(err)
        if (code === 'EACCES') {
          return {
            host,
            port,
            sdRoot: CANDIDATE_SD_ROOTS[0],
            reachable: false,
            error: `Connection to ${host}:${port} was blocked by the OS/firewall (EACCES). Allow DAP Music Sync in Windows Firewall or set your Wi-Fi network profile to Private.`
          }
        }
        if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
          return {
            host,
            port,
            sdRoot: CANDIDATE_SD_ROOTS[0],
            reachable: false,
            error: `Could not connect to ${host}:${port} (${code}). Make sure HiBy R1 is on "Import music via WiFi" and both devices are on the same Wi-Fi network.`
          }
        }
        if (code === 'ENOTFOUND') {
          return {
            host,
            port,
            sdRoot: CANDIDATE_SD_ROOTS[0],
            reachable: false,
            error: `Could not resolve host "${host}" (ENOTFOUND). Enter the numeric IP address shown on your HiBy R1.`
          }
        }
        lastErrorMessage = code ? `${code}: ${msg}` : msg
      }
    }

    return {
      host,
      port,
      sdRoot: CANDIDATE_SD_ROOTS[0],
      reachable: false,
      error: lastErrorMessage
        ? `Could not reach HiBy R1 at ${host}:${port} (${lastErrorMessage}). Make sure the HiBy R1 screen is awake on "Import music via WiFi" (2.4 GHz Wi-Fi can sleep briefly) and retry.`
        : `No HiBy Wi-Fi Transfer server responded at ${host}:${port}.`
    }
  }

  private probeTcpPort(host: string, port: number, timeoutMs = 1200): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = net.createConnection({ host, port })
      let settled = false
      const done = (ok: boolean): void => {
        if (settled) return
        settled = true
        socket.destroy()
        resolve(ok)
      }
      socket.setTimeout(timeoutMs)
      socket.once('connect', () => done(true))
      socket.once('timeout', () => done(false))
      socket.once('error', () => done(false))
    })
  }

  private scoreInterface(ifaceName: string, ipAddress: string): number {
    let score = 0
    const isVirtual =
      /vethernet|wsl|hyper-v|vmware|vmnet|virtualbox|vbox|docker|loopback|tailscale|zerotier|wireguard|openvpn|nord|tun|tap|bluetooth/i.test(
        ifaceName
      )

    if (isVirtual) {
      score -= 200
    } else if (/wi-?fi|wlan|wireless|airport|^en0$|^wlp/i.test(ifaceName)) {
      score += 100
    } else if (/ethernet|^en\d+$|^eth\d+$/i.test(ifaceName)) {
      score += 40
    }

    if (ipAddress.startsWith('192.168.')) score += 30
    else if (ipAddress.startsWith('10.')) score += 15
    else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ipAddress)) score += 10

    return score
  }

  public async discoverDevices(port = DEFAULT_HIBY_PORT): Promise<HibyWifiDevice[]> {
    const ifaces = os.networkInterfaces()
    const prefixMap = new Map<string, { prefix: string; selfHost: string; score: number }>()

    for (const [ifaceName, entries] of Object.entries(ifaces)) {
      if (!entries) continue
      for (const info of entries) {
        const fam = String(info.family)
        if ((fam !== 'IPv4' && fam !== '4') || info.internal) continue
        if (info.address.startsWith('169.254.') || info.address.startsWith('127.')) continue
        const parts = info.address.split('.')
        if (parts.length !== 4) continue
        const prefix = `${parts[0]}.${parts[1]}.${parts[2]}`
        const score = this.scoreInterface(ifaceName, info.address)
        const existing = prefixMap.get(prefix)
        if (!existing || score > existing.score) {
          prefixMap.set(prefix, { prefix, selfHost: info.address, score })
        }
      }
    }

    const sortedPrefixes = [...prefixMap.values()].sort((a, b) => b.score - a.score)

    // Prioritize real Wi-Fi/LAN subnets over virtual adapters (WSL, Hyper-V, VMware, VPN)
    const candidates: string[] = []
    for (const { prefix, selfHost } of sortedPrefixes.slice(0, 4)) {
      for (let i = 1; i <= 254; i++) {
        const ip = `${prefix}.${i}`
        if (ip !== selfHost) candidates.push(ip)
      }
    }

    const openHosts: string[] = []
    const concurrency = 24
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < candidates.length) {
        const ip = candidates[cursor++]
        if (await this.probeTcpPort(ip, port, 1200)) {
          openHosts.push(ip)
        }
      }
    }

    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()))

    const devices: HibyWifiDevice[] = []
    for (const host of openHosts) {
      const tested = await this.testConnection(host, port)
      if (tested.reachable) {
        devices.push(tested)
      }
    }
    return devices
  }

  public async createDirectory(host: string, port: number, remoteDir: string): Promise<void> {
    const trimmed = remoteDir.replace(/\/+$/, '')
    if (!trimmed) return
    const { status } = await this.httpPostForm(host, port, '/create', { path: trimmed }, 5000)
    // 2xx = created, 409/500 often means already exists on stock CGI; caller verifies upload target
    if (status >= 200 && status < 300) return
    if (status === 409) return
  }

  public async ensureRemoteDirHierarchy(
    host: string,
    port: number,
    sdRoot: string,
    targetDir: string,
    createdCache: Set<string>
  ): Promise<void> {
    const normalizedRoot = normalizeRemoteDir(sdRoot)
    const normalizedTarget = normalizeRemoteDir(targetDir)
    if (!normalizedTarget.startsWith(normalizedRoot)) {
      throw new Error(`Invalid HiBy destination directory: ${normalizedTarget}`)
    }

    const rel = normalizedTarget.slice(normalizedRoot.length).replace(/\/+$/, '')
    if (!rel) return

    const segments = rel.split('/').filter(Boolean)
    let current = normalizedRoot
    for (const seg of segments) {
      current = `${current}${seg}/`
      if (createdCache.has(current)) continue
      await this.createDirectory(host, port, current)
      createdCache.add(current)
    }
  }

  public async deletePath(host: string, port: number, remotePath: string): Promise<boolean> {
    const { status } = await this.httpPostForm(host, port, '/delete', { path: remotePath }, 6000)
    return status >= 200 && status < 300
  }

  private sanitizeHeaderFilename(name: string): string {
    return name.replace(/[\r\n"]/g, '_')
  }

  public async uploadFile(
    host: string,
    port: number,
    remoteDir: string,
    destFilename: string,
    localFilePath: string,
    onChunkBytes?: (bytes: number) => void,
    signal?: AbortSignal
  ): Promise<void> {
    const stat = await fsp.stat(localFilePath)
    const targetDir = normalizeRemoteDir(remoteDir)
    const boundary = `----DapMusicSyncBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
    const safeName = this.sanitizeHeaderFilename(destFilename)

    // Stock HiBy upload CGI expects "path" field before "files[]"
    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="path"\r\n\r\n` +
        `${targetDir}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files[]"; filename="${safeName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf-8'
    )
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8')
    const totalLength = preamble.length + stat.size + epilogue.length

    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error('Sync cancelled'))
        return
      }

      let settled = false
      const done = (err?: Error): void => {
        if (settled) return
        settled = true
        if (signal) signal.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve()
      }

      const ipVersion = net.isIP(host)
      const req = http.request(
        {
          hostname: host,
          port,
          path: '/upload',
          method: 'POST',
          agent: false,
          family: ipVersion === 0 ? 4 : undefined,
          timeout: 120000,
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': totalLength,
            Connection: 'close'
          }
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const status = res.statusCode || 0
            if (status >= 200 && status < 300) {
              done()
            } else {
              const body = Buffer.concat(chunks).toString('utf-8').trim()
              done(new Error(`Wi-Fi upload failed (HTTP ${status})${body ? `: ${body}` : ''}`))
            }
          })
          res.on('error', (err) => done(err))
        }
      )

      const readStream = fs.createReadStream(localFilePath, { highWaterMark: 128 * 1024 })

      const onAbort = (): void => {
        readStream.destroy()
        req.destroy(new Error('Sync cancelled'))
        done(new Error('Sync cancelled'))
      }

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      req.on('timeout', () => {
        readStream.destroy()
        req.destroy(new Error(`Upload timed out for ${destFilename}`))
      })

      req.on('error', (err) => {
        readStream.destroy()
        done(err)
      })

      readStream.on('error', (err) => {
        req.destroy(err)
        done(err)
      })

      req.write(preamble)

      readStream.on('data', (chunk: string | Buffer) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        const ok = req.write(buf)
        onChunkBytes?.(buf.length)
        if (!ok) {
          readStream.pause()
          req.once('drain', () => {
            if (!settled && !readStream.destroyed) readStream.resume()
          })
        }
      })

      readStream.on('end', () => {
        if (!settled) {
          req.end(epilogue)
        }
      })
    })
  }

  public async uploadBuffer(
    host: string,
    port: number,
    remoteDir: string,
    destFilename: string,
    content: Buffer | string
  ): Promise<void> {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content
    const targetDir = normalizeRemoteDir(remoteDir)
    const boundary = `----DapMusicSyncBoundary${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
    const safeName = this.sanitizeHeaderFilename(destFilename)

    const preamble = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="path"\r\n\r\n` +
        `${targetDir}\r\n` +
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files[]"; filename="${safeName}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
      'utf-8'
    )
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf-8')
    const totalLength = preamble.length + data.length + epilogue.length

    await this.withTransientRetry(
      () =>
        new Promise<void>((resolve, reject) => {
          const ipVersion = net.isIP(host)
          const req = http.request(
            {
              hostname: host,
              port,
              path: '/upload',
              method: 'POST',
              agent: false,
              family: ipVersion === 0 ? 4 : undefined,
              timeout: 30000,
              headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': totalLength,
                Connection: 'close'
              }
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () => {
                const status = res.statusCode || 0
                if (status >= 200 && status < 300) {
                  resolve()
                } else {
                  reject(new Error(`Wi-Fi upload failed (HTTP ${status}) for ${destFilename}`))
                }
              })
              res.on('error', reject)
            }
          )
          req.on('timeout', () => {
            const err = new Error(`Upload timed out for ${destFilename}`) as NodeJS.ErrnoException
            err.code = 'ETIMEDOUT'
            req.destroy(err)
          })
          req.on('error', reject)
          req.write(preamble)
          req.write(data)
          req.end(epilogue)
        }),
      2
    )
  }
}
