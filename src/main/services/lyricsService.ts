import fs from 'fs'
import fsp from 'fs/promises'
import https from 'https'
import path from 'path'
import type { LibraryTrack } from '@shared/types'

interface LrcLibResponse {
  syncedLyrics?: string | null
  plainLyrics?: string | null
}

function fetchJson(url: string, timeoutMs = 6000): Promise<LrcLibResponse | null> {
  return new Promise((resolve) => {
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'DAPMusicSync/1.1 (https://github.com/Phizzard/dap-music-sync)'
        },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          resolve(null)
          return
        }
        let body = ''
        res.setEncoding('utf-8')
        res.on('data', (c) => {
          body += c
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(body) as LrcLibResponse)
          } catch {
            resolve(null)
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
  })
}

export function getLrcPathForAudio(audioFilePath: string): string {
  const parsed = path.parse(audioFilePath)
  return path.join(parsed.dir, `${parsed.name}.lrc`)
}

export async function fetchAndSaveLyricsForTrack(opts: {
  audioFilePath: string
  title: string
  artist: string
  album?: string
  durationSec?: number
}): Promise<boolean> {
  const lrcPath = getLrcPathForAudio(opts.audioFilePath)
  if (fs.existsSync(lrcPath)) return true

  const params = new URLSearchParams({
    artist_name: opts.artist,
    track_name: opts.title
  })
  if (opts.album && opts.album !== 'Singles') {
    params.set('album_name', opts.album)
  }
  if (opts.durationSec && opts.durationSec > 0) {
    params.set('duration', String(Math.round(opts.durationSec)))
  }

  const data = await fetchJson(`https://lrclib.net/api/get?${params.toString()}`)
  const content = data?.syncedLyrics?.trim() || data?.plainLyrics?.trim()
  if (!content) return false

  await fsp.writeFile(lrcPath, content + '\n', 'utf-8')
  return true
}

export async function fetchLyricsForLibraryTracks(
  tracks: LibraryTrack[]
): Promise<{ fetched: number; skipped: number; failed: number }> {
  let fetched = 0
  let skipped = 0
  let failed = 0

  for (const track of tracks) {
    if (track.missingOnDisk || !fs.existsSync(track.filePath)) {
      skipped++
      continue
    }
    const lrcPath = getLrcPathForAudio(track.filePath)
    if (fs.existsSync(lrcPath)) {
      skipped++
      continue
    }
    try {
      const ok = await fetchAndSaveLyricsForTrack({
        audioFilePath: track.filePath,
        title: track.title,
        artist: track.artist,
        album: track.album,
        durationSec: track.durationSec
      })
      if (ok) fetched++
      else failed++
    } catch {
      failed++
    }
  }

  return { fetched, skipped, failed }
}

export async function getLyricsForTrack(opts: {
  filePath?: string
  title: string
  artist: string
  album?: string
  durationSec?: number
}): Promise<{ syncedLyrics?: string; plainLyrics?: string } | null> {
  if (opts.filePath) {
    const lrcPath = getLrcPathForAudio(opts.filePath)
    if (fs.existsSync(lrcPath)) {
      try {
        const text = await fsp.readFile(lrcPath, 'utf-8')
        const hasTimestamps = /\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]/.test(text)
        return hasTimestamps ? { syncedLyrics: text } : { plainLyrics: text }
      } catch {
        // fallback to LRCLIB
      }
    }
  }

  const params = new URLSearchParams({
    artist_name: opts.artist,
    track_name: opts.title
  })
  if (opts.album && opts.album !== 'Singles') {
    params.set('album_name', opts.album)
  }
  if (opts.durationSec && opts.durationSec > 0) {
    params.set('duration', String(Math.round(opts.durationSec)))
  }

  const data = await fetchJson(`https://lrclib.net/api/get?${params.toString()}`)
  if (!data) return null
  const syncedLyrics = data.syncedLyrics?.trim() || undefined
  const plainLyrics = data.plainLyrics?.trim() || undefined
  if (!syncedLyrics && !plainLyrics) return null

  if (opts.filePath) {
    const lrcPath = getLrcPathForAudio(opts.filePath)
    if (!fs.existsSync(lrcPath)) {
      await fsp.writeFile(lrcPath, (syncedLyrics || plainLyrics) + '\n', 'utf-8').catch(() => {})
    }
  }

  return { syncedLyrics, plainLyrics }
}
