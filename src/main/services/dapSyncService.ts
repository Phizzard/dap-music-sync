import { execFile } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import fsp from 'fs/promises'
import os from 'os'
import path from 'path'
import { promisify } from 'util'
import type {
  DapProfile,
  DapTranscodeFormat,
  HibyWifiDevice,
  LibraryPlaylist,
  LibraryTrack,
  MountedVolume,
  SyncPlan,
  SyncPlanItem,
  SyncProgress
} from '@shared/types'
import type { BinaryManager } from './binaryManager'
import {
  HibyWifiService,
  joinRemoteRelPath,
  normalizeRemoteDir,
  resolveRemoteTargetRoot
} from './hibyWifiService'
import { buildRelativeMusicPath, sanitizePathSegment } from './libraryService'
import type { LibraryService } from './libraryService'
import { getLrcPathForAudio } from './lyricsService'
import type { StoreService } from './storeService'

const execFileAsync = promisify(execFile)

const MANIFEST_FILENAME = '.ytm-dap-manifest.json'

interface DapManifest {
  version: 1
  updatedAt: string
  syncedRelativePaths: string[]
}

export class DapSyncService {
  private hibyWifi = new HibyWifiService()
  private progress: SyncProgress = {
    active: false,
    stage: 'idle',
    completedFiles: 0,
    totalFiles: 0,
    copiedBytes: 0,
    totalBytes: 0
  }
  private cancelRequested = false
  private syncAbortController: AbortController | null = null
  private listeners: Array<(progress: SyncProgress) => void> = []

  constructor(
    private store: StoreService,
    private libraryService: LibraryService,
    private binaryManager: BinaryManager
  ) {}

  public async testWifiConnection(host: string, port?: number): Promise<HibyWifiDevice> {
    return this.hibyWifi.testConnection(host, port)
  }

  public async discoverWifiDevices(): Promise<HibyWifiDevice[]> {
    return this.hibyWifi.discoverDevices()
  }

