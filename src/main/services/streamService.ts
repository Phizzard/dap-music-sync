import { app } from 'electron'
import { execFile } from 'child_process'
import fs from 'fs'
import fsp from 'fs/promises'
import http from 'http'
import { AddressInfo } from 'net'
import path from 'path'
import { promisify } from 'util'
import { parseFile } from 'music-metadata'
import type { BinaryManager } from './binaryManager'
import type { LibraryService } from './libraryService'

const execFileAsync = promisify(execFile)

interface ResolvedPreviewStream {
  kind: 'file'
  filePath: string
  durationSec?: number
}

const MIME_BY_EXT: Record<string, string> = {
  '.flac': 'audio/flac',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/ogg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.webm': 'audio/webm'
}

const PREVIEW_AUDIO_EXTS = ['.webm', '.m4a', '.opus', '.mp3', '.ogg', '.aac']

export class StreamService {
  private previewDir: string
  private inflightResolutions = new Map<string, Promise<ResolvedPreviewStream>>()
  private durationCache = new Map<string, number>()
  private server: http.Server | null = null
  private baseUrl = ''

  constructor(
    private binaryManager: BinaryManager,
    private libraryService: LibraryService
  ) {
    this.previewDir = path.join(app.getPath('temp'), 'dap-music-sync-previews')
  }

