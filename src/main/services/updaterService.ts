import { app, shell } from 'electron'
import { execFile, spawn } from 'child_process'
import electronUpdater from 'electron-updater'
import fs from 'fs'
import fsp from 'fs/promises'
import https from 'https'
import path from 'path'
import { promisify } from 'util'
import type { AppUpdateStatus } from '@shared/types'

const execFileAsync = promisify(execFile)
const { autoUpdater } = electronUpdater

export const GITHUB_OWNER = 'Phizzard'
export const GITHUB_REPO = 'dap-music-sync'

function compareSemver(a: string, b: string): number {
  const clean = (v: string): number[] =>
    v
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0)
  const pa = clean(a)
  const pb = clean(b)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0)
    if (diff !== 0) return diff
  }
  return 0
}

interface GithubReleaseResponse {
  tag_name?: string
  html_url?: string
  body?: string
  assets?: Array<{
    name: string
    browser_download_url: string
  }>
}

export class UpdaterService {
  private status: AppUpdateStatus
  private listeners: Array<(status: AppUpdateStatus) => void> = []
  private useNativeAutoUpdater: boolean
  private autoInstallAfterDownload = false
  private pendingMacUpdate: {
    newAppPath: string
    targetAppPath: string
    tempDir: string
  } | null = null

  constructor() {
    // Use electron-updater native NSIS engine on packaged Windows/Linux builds;
    // use GitHub Releases direct API + self-replacing zip updater on packaged macOS and dev runs.
    this.useNativeAutoUpdater = app.isPackaged && process.platform !== 'darwin'

    this.status = {
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      stage: 'idle'
    }

    if (this.useNativeAutoUpdater) {
      this.configureNativeUpdater()
    }
  }