  public onProgress(cb: (progress: SyncProgress) => void): () => void {
    this.listeners.push(cb)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb)
    }
  }

  private emitProgress(next: SyncProgress): void {
    this.progress = next
    for (const cb of this.listeners) {
      cb({ ...this.progress })
    }
  }

  public getProgress(): SyncProgress {
    return { ...this.progress }
  }

  public async listMountedVolumes(): Promise<MountedVolume[]> {
    const volumes: MountedVolume[] = []
    if (process.platform === 'darwin') {
      try {
        const entries = await fsp.readdir('/Volumes', { withFileTypes: true })
        const skip = new Set(['Macintosh HD', 'Preboot', 'Recovery', 'Update', 'VM'])
        for (const e of entries) {
          if (e.name.startsWith('.') || skip.has(e.name)) continue
          if (e.isDirectory() || e.isSymbolicLink()) {
            const full = path.join('/Volumes', e.name)
            try {
              const stat = await fsp.stat(full)
              if (stat.isDirectory()) {
                volumes.push({ name: e.name, path: full })
              }
            } catch {
              // ignore unmounted symlink
            }
          }
        }
      } catch {
        // ignore
      }
    } else if (process.platform === 'win32') {
      for (let code = 68; code <= 90; code++) {
        const letter = String.fromCharCode(code)
        const root = `${letter}:\\`
        try {
          if (fs.existsSync(root)) {
            volumes.push({ name: `Drive (${letter}:)`, path: root })
          }
        } catch {
          // ignore
        }
      }
    } else {
      const user = os.userInfo().username
      for (const base of [`/media/${user}`, '/media', '/mnt']) {
        try {
          const entries = await fsp.readdir(base, { withFileTypes: true })
          for (const e of entries) {
            if (!e.name.startsWith('.') && e.isDirectory()) {
              volumes.push({ name: e.name, path: path.join(base, e.name) })
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return volumes
  }

  private getDestExtension(sourcePath: string, trackFormat: string, profile: DapProfile): string {
    const fmt = profile.transcodeFormat
    if (fmt && fmt !== 'original') {
      return fmt === 'aac' ? '.m4a' : `.${fmt}`
    }
    return path.extname(sourcePath) || `.${trackFormat.toLowerCase()}`
  }

  public getProfiles(): DapProfile[] {
    return this.store.getDapProfiles()
  }

  public async saveProfile(
    input: Omit<DapProfile, 'id'> & { id?: string }
  ): Promise<DapProfile> {
    const profiles = [...this.store.getDapProfiles()]
    const profile: DapProfile = {
      ...input,
      id: input.id || crypto.randomUUID(),
      name: input.name.trim() || 'My DAP',
      targetPath: input.targetPath.trim(),
      selectedArtists: input.selectedArtists || []
    }

    const idx = profiles.findIndex((p) => p.id === profile.id)
    if (idx >= 0) {
      profiles[idx] = profile
    } else {
      profiles.push(profile)
    }
    this.store.setDapProfiles(profiles)
    await this.store.flush()
    return profile
  }

  public async deleteProfile(profileId: string): Promise<void> {
    this.store.setDapProfiles(this.store.getDapProfiles().filter((p) => p.id !== profileId))
    await this.store.flush()
  }

  private resolveSelectedTracks(profile: DapProfile): {
    tracks: LibraryTrack[]
    playlistsToExport: LibraryPlaylist[]
  } {
    const { tracks: allTracks, playlists: allPlaylists } = this.libraryService.getLibrary()
    const validTracks = allTracks.filter((t) => !t.missingOnDisk && fs.existsSync(t.filePath))

    if (profile.syncMode === 'all') {
      return {
        tracks: validTracks,
        playlistsToExport: profile.exportM3u8 ? allPlaylists : []
      }
    }

    const trackIdSet = new Set(profile.selectedTrackIds)
    const albumKeySet = new Set(profile.selectedAlbums)
    const artistSet = new Set(profile.selectedArtists || [])
    const selectedPlaylists = allPlaylists.filter((p) =>
      profile.selectedPlaylistIds.includes(p.id)
    )
    for (const pl of selectedPlaylists) {
      for (const tid of pl.trackIds) {
        trackIdSet.add(tid)
      }
    }

    const chosen = validTracks.filter((t) => {
      if (trackIdSet.has(t.id)) return true
      if (artistSet.has(t.artist)) return true
      const albumKey = `${t.artist}|||${t.album}`
      if (albumKeySet.has(albumKey)) return true
      return false
    })

    return {
      tracks: chosen,
      playlistsToExport: profile.exportM3u8 ? selectedPlaylists : []
    }
  }

  private findExistingAncestor(targetPath: string): string | null {
    let current = path.resolve(targetPath)
    while (true) {
      if (fs.existsSync(current)) return current
      const parent = path.dirname(current)
      if (parent === current) return null
      current = parent
    }
  }

  private async readManifest(targetPath: string): Promise<DapManifest | null> {
    try {
      const manifestPath = path.join(targetPath, MANIFEST_FILENAME)
      if (!fs.existsSync(manifestPath)) return null
      const raw = await fsp.readFile(manifestPath, 'utf-8')
      return JSON.parse(raw) as DapManifest
    } catch {
      return null
    }
  }

  private async readWifiManifest(
    host: string,
    port: number,
    remoteRoot: string
  ): Promise<DapManifest | null> {
    try {
      const buf = await this.hibyWifi.downloadBuffer(
        host,
        port,
        joinRemoteRelPath(remoteRoot, MANIFEST_FILENAME)
      )
      if (!buf || buf.length === 0) return null
      return JSON.parse(buf.toString('utf-8')) as DapManifest
    } catch {
      return null
    }
  }

  private async getRemoteDirFileMap(
    host: string,
    port: number,
    remoteDir: string,
    cache: Map<string, Map<string, number> | null>
  ): Promise<Map<string, number> | null> {
    const key = normalizeRemoteDir(remoteDir)
    if (cache.has(key)) {
      return cache.get(key) || null
    }
    try {
      const entries = await this.hibyWifi.listDirectory(host, port, key)
      if (!entries) {
        cache.set(key, null)
        return null
      }
      const fileMap = new Map<string, number>()
      for (const e of entries) {
        if (!e.isDir && e.name) {
          fileMap.set(e.name.toLowerCase(), e.size ?? 0)
        }
      }
      cache.set(key, fileMap)
      return fileMap
    } catch {
      cache.set(key, null)
      return null
    }
  }

  private async computeWifiSyncPlan(
    profile: DapProfile,
    tracks: LibraryTrack[],
    playlistsToExport: LibraryPlaylist[]
  ): Promise<SyncPlan> {
    const profileId = profile.id
    const rawHost = (profile.wifiHost || '').trim()
    const port = profile.wifiPort || 4399

    if (!rawHost) {
      return {
        profileId,
        targetPath: '',
        targetAvailable: false,
        toCopy: [],
        skippedCount: 0,
        skippedBytes: 0,
        toCopyBytes: 0,
        totalSelectedCount: tracks.length,
        toRemoveRelativePaths: [],
        playlistsToExport: playlistsToExport.length,
        insufficientSpace: false,
        warning: 'Enter your HiBy R1 IP address or click Scan Network to detect it.'
      }
    }

    const conn = await this.hibyWifi.testConnection(rawHost, port)
    const remoteRoot = resolveRemoteTargetRoot(conn.sdRoot, profile.wifiBasePath)
    const displayTarget = `http://${conn.host || rawHost}:${conn.port}${profile.wifiBasePath ? `/${profile.wifiBasePath.replace(/^\/+/, '')}` : ''}`

    if (!conn.reachable) {
      return {
        profileId,
        targetPath: displayTarget,
        targetAvailable: false,
        toCopy: [],
        skippedCount: 0,
        skippedBytes: 0,
        toCopyBytes: 0,
        totalSelectedCount: tracks.length,
        toRemoveRelativePaths: [],
        playlistsToExport: playlistsToExport.length,
        insufficientSpace: false,
        warning:
          conn.error ||
          'HiBy R1 is unreachable. Open Wireless → Import music via WiFi on your HiBy R1.'
      }
    }

    const dirCache = new Map<string, Map<string, number> | null>()
    const toCopy: SyncPlanItem[] = []
    let skippedCount = 0
    let skippedBytes = 0
    let toCopyBytes = 0
    const desiredRelPaths = new Set<string>()

    for (const track of tracks) {
      const srcExt = path.extname(track.filePath).toLowerCase()
      const ext = this.getDestExtension(track.filePath, track.format, profile)
      const isTranscode = ext.toLowerCase() !== srcExt
      const relPosix = buildRelativeMusicPath(
        {
          artist: track.artist,
          album: track.album,
          title: track.title,
          trackNumber: track.trackNumber,
          isSingle: track.isSingle
        },
        ext,
        profile.folderTemplate
      )
      desiredRelPaths.add(relPosix)

      const destFullPath = joinRemoteRelPath(remoteRoot, relPosix)
      const parentPosix = path.posix.dirname(relPosix)
      const remoteParentDir =
        parentPosix === '.' ? remoteRoot : joinRemoteRelPath(remoteRoot, `${parentPosix}/`)
      const fileNameLower = path.posix.basename(relPosix).toLowerCase()

      const estimatedSize =
        isTranscode && srcExt === '.flac' ? Math.round(track.fileSize * 0.35) : track.fileSize

      const fileMap = await this.getRemoteDirFileMap(conn.host, conn.port, remoteParentDir, dirCache)
      const remoteSize = fileMap?.get(fileNameLower)
      const alreadySynced =
        remoteSize !== undefined &&
        (isTranscode ? remoteSize > 1024 : remoteSize === track.fileSize)

      if (alreadySynced) {
        skippedCount++
        skippedBytes += estimatedSize
      } else {
        toCopy.push({
          libraryTrackId: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          sourcePath: track.filePath,
          destRelativePath: relPosix,
          destFullPath,
          fileSize: estimatedSize,
          action: 'copy'
        })
        toCopyBytes += estimatedSize
      }
    }

    const desiredBasePaths = new Set(
      [...desiredRelPaths].map((rel) => {
        const extLen = path.posix.extname(rel).length
        return extLen > 0 ? rel.slice(0, -extLen).toLowerCase() : rel.toLowerCase()
      })
    )

    const toRemoveRelativePaths: string[] = []
    const manifest = await this.readWifiManifest(conn.host, conn.port, remoteRoot)
    if (manifest && Array.isArray(manifest.syncedRelativePaths)) {
      for (const oldRel of manifest.syncedRelativePaths) {
        if (desiredRelPaths.has(oldRel)) continue
        const extLen = path.posix.extname(oldRel).length
        const oldBase = (extLen > 0 ? oldRel.slice(0, -extLen) : oldRel).toLowerCase()
        const isStaleFormatSibling = desiredBasePaths.has(oldBase)
        if (profile.mirrorDeletions || isStaleFormatSibling) {
          const oldParent = path.posix.dirname(oldRel)
          const oldRemoteDir =
            oldParent === '.' ? remoteRoot : joinRemoteRelPath(remoteRoot, `${oldParent}/`)
          const oldNameLower = path.posix.basename(oldRel).toLowerCase()
          const oldMap = await this.getRemoteDirFileMap(conn.host, conn.port, oldRemoteDir, dirCache)
          if (oldMap && oldMap.has(oldNameLower)) {
            toRemoveRelativePaths.push(oldRel)
          }
        }
      }
    }

    return {
      profileId,
      targetPath: displayTarget,
      targetAvailable: true,
      toCopy,
      skippedCount,
      skippedBytes,
      toCopyBytes,
      totalSelectedCount: tracks.length,
      toRemoveRelativePaths,
      playlistsToExport: playlistsToExport.length,
      insufficientSpace: false
    }
  }

  public async computeSyncPlan(profileId: string): Promise<SyncPlan> {
    const profile = this.getProfiles().find((p) => p.id === profileId)
    if (!profile) throw new Error('DAP Sync profile not found')

    const { tracks, playlistsToExport } = this.resolveSelectedTracks(profile)

    if (profile.transportMode === 'hiby-wifi') {
      return this.computeWifiSyncPlan(profile, tracks, playlistsToExport)
    }

    if (!profile.targetPath) {
      return {
        profileId,
        targetPath: '',
        targetAvailable: false,
        toCopy: [],
        skippedCount: 0,
        skippedBytes: 0,
        toCopyBytes: 0,
        totalSelectedCount: tracks.length,
        toRemoveRelativePaths: [],
        playlistsToExport: playlistsToExport.length,
        insufficientSpace: false,
        warning: 'Select a target directory or mounted DAP / SD card folder.'
      }
    }

    const ancestor = this.findExistingAncestor(profile.targetPath)
    if (!ancestor) {
      return {
        profileId,
        targetPath: profile.targetPath,
        targetAvailable: false,
        toCopy: [],
        skippedCount: 0,
        skippedBytes: 0,
        toCopyBytes: 0,
        totalSelectedCount: tracks.length,
        toRemoveRelativePaths: [],
        playlistsToExport: playlistsToExport.length,
        insufficientSpace: false,
        warning: 'Target drive is not connected or path is unreachable.'
      }
    }

    let freeBytes: number | undefined
    let totalBytes: number | undefined
    try {
      const stats = await fsp.statfs(ancestor)
      freeBytes = Number(stats.bavail) * Number(stats.bsize)
      totalBytes = Number(stats.blocks) * Number(stats.bsize)
    } catch {
      // statfs unavailable on some virtual mounts
    }

    const toCopy: SyncPlanItem[] = []
    let skippedCount = 0
    let skippedBytes = 0
    let toCopyBytes = 0
    const desiredRelPaths = new Set<string>()

    for (const track of tracks) {
      const srcExt = path.extname(track.filePath).toLowerCase()
      const ext = this.getDestExtension(track.filePath, track.format, profile)
      const isTranscode = ext.toLowerCase() !== srcExt
      const relPosix = buildRelativeMusicPath(
        {
          artist: track.artist,
          album: track.album,
          title: track.title,
          trackNumber: track.trackNumber,
          isSingle: track.isSingle
        },
        ext,
        profile.folderTemplate
      )
      desiredRelPaths.add(relPosix)

      const destFullPath = path.join(profile.targetPath, ...relPosix.split('/'))
      const estimatedSize =
        isTranscode && srcExt === '.flac' ? Math.round(track.fileSize * 0.35) : track.fileSize
      let alreadySynced = false
      try {
        const destStat = await fsp.stat(destFullPath)
        if (destStat.isFile() && (isTranscode ? destStat.size > 1024 : destStat.size === track.fileSize)) {
          alreadySynced = true
        }
      } catch {
        alreadySynced = false
      }

      if (alreadySynced) {
        skippedCount++
        skippedBytes += estimatedSize
      } else {
        toCopy.push({
          libraryTrackId: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          sourcePath: track.filePath,
          destRelativePath: relPosix,
          destFullPath,
          fileSize: estimatedSize,
          action: 'copy'
        })
        toCopyBytes += estimatedSize
      }
    }

    const desiredBasePaths = new Set(
      [...desiredRelPaths].map((rel) => {
        const extLen = path.posix.extname(rel).length
        return extLen > 0 ? rel.slice(0, -extLen).toLowerCase() : rel.toLowerCase()
      })
    )

    const toRemoveRelativePaths: string[] = []
    if (fs.existsSync(profile.targetPath)) {
      const manifest = await this.readManifest(profile.targetPath)
      if (manifest && Array.isArray(manifest.syncedRelativePaths)) {
        for (const oldRel of manifest.syncedRelativePaths) {
          if (desiredRelPaths.has(oldRel)) continue
          const extLen = path.posix.extname(oldRel).length
          const oldBase = (extLen > 0 ? oldRel.slice(0, -extLen) : oldRel).toLowerCase()
          const isStaleFormatSibling = desiredBasePaths.has(oldBase)
          if (profile.mirrorDeletions || isStaleFormatSibling) {
            const fullOld = path.join(profile.targetPath, ...oldRel.split('/'))
            if (fs.existsSync(fullOld)) {
              toRemoveRelativePaths.push(oldRel)
            }
          }
        }
      }
    }

    const insufficientSpace = freeBytes !== undefined && toCopyBytes > freeBytes
    return {
      profileId,
      targetPath: profile.targetPath,
      targetAvailable: true,
      freeBytes,
      totalBytes,
      toCopy,
      skippedCount,
      skippedBytes,
      toCopyBytes,
      totalSelectedCount: tracks.length,
      toRemoveRelativePaths,
      playlistsToExport: playlistsToExport.length,
      insufficientSpace,
      warning: insufficientSpace
        ? 'Not enough free disk space on the target drive for all selected songs.'
        : undefined
    }
  }

  public cancelSync(): void {
    if (this.progress.active) {
      this.cancelRequested = true
      this.syncAbortController?.abort()
    }
  }

  public async startSync(profileId: string): Promise<void> {
    if (this.progress.active) {
      throw new Error('A DAP sync operation is already running.')
    }

    const profile = this.getProfiles().find((p) => p.id === profileId)
    if (!profile) throw new Error('DAP Sync profile not found')

    this.cancelRequested = false
    this.syncAbortController = new AbortController()
    this.emitProgress({
      active: true,
      profileId,
      stage: 'scanning',
      completedFiles: 0,
      totalFiles: 0,
      copiedBytes: 0,
      totalBytes: 0
    })

    try {
      if (profile.transportMode === 'hiby-wifi') {
        await this.startWifiSync(profile)
        return
      }

      const plan = await this.computeSyncPlan(profileId)
      if (!plan.targetAvailable) {
        throw new Error(plan.warning || 'Target directory is not accessible.')
      }
      if (plan.insufficientSpace) {
        throw new Error('Insufficient free space on target drive.')
      }

      await fsp.mkdir(profile.targetPath, { recursive: true })

      let completedFiles = 0
      let copiedBytes = 0
      const totalFiles = plan.toCopy.length
      const totalBytes = plan.toCopyBytes

      this.emitProgress({
        active: true,
        profileId,
        stage: 'copying',
        completedFiles,
        totalFiles,
        copiedBytes,
        totalBytes
      })

      for (const item of plan.toCopy) {
        if (this.cancelRequested) {
          this.emitProgress({
            active: false,
            profileId,
            stage: 'cancelled',
            completedFiles,
            totalFiles,
            copiedBytes,
            totalBytes
          })
          return
        }

        this.emitProgress({
          active: true,
          profileId,
          stage: 'copying',
          completedFiles,
          totalFiles,
          copiedBytes,
          totalBytes,
          currentTrackTitle: `${item.artist} - ${item.title}`
        })

        const srcExt = path.extname(item.sourcePath).toLowerCase()
        const destExt = path.extname(item.destFullPath).toLowerCase()
        if (
          profile.transcodeFormat &&
          profile.transcodeFormat !== 'original' &&
          srcExt !== destExt
        ) {
          await this.transcodeTrackForDap(
            item.sourcePath,
            item.destFullPath,
            profile.transcodeFormat,
            profile.transcodeBitrate || '256k'
          )
          copiedBytes += item.fileSize
          this.emitProgress({
            active: true,
            profileId,
            stage: 'copying',
            completedFiles,
            totalFiles,
            copiedBytes: Math.min(totalBytes, copiedBytes),
            totalBytes,
            currentTrackTitle: `${item.artist} - ${item.title}`
          })
        } else {
          await this.copyFileWithProgress(item.sourcePath, item.destFullPath, (deltaBytes) => {
            copiedBytes += deltaBytes
            this.emitProgress({
              active: true,
              profileId,
              stage: 'copying',
              completedFiles,
              totalFiles,
              copiedBytes: Math.min(totalBytes, copiedBytes),
              totalBytes,
              currentTrackTitle: `${item.artist} - ${item.title}`
            })
          })
        }

        // Copy .lrc lyrics sidecar if present alongside the library track
        const srcLrc = getLrcPathForAudio(item.sourcePath)
        if (fs.existsSync(srcLrc)) {
          const destLrc = getLrcPathForAudio(item.destFullPath)
          await fsp.copyFile(srcLrc, destLrc).catch(() => {})
        }

        completedFiles++
      }

      // Build complete synced relative path list for manifest & M3U8 export
      const { tracks, playlistsToExport } = this.resolveSelectedTracks(profile)
      const relPathByTrackId = new Map<string, string>()
      for (const t of tracks) {
        const ext = this.getDestExtension(t.filePath, t.format, profile)
        const relPosix = buildRelativeMusicPath(
          {
            artist: t.artist,
            album: t.album,
            title: t.title,
            trackNumber: t.trackNumber,
            isSingle: t.isSingle
          },
          ext,
          profile.folderTemplate
        )
        relPathByTrackId.set(t.id, relPosix)
      }

      // Mirror & stale-format cleanup (only files tracked by our manifest)
      let removedFiles = 0
      if (plan.toRemoveRelativePaths.length > 0) {
        this.emitProgress({
          active: true,
          profileId,
          stage: 'cleaning',
          completedFiles,
          totalFiles,
          copiedBytes,
          totalBytes
        })

        for (const rel of plan.toRemoveRelativePaths) {
          const targetFile = path.join(profile.targetPath, ...rel.split('/'))
          await fsp.unlink(targetFile).catch(() => {})
          removedFiles++
          await this.pruneEmptyDirsUpward(path.dirname(targetFile), profile.targetPath)
        }
      }

      // Export M3U8 playlists
      let exportedPlaylists = 0
      if (profile.exportM3u8 && playlistsToExport.length > 0) {
        this.emitProgress({
          active: true,
          profileId,
          stage: 'playlists',
          completedFiles,
          totalFiles,
          copiedBytes,
          totalBytes
        })

        const playlistsDir = path.join(profile.targetPath, 'Playlists')
        await fsp.mkdir(playlistsDir, { recursive: true })

        for (const pl of playlistsToExport) {
          const lines = ['#EXTM3U']
          for (const tid of pl.trackIds) {
            const rel = relPathByTrackId.get(tid)
            if (rel) {
              const track = this.libraryService.getTrackById(tid)
              if (track) {
                lines.push(`#EXTINF:${track.durationSec || -1},${track.artist} - ${track.title}`)
              }
              lines.push(`../${rel}`)
            }
          }
          if (lines.length > 1) {
            const m3uName = `${sanitizePathSegment(pl.name, 'Playlist')}.m3u8`
            await fsp.writeFile(path.join(playlistsDir, m3uName), lines.join('\n') + '\n', 'utf-8')
            exportedPlaylists++
          }
        }
      }

      // Save updated manifest on target directory
      const prevManifest = await this.readManifest(profile.targetPath)
      const nextManifestPaths = profile.mirrorDeletions
        ? [...relPathByTrackId.values()]
        : [...new Set([...(prevManifest?.syncedRelativePaths || []), ...relPathByTrackId.values()])]

      const manifest: DapManifest = {
        version: 1,
        updatedAt: new Date().toISOString(),
        syncedRelativePaths: nextManifestPaths
      }
      await fsp.writeFile(
        path.join(profile.targetPath, MANIFEST_FILENAME),
        JSON.stringify(manifest, null, 2),
        'utf-8'
      )

      // Record lastSyncedAt on profile
      await this.saveProfile({ ...profile, lastSyncedAt: new Date().toISOString() })

      this.emitProgress({
        active: false,
        profileId,
        stage: 'completed',
        completedFiles,
        totalFiles,
        copiedBytes: totalBytes,
        totalBytes,
        removedFiles,
        exportedPlaylists
      })
    } catch (err: unknown) {
      if (this.cancelRequested) {
        this.emitProgress({
          ...this.progress,
          active: false,
          profileId,
          stage: 'cancelled'
        })
        return
      }
      const msg = err instanceof Error ? err.message : String(err)
      this.emitProgress({
        ...this.progress,
        active: false,
        profileId,
        stage: 'failed',
        error: msg
      })
      throw err
    } finally {
      this.syncAbortController = null
    }
  }

  private async startWifiSync(profile: DapProfile): Promise<void> {
    const profileId = profile.id
    const conn = await this.hibyWifi.testConnection(profile.wifiHost || '', profile.wifiPort || 4399)
    if (!conn.reachable) {
      throw new Error(conn.error || 'HiBy R1 is not reachable on Wi-Fi.')
    }

    const remoteRoot = resolveRemoteTargetRoot(conn.sdRoot, profile.wifiBasePath)
    const { tracks, playlistsToExport } = this.resolveSelectedTracks(profile)
    const plan = await this.computeWifiSyncPlan(profile, tracks, playlistsToExport)
    if (!plan.targetAvailable) {
      throw new Error(plan.warning || 'HiBy R1 Wi-Fi target is unavailable.')
    }

    const createdDirs = new Set<string>()
    await this.hibyWifi.ensureRemoteDirHierarchy(
      conn.host,
      conn.port,
      conn.sdRoot,
      remoteRoot,
      createdDirs
    )

    let completedFiles = 0
    let copiedBytes = 0
    const totalFiles = plan.toCopy.length
    const totalBytes = plan.toCopyBytes

    this.emitProgress({
      active: true,
      profileId,
      stage: 'copying',
      completedFiles,
      totalFiles,
      copiedBytes,
      totalBytes
    })

    for (const item of plan.toCopy) {
      if (this.cancelRequested) {
        this.emitProgress({
          active: false,
          profileId,
          stage: 'cancelled',
          completedFiles,
          totalFiles,
          copiedBytes,
          totalBytes
        })
        return
      }

      const trackLabel = `${item.artist} - ${item.title}`
      this.emitProgress({
        active: true,
        profileId,
        stage: 'copying',
        completedFiles,
        totalFiles,
        copiedBytes,
        totalBytes,
        currentTrackTitle: trackLabel
      })

      const parentPosix = path.posix.dirname(item.destRelativePath)
      const remoteDestDir =
        parentPosix === '.' ? remoteRoot : joinRemoteRelPath(remoteRoot, `${parentPosix}/`)
      const destFilename = path.posix.basename(item.destRelativePath)

      await this.hibyWifi.ensureRemoteDirHierarchy(
        conn.host,
        conn.port,
        conn.sdRoot,
        remoteDestDir,
        createdDirs
      )

      const srcExt = path.extname(item.sourcePath).toLowerCase()
      const destExt = path.posix.extname(destFilename).toLowerCase()
      const itemStartBytes = copiedBytes

      if (
        profile.transcodeFormat &&
        profile.transcodeFormat !== 'original' &&
        srcExt !== destExt
      ) {
        const tmpFile = path.join(
          os.tmpdir(),
          `dap-wifi-${Date.now()}-${crypto.randomUUID().slice(0, 8)}${destExt}`
        )
        try {
          await this.transcodeTrackForDap(
            item.sourcePath,
            tmpFile,
            profile.transcodeFormat,
            profile.transcodeBitrate || '256k'
          )
          await this.hibyWifi.uploadFile(
            conn.host,
            conn.port,
            remoteDestDir,
            destFilename,
            tmpFile,
            (deltaBytes) => {
              copiedBytes = Math.min(itemStartBytes + item.fileSize, copiedBytes + deltaBytes)
              this.emitProgress({
                active: true,
                profileId,
                stage: 'copying',
                completedFiles,
                totalFiles,
                copiedBytes: Math.min(totalBytes, copiedBytes),
                totalBytes,
                currentTrackTitle: trackLabel
              })
            },
            this.syncAbortController?.signal
          )
          copiedBytes = Math.min(totalBytes, itemStartBytes + item.fileSize)
        } finally {
          await fsp.unlink(tmpFile).catch(() => {})
        }
      } else {
        await this.hibyWifi.uploadFile(
          conn.host,
          conn.port,
          remoteDestDir,
          destFilename,
          item.sourcePath,
          (deltaBytes) => {
            copiedBytes += deltaBytes
            this.emitProgress({
              active: true,
              profileId,
              stage: 'copying',
              completedFiles,
              totalFiles,
              copiedBytes: Math.min(totalBytes, copiedBytes),
              totalBytes,
              currentTrackTitle: trackLabel
            })
          },
          this.syncAbortController?.signal
        )
      }

      // Upload .lrc lyrics sidecar if present alongside the library track
      const srcLrc = getLrcPathForAudio(item.sourcePath)
      if (fs.existsSync(srcLrc)) {
        const lrcName = `${path.posix.basename(destFilename, path.posix.extname(destFilename))}.lrc`
        const lrcBuf = await fsp.readFile(srcLrc).catch(() => null)
        if (lrcBuf) {
          await this.hibyWifi
            .uploadBuffer(conn.host, conn.port, remoteDestDir, lrcName, lrcBuf)
            .catch(() => {})
        }
      }

      completedFiles++
    }

    const relPathByTrackId = new Map<string, string>()
    for (const t of tracks) {
      const ext = this.getDestExtension(t.filePath, t.format, profile)
      const relPosix = buildRelativeMusicPath(
        {
          artist: t.artist,
          album: t.album,
          title: t.title,
          trackNumber: t.trackNumber,
          isSingle: t.isSingle
        },
        ext,
        profile.folderTemplate
      )
      relPathByTrackId.set(t.id, relPosix)
    }

    let removedFiles = 0
    if (plan.toRemoveRelativePaths.length > 0) {
      this.emitProgress({
        active: true,
        profileId,
        stage: 'cleaning',
        completedFiles,
        totalFiles,
        copiedBytes,
        totalBytes
      })

      for (const rel of plan.toRemoveRelativePaths) {
        const remoteFile = joinRemoteRelPath(remoteRoot, rel)
        await this.hibyWifi.deletePath(conn.host, conn.port, remoteFile).catch(() => {})
        removedFiles++
      }
    }

    let exportedPlaylists = 0
    if (profile.exportM3u8 && playlistsToExport.length > 0) {
      this.emitProgress({
        active: true,
        profileId,
        stage: 'playlists',
        completedFiles,
        totalFiles,
        copiedBytes,
        totalBytes
      })

      const remotePlaylistsDir = joinRemoteRelPath(remoteRoot, 'Playlists/')
      await this.hibyWifi.ensureRemoteDirHierarchy(
        conn.host,
        conn.port,
        conn.sdRoot,
        remotePlaylistsDir,
        createdDirs
      )

      for (const pl of playlistsToExport) {
        const lines = ['#EXTM3U']
        for (const tid of pl.trackIds) {
          const rel = relPathByTrackId.get(tid)
          if (rel) {
            const track = this.libraryService.getTrackById(tid)
            if (track) {
              lines.push(`#EXTINF:${track.durationSec || -1},${track.artist} - ${track.title}`)
            }
            lines.push(`../${rel}`)
          }
        }
        if (lines.length > 1) {
          const m3uName = `${sanitizePathSegment(pl.name, 'Playlist')}.m3u8`
          await this.hibyWifi.uploadBuffer(
            conn.host,
            conn.port,
            remotePlaylistsDir,
            m3uName,
            lines.join('\n') + '\n'
          )
          exportedPlaylists++
        }
      }
    }

    const prevManifest = await this.readWifiManifest(conn.host, conn.port, remoteRoot)
    const nextManifestPaths = profile.mirrorDeletions
      ? [...relPathByTrackId.values()]
      : [...new Set([...(prevManifest?.syncedRelativePaths || []), ...relPathByTrackId.values()])]

    const manifest: DapManifest = {
      version: 1,
      updatedAt: new Date().toISOString(),
      syncedRelativePaths: nextManifestPaths
    }
    await this.hibyWifi.uploadBuffer(
      conn.host,
      conn.port,
      remoteRoot,
      MANIFEST_FILENAME,
      JSON.stringify(manifest, null, 2)
    )

    await this.saveProfile({ ...profile, lastSyncedAt: new Date().toISOString() })

    this.emitProgress({
      active: false,
      profileId,
      stage: 'completed',
      completedFiles,
      totalFiles,
      copiedBytes: totalBytes,
      totalBytes,
      removedFiles,
      exportedPlaylists
    })
  }

  private async copyFileWithProgress(
    src: string,
    dest: string,
    onChunkBytes: (bytes: number) => void
  ): Promise<void> {
    await fsp.mkdir(path.dirname(dest), { recursive: true })
    const partPath = `${dest}.part`

    await new Promise<void>((resolve, reject) => {
      const readStream = fs.createReadStream(src, { highWaterMark: 256 * 1024 })
      const writeStream = fs.createWriteStream(partPath)

      let lastEmit = 0
      let pendingBytes = 0

      readStream.on('data', (chunk: string | Buffer) => {
        if (this.cancelRequested) {
          readStream.destroy()
          writeStream.destroy()
          fs.unlink(partPath, () => {})
          resolve()
          return
        }
        pendingBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        const now = Date.now()
        if (now - lastEmit > 80) {
          onChunkBytes(pendingBytes)
          pendingBytes = 0
          lastEmit = now
        }
      })

      readStream.on('error', (err) => {
        fs.unlink(partPath, () => {})
        reject(err)
      })
      writeStream.on('error', (err) => {
        fs.unlink(partPath, () => {})
        reject(err)
      })
      writeStream.on('finish', async () => {
        if (this.cancelRequested) {
          fs.unlink(partPath, () => {})
          resolve()
          return
        }
        if (pendingBytes > 0) onChunkBytes(pendingBytes)
        try {
          if (fs.existsSync(dest)) {
            await fsp.unlink(dest)
          }
          await fsp.rename(partPath, dest)
          resolve()
        } catch (e) {
          reject(e)
        }
      })

      readStream.pipe(writeStream)
    })
  }

  private async pruneEmptyDirsUpward(dir: string, stopAtRoot: string): Promise<void> {
    const resolvedStop = path.resolve(stopAtRoot).toLowerCase()
    let current = path.resolve(dir)
    while (current.toLowerCase() !== resolvedStop && current.toLowerCase().startsWith(resolvedStop)) {
      try {
        const items = await fsp.readdir(current)
        if (items.length === 0) {
          await fsp.rmdir(current)
          current = path.dirname(current)
        } else {
          break
        }
      } catch {
        break
      }
    }
  }

  private async transcodeTrackForDap(
    sourcePath: string,
    destPath: string,
    format: Exclude<DapTranscodeFormat, 'original'>,
    bitrate: string
  ): Promise<void> {
    await fsp.mkdir(path.dirname(destPath), { recursive: true })
    const { ffmpegPath } = await this.binaryManager.getPaths()
    const tempOut = `${destPath}.tmp${path.extname(destPath)}`

    const codecArgs =
      format === 'mp3'
        ? ['-c:a', 'libmp3lame', '-b:a', bitrate, '-id3v2_version', '3', '-c:v', 'copy', '-map', '0']
        : format === 'opus'
          ? ['-vn', '-c:a', 'libopus', '-b:a', bitrate]
          : ['-c:a', 'aac', '-b:a', bitrate, '-c:v', 'copy', '-map', '0']

    try {
      await execFileAsync(ffmpegPath, ['-y', '-i', sourcePath, ...codecArgs, tempOut], {
        timeout: 120000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true
      })
      await fsp.rename(tempOut, destPath)
    } catch (err) {
      await fsp.unlink(tempOut).catch(() => {})
      throw err
    }
  }
}