  public async start(): Promise<string> {
    if (this.server && this.baseUrl) return this.baseUrl

    await fsp.mkdir(this.previewDir, { recursive: true })

    this.server = http.createServer((req, res) => {
      this.routeHttpRequest(req, res).catch((err) => {
        console.error('Stream server error:', err)
        if (!res.headersSent) {
          res.writeHead(500, {
            'Content-Type': 'text/plain',
            'Access-Control-Allow-Origin': '*'
          })
        }
        res.end('Internal stream error')
      })
    })

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as AddressInfo
        this.baseUrl = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })

    return this.baseUrl
  }

  public stop(): void {
    if (this.server) {
      this.server.close()
      this.server = null
    }
  }

  public getBaseUrl(): string {
    return this.baseUrl
  }

  private async routeHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, Content-Type'
      })
      res.end()
      return
    }

    const parsed = new URL(req.url || '/', 'http://127.0.0.1')
    const parts = parsed.pathname.split('/').filter(Boolean)
    const kind = parts[0]
    const id = parts[1] ? decodeURIComponent(parts[1]) : ''

    if (kind === 'remote' && id) {
      const preview = await this.resolveRemoteStream(id)
      await this.serveAudioFile(preview.filePath, req, res)
      return
    }
    if (kind === 'local' && id) {
      const track = this.libraryService.getTrackById(id)
      if (!track || !fs.existsSync(track.filePath)) {
        res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
        res.end('Local audio file not found')
        return
      }
      await this.serveAudioFile(track.filePath, req, res)
      return
    }

    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    res.end('Not found')
  }

  private findExistingPreviewFile(cleanId: string): string | null {
    for (const ext of PREVIEW_AUDIO_EXTS) {
      const candidate = path.join(this.previewDir, `${cleanId}${ext}`)
      if (fs.existsSync(candidate) && fs.statSync(candidate).size > 1024) {
        return candidate
      }
    }
    return null
  }

  private async readAudioDuration(filePath: string): Promise<number | undefined> {
    const cached = this.durationCache.get(filePath)
    if (cached !== undefined) return cached
    try {
      const meta = await parseFile(filePath, { duration: true })
      const duration = meta.format.duration ? Math.round(meta.format.duration) : undefined
      if (duration) {
        this.durationCache.set(filePath, duration)
      }
      return duration
    } catch {
      return undefined
    }
  }

  public async resolveRemoteStream(videoId: string): Promise<ResolvedPreviewStream> {
    const cleanId = videoId.replace(/[^A-Za-z0-9_-]/g, '')
    if (!cleanId) throw new Error('Invalid videoId')

    // If user already owns this song in their local library, play local file directly!
    const owned = this.libraryService.findByVideoId(cleanId)
    if (owned && fs.existsSync(owned.filePath)) {
      return {
        kind: 'file',
        filePath: owned.filePath,
        durationSec: owned.durationSec
      }
    }

    // If previously downloaded or prefetched to temp disk, serve with full Range seeking
    const cachedFile = this.findExistingPreviewFile(cleanId)
    if (cachedFile) {
      const durationSec = await this.readAudioDuration(cachedFile)
      return {
        kind: 'file',
        filePath: cachedFile,
        durationSec
      }
    }

    const existing = this.inflightResolutions.get(cleanId)
    if (existing) return existing

    const promise = (async (): Promise<ResolvedPreviewStream> => {
      await fsp.mkdir(this.previewDir, { recursive: true })
      const filePath = await this.downloadPreviewFile(cleanId, false)
      const durationSec = await this.readAudioDuration(filePath)
      this.pruneOldPreviews().catch(() => {})
      return {
        kind: 'file',
        filePath,
        durationSec
      }
    })()

    this.inflightResolutions.set(cleanId, promise)
    try {
      return await promise
    } finally {
      this.inflightResolutions.delete(cleanId)
    }
  }

  private async downloadPreviewFile(cleanId: string, useCookies: boolean): Promise<string> {
    const { ytdlpPath, jsRuntimeArgs, cookieArgs } = await this.binaryManager.getPaths()
    const activeCookieArgs = useCookies ? cookieArgs : []
    const targetUrl = `https://music.youtube.com/watch?v=${cleanId}`
    const tmpPrefix = `${cleanId}.tmp.${Date.now()}`
    const outTemplate = path.join(this.previewDir, `${tmpPrefix}.%(ext)s`)
    const t0 = Date.now()

    try {
      await execFileAsync(
        ytdlpPath,
        [
          '--no-playlist',
          ...jsRuntimeArgs,
          ...activeCookieArgs,
          '-f',
          'bestaudio[ext=webm]/bestaudio[ext=m4a]/bestaudio',
          '--no-part',
          '--no-warnings',
          '-o',
          outTemplate,
          targetUrl
        ],
        { timeout: 60000, maxBuffer: 10 * 1024 * 1024, windowsHide: true }
      )

      const entries = await fsp.readdir(this.previewDir)
      const downloadedName = entries.find((name) => name.startsWith(`${tmpPrefix}.`))
      if (!downloadedName) {
        throw new Error('Preview download completed but audio file was not found on disk')
      }

      const ext = path.extname(downloadedName).toLowerCase() || '.webm'
      const downloadedPath = path.join(this.previewDir, downloadedName)
      const finalPath = path.join(this.previewDir, `${cleanId}${ext}`)
      await fsp.rename(downloadedPath, finalPath)

      console.log(
        `[stream] downloaded ${cleanId}${useCookies ? ' (cookies)' : ''} in ${Date.now() - t0}ms`
      )
      return finalPath
    } catch (err: unknown) {
      // Clean up any partial temp file
      const entries = await fsp.readdir(this.previewDir).catch(() => [])
      for (const name of entries) {
        if (name.startsWith(`${tmpPrefix}.`)) {
          await fsp.unlink(path.join(this.previewDir, name)).catch(() => {})
        }
      }

      const msg =
        (err as { stderr?: string; message?: string })?.stderr ||
        (err instanceof Error ? err.message : String(err))
      if (/sign in to confirm your age/i.test(msg)) {
        if (!useCookies && cookieArgs.length > 0) {
          return this.downloadPreviewFile(cleanId, true)
        }
        throw new Error(
          'This track is age-restricted on YouTube. Select a signed-in browser under Settings → YouTube Cookies to play or download it.'
        )
      }
      throw new Error(msg || 'Failed to download preview audio')
    }
  }

  public async prefetchRemoteStream(videoId: string): Promise<void> {
    const cleanId = videoId.replace(/[^A-Za-z0-9_-]/g, '')
    if (!cleanId) return

    const owned = this.libraryService.findByVideoId(cleanId)
    if (owned && fs.existsSync(owned.filePath)) return
    if (this.findExistingPreviewFile(cleanId)) return

    try {
      await this.resolveRemoteStream(cleanId)
    } catch {
      // Prefetch is best-effort; ignore failures silently
    }
  }

  private async pruneOldPreviews(): Promise<void> {
    const entries = await fsp.readdir(this.previewDir)
    const completed = entries.filter(
      (name) => !name.includes('.part.') && !name.includes('.tmp.')
    )
    if (completed.length <= 30) return
    const stats = await Promise.all(
      completed.map(async (name) => {
        const full = path.join(this.previewDir, name)
        const s = await fsp.stat(full)
        return { full, mtime: s.mtimeMs }
      })
    )
    stats.sort((a, b) => b.mtime - a.mtime)
    for (const old of stats.slice(30)) {
      this.durationCache.delete(old.full)
      await fsp.unlink(old.full).catch(() => {})
    }
  }

  private async serveAudioFile(
    filePath: string,
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const stat = await fsp.stat(filePath)
    const totalSize = stat.size
    const ext = path.extname(filePath).toLowerCase()
    const mimeType = MIME_BY_EXT[ext] || 'audio/webm'
    const rangeHeader = req.headers.range

    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d*)-(\d*)/)
      if (match) {
        const start = match[1] ? parseInt(match[1], 10) : 0
        const end = match[2] ? Math.min(parseInt(match[2], 10), totalSize - 1) : totalSize - 1
        if (start >= totalSize || start > end) {
          res.writeHead(416, {
            'Access-Control-Allow-Origin': '*',
            'Content-Range': `bytes */${totalSize}`
          })
          res.end()
          return
        }
        const chunkSize = end - start + 1
        res.writeHead(206, {
          'Access-Control-Allow-Origin': '*',
          'Content-Type': mimeType,
          'Accept-Ranges': 'bytes',
          'Content-Length': chunkSize,
          'Content-Range': `bytes ${start}-${end}/${totalSize}`
        })
        if (req.method === 'HEAD') {
          res.end()
          return
        }
        const stream = fs.createReadStream(filePath, { start, end })
        res.on('close', () => stream.destroy())
        stream.pipe(res)
        return
      }
    }

    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Content-Type': mimeType,
      'Accept-Ranges': 'bytes',
      'Content-Length': totalSize
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    const stream = fs.createReadStream(filePath)
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  }
}