  public onStatusChanged(cb: (status: AppUpdateStatus) => void): () => void {
    this.listeners.push(cb)
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb)
    }
  }

  private emit(patch: Partial<AppUpdateStatus>): AppUpdateStatus {
    this.status = { ...this.status, ...patch }
    for (const cb of this.listeners) {
      cb({ ...this.status })
    }
    return { ...this.status }
  }

  public getStatus(): AppUpdateStatus {
    return { ...this.status }
  }

  private configureNativeUpdater(): void {
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true

    autoUpdater.on('checking-for-update', () => {
      this.emit({ stage: 'checking', error: undefined, message: 'Checking GitHub Releases...' })
    })

    autoUpdater.on('update-available', (info) => {
      const notes =
        typeof info.releaseNotes === 'string'
          ? info.releaseNotes
          : Array.isArray(info.releaseNotes)
            ? info.releaseNotes.map((n) => n.note).join('\n')
            : undefined

      this.emit({
        stage: 'available',
        latestVersion: info.version,
        releaseNotes: notes,
        releaseUrl: `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/tag/v${info.version}`,
        message: `Version ${info.version} is available!`
      })
    })

    autoUpdater.on('update-not-available', (info) => {
      this.emit({
        stage: 'not-available',
        latestVersion: info.version,
        message: `You're on the latest version (v${app.getVersion()}).`
      })
    })

    autoUpdater.on('download-progress', (prog) => {
      this.emit({
        stage: 'downloading',
        downloadPercent: Math.round(prog.percent),
        message: `Downloading update (${Math.round(prog.percent)}%)...`
      })
    })

    autoUpdater.on('update-downloaded', (info) => {
      this.emit({
        stage: 'downloaded',
        latestVersion: info.version,
        downloadPercent: 100,
        message: this.autoInstallAfterDownload
          ? `Installing v${info.version} and restarting...`
          : `Update v${info.version} is ready — restart to install.`
      })
      if (this.autoInstallAfterDownload) {
        this.autoInstallAfterDownload = false
        setTimeout(() => {
          autoUpdater.quitAndInstall(true, true)
        }, 400)
      }
    })

    autoUpdater.on('error', (err) => {
      this.autoInstallAfterDownload = false
      const raw = err?.message || String(err)
      // Friendly message when repo has no published releases yet
      const noReleasesYet =
        raw.includes('404') ||
        raw.toLowerCase().includes('cannot find latest') ||
        raw.toLowerCase().includes('no published versions')
      if (noReleasesYet) {
        this.emit({
          stage: 'not-available',
          error: undefined,
          message: `You're up to date (v${app.getVersion()}).`
        })
      } else {
        this.emit({
          stage: 'error',
          error: raw,
          message: 'Update check failed.'
        })
      }
    })
  }

  public async checkForUpdates(): Promise<AppUpdateStatus> {
    if (this.useNativeAutoUpdater) {
      try {
        await autoUpdater.checkForUpdates()
      } catch {
        // Handled by error event listener
      }
      return this.getStatus()
    }

    // GitHub Releases REST API (used in dev mode and on unsigned macOS builds)
    this.emit({ stage: 'checking', error: undefined, message: 'Checking GitHub Releases...' })
    try {
      const release = await this.fetchLatestGithubRelease()
      if (!release || !release.tag_name) {
        return this.emit({
          stage: 'not-available',
          message: `No releases published yet (running v${app.getVersion()}).`
        })
      }

      const latestVer = release.tag_name.replace(/^v/i, '')
      if (compareSemver(latestVer, app.getVersion()) > 0) {
        const isArm64 = process.arch === 'arm64'
        const assets = release.assets || []
        const macZipAsset = isArm64
          ? assets.find((a) => a.name.endsWith('-arm64-mac.zip')) ||
            assets.find((a) => a.name.endsWith('-mac.zip'))
          : assets.find((a) => a.name.endsWith('-mac.zip') && !a.name.includes('arm64')) ||
            assets.find((a) => a.name.endsWith('-mac.zip'))
        const macDmgAsset = isArm64
          ? assets.find((a) => a.name.endsWith('.dmg') && a.name.includes('arm64')) ||
            assets.find((a) => a.name.endsWith('.dmg'))
          : assets.find((a) => a.name.endsWith('.dmg') && !a.name.includes('arm64')) ||
            assets.find((a) => a.name.endsWith('.dmg'))
        const winAsset = assets.find((a) => a.name.endsWith('.exe'))

        const chosenMacAsset = app.isPackaged && macZipAsset ? macZipAsset : macDmgAsset || macZipAsset

        return this.emit({
          stage: 'available',
          latestVersion: latestVer,
          releaseNotes: release.body,
          releaseUrl: release.html_url,
          macDmgUrl:
            process.platform === 'darwin'
              ? chosenMacAsset?.browser_download_url
              : winAsset?.browser_download_url,
          message: `Version ${latestVer} is available!`
        })
      }

      return this.emit({
        stage: 'not-available',
        latestVersion: latestVer,
        message: `You're on the latest version (v${app.getVersion()}).`
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return this.emit({
        stage: 'error',
        error: msg,
        message: 'Could not reach GitHub Releases.'
      })
    }
  }

  public async downloadUpdate(): Promise<AppUpdateStatus> {
    if (this.useNativeAutoUpdater) {
      this.autoInstallAfterDownload = true
      this.emit({ stage: 'downloading', downloadPercent: 0, message: 'Downloading update...' })
      try {
        await autoUpdater.downloadUpdate()
      } catch (err: unknown) {
        this.autoInstallAfterDownload = false
        const msg = err instanceof Error ? err.message : String(err)
        this.emit({ stage: 'error', error: msg, message: 'Failed to download update.' })
      }
      return this.getStatus()
    }

    const assetUrl = this.status.macDmgUrl
    if (!assetUrl) {
      if (this.status.releaseUrl) {
        await shell.openExternal(this.status.releaseUrl)
      }
      return this.getStatus()
    }

    const fileName =
      path.basename(new URL(assetUrl).pathname) ||
      `DAP-Music-Sync-${this.status.latestVersion}.zip`

    // Packaged macOS 1-click self-update via .zip extraction & bundle replacement
    if (app.isPackaged && process.platform === 'darwin' && fileName.endsWith('.zip')) {
      try {
        const tempDir = path.join(app.getPath('temp'), `dap-music-sync-update-${Date.now()}`)
        const extractDir = path.join(tempDir, 'extracted')
        const zipPath = path.join(tempDir, fileName)
        await fsp.mkdir(extractDir, { recursive: true })

        this.emit({
          stage: 'downloading',
          downloadPercent: 1,
          message: `Downloading v${this.status.latestVersion}...`
        })
        await this.downloadAssetWithRedirects(assetUrl, zipPath, (pct) => {
          this.emit({
            stage: 'downloading',
            downloadPercent: pct,
            message: `Downloading v${this.status.latestVersion} (${pct}%)...`
          })
        })

        this.emit({
          stage: 'downloading',
          downloadPercent: 100,
          message: `Installing v${this.status.latestVersion} and restarting...`
        })

        await execFileAsync('/usr/bin/ditto', ['-xk', zipPath, extractDir], { timeout: 120000 })
        const entries = await fsp.readdir(extractDir)
        const appBundleName = entries.find((e) => e.endsWith('.app'))
        if (!appBundleName) {
          throw new Error('Update archive did not contain an application bundle.')
        }
        const newAppPath = path.join(extractDir, appBundleName)
        await execFileAsync('/usr/bin/xattr', ['-cr', newAppPath]).catch(() => {})

        const runningBundle = path.resolve(app.getPath('exe'), '../../..')
        const targetAppPath =
          runningBundle.endsWith('.app') && !runningBundle.startsWith('/Volumes/')
            ? runningBundle
            : path.join('/Applications', appBundleName)

        this.pendingMacUpdate = { newAppPath, targetAppPath, tempDir }
        this.emit({
          stage: 'downloaded',
          downloadPercent: 100,
          message: `Restarting to apply v${this.status.latestVersion}...`
        })

        setTimeout(() => {
          this.applyPendingMacUpdateAndRelaunch().catch((err) => {
            console.error('Failed to apply macOS update:', err)
          })
        }, 300)

        return this.getStatus()
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        return this.emit({
          stage: 'error',
          error: msg,
          message: 'Auto-update failed.'
        })
      }
    }

    // Dev mode / fallback installer download
    const destPath = path.join(app.getPath('downloads'), fileName)
    this.emit({ stage: 'downloading', downloadPercent: 1, message: `Downloading ${fileName}...` })
    try {
      await this.downloadAssetWithRedirects(assetUrl, destPath, (pct) => {
        this.emit({
          stage: 'downloading',
          downloadPercent: pct,
          message: `Downloading ${fileName} (${pct}%)...`
        })
      })
      return this.emit({
        stage: 'downloaded',
        downloadPercent: 100,
        downloadedFilePath: destPath,
        message: `Downloaded installer to Downloads (${fileName}).`
      })
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err)
      return this.emit({ stage: 'error', error: msg, message: 'Failed to download update.' })
    }
  }

  private async applyPendingMacUpdateAndRelaunch(): Promise<void> {
    if (!this.pendingMacUpdate) return
    const { newAppPath, targetAppPath, tempDir } = this.pendingMacUpdate
    this.pendingMacUpdate = null

    const esc = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`
    const scriptPath = path.join(tempDir, 'apply-update.sh')
    const script = [
      '#!/bin/sh',
      `PID=${process.pid}`,
      'while kill -0 "$PID" 2>/dev/null; do sleep 0.2; done',
      `TARGET=${esc(targetAppPath)}`,
      `SOURCE=${esc(newAppPath)}`,
      `TMPDIR=${esc(tempDir)}`,
      'if ! (rm -rf "$TARGET" && mv "$SOURCE" "$TARGET") 2>/dev/null; then',
      '  /usr/bin/osascript -e "do shell script \\"rm -rf \'$TARGET\' && mv \'$SOURCE\' \'$TARGET\'\\" with administrator privileges"',
      'fi',
      'rm -rf "$TMPDIR"',
      'open -n "$TARGET"',
      ''
    ].join('\n')

    await fsp.writeFile(scriptPath, script, { mode: 0o755 })
    const child = spawn('/bin/sh', [scriptPath], {
      detached: true,
      stdio: 'ignore'
    })
    child.unref()
    app.quit()
  }

  public async quitAndInstall(): Promise<void> {
    if (this.useNativeAutoUpdater) {
      autoUpdater.quitAndInstall(true, true)
      return
    }

    if (this.pendingMacUpdate) {
      await this.applyPendingMacUpdateAndRelaunch()
      return
    }

    if (this.status.downloadedFilePath && fs.existsSync(this.status.downloadedFilePath)) {
      await shell.openPath(this.status.downloadedFilePath)
    } else if (this.status.releaseUrl) {
      await shell.openExternal(this.status.releaseUrl)
    }
  }

  private fetchLatestGithubRelease(): Promise<GithubReleaseResponse | null> {
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`
    return new Promise((resolve, reject) => {
      https
        .get(
          url,
          {
            headers: {
              'User-Agent': `DAPMusicSync/${app.getVersion()}`,
              Accept: 'application/vnd.github+json'
            }
          },
          (res) => {
            if (res.statusCode === 404) {
              res.resume()
              resolve(null)
              return
            }
            if (res.statusCode !== 200) {
              res.resume()
              reject(new Error(`GitHub API returned HTTP ${res.statusCode}`))
              return
            }
            let body = ''
            res.setEncoding('utf-8')
            res.on('data', (chunk) => {
              body += chunk
            })
            res.on('end', () => {
              try {
                resolve(JSON.parse(body) as GithubReleaseResponse)
              } catch (e) {
                reject(e)
              }
            })
          }
        )
        .on('error', reject)
    })
  }

  private downloadAssetWithRedirects(
    url: string,
    destPath: string,
    onPercent: (pct: number) => void
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const request = (targetUrl: string, redirects = 0): void => {
        if (redirects > 8) {
          reject(new Error('Too many redirects'))
          return
        }
        https
          .get(
            targetUrl,
            { headers: { 'User-Agent': `DAPMusicSync/${app.getVersion()}` } },
            (res) => {
              if (
                res.statusCode &&
                res.statusCode >= 300 &&
                res.statusCode < 400 &&
                res.headers.location
              ) {
                res.resume()
                request(new URL(res.headers.location, targetUrl).toString(), redirects + 1)
                return
              }
              if (res.statusCode !== 200) {
                res.resume()
                reject(new Error(`HTTP ${res.statusCode} downloading update`))
                return
              }
              const total = parseInt(res.headers['content-length'] || '0', 10)
              let received = 0
              const out = fs.createWriteStream(destPath)
              res.on('data', (chunk: Buffer) => {
                received += chunk.length
                if (total > 0) {
                  onPercent(Math.min(99, Math.round((received / total) * 100)))
                }
              })
              res.pipe(out)
              out.on('finish', () => resolve())
              out.on('error', reject)
            }
          )
          .on('error', reject)
      }
      request(url)
    })
  }
}
