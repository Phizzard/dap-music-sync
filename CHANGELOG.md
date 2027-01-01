# Changelog

All notable changes to **DAP Music Sync** are documented in this file.

## [1.3.3] - 2026-12-31

### Fixed
- **HiBy R1 Wi-Fi Retry & Timeout Diagnostics**: Added automatic transient retries (`ETIMEDOUT` / `ECONNRESET`) across HiBy R1 HTTP requests to handle 2.4 GHz Wi-Fi power-save packet drops, increased LAN scan TCP timeout to `1200ms`, and updated timeout errors to stop blaming Windows Firewall when packets time out.

## [1.3.2] - 2026-12-31

### Fixed
- **Windows HiBy R1 Wi-Fi Discovery & Connection**: Ranked physical Wi-Fi/LAN adapters ahead of Windows virtual adapters (`vEthernet`, WSL, Hyper-V, VMware, VirtualBox, VPNs) during **Scan Network for HiBy R1**, raised TCP probe & HTTP connect timeouts for Windows Wi-Fi, disabled Node HTTP keep-alive pooling (`Connection: close`) against HiBy's `thttpd` CGI server, prevented duplicate concurrent test requests, and surfaced OS/firewall (`EACCES` / `ETIMEDOUT`) diagnostics.

## [1.3.1] - 2026-12-31

### Fixed
- **Binary Auto-Installer (`ffmpeg` HTTP 404)**: Fixed the `ffmpeg-static` release asset URL to include the required `ffmpeg-` filename prefix (`ffmpeg-<platform>-<arch>.gz`) and map Windows ARM64 to `ffmpeg-win32-x64.gz`, plus hardened stream error handling during binary extraction.

## [1.3.0] - 2026-12-28

### Added
- **HiBy R1 Wireless Wi-Fi Sync**: Added HiBy OS HTTP/CGI (`thttpd` port `4399`) wireless transfer support inside **DAP Sync**, including LAN device discovery (**Scan Network for HiBy R1**), connection testing, one-button incremental syncing, optional on-the-fly transcoding, `.lrc` sidecar uploads, `.m3u8` playlist exports, and mirror pruning.

### Fixed
- **Preview Audio Seeking**: Reverted remote song previews to download to temp disk before serving via local HTTP range requests (`206 Partial Content`), restoring reliable scrubbing and seeking.

## [1.2.0] - 2026-12-01

### Added
- **Expandable Now Playing & Queue View**: Click the track bar or expand icon to open a full-viewport Now Playing view with **Song Art**, **Visualizer**, and **Lyrics** modes alongside an interactive **Up Next** queue panel.
- **WMP-Style Audio Visualizers & Rhythm Game**:
  - **Bars & Peaks**, **Scope**, **Alchemy**, and **Battery** real-time Web Audio visualizers.
  - **Rhythm Game**: 4-lane beat-reactive tapping game (`D`, `F`, `J`, `K`) with `PERFECT` / `GOOD` / `MISS` hit detection, combo multiplier (`1x`–`4x`), and score HUD.
- **Winamp-Style Mini Window Mode**: Morphs the main Electron window into a compact, always-on-top `540×48` draggable Winamp-inspired bar with LCD timer/LED and transport controls while keeping playback and app state intact.
- **Shuffle & Repeat**: Added Shuffle (dynamically reorders the **Up Next** queue and restores original order when toggled off) and Repeat (`Off` / `All` / `One`).
- **OS Media Controls & Keyboard Shortcuts**: Added `navigator.mediaSession` metadata/controls and `Space` (play/pause), `←`/`→` (seek ±5s), and `↑`/`↓` (volume) shortcuts.
- **Similar Songs & Similar Artists in Discover**: Search results now include **Similar Songs** (`getUpNexts`) and clickable **Similar Artists** at the bottom of the Discover page.
- **Re-download Format Dropdown**: Added a format dropdown (`FLAC`, `MP3`, `M4A`, `OPUS`) on the `In Library` badge in Discover to re-download owned tracks in a different format (automatically cleaning up the previous format file).
- **DAP Sync Enhancements**:
  - **Mounted Drive Detection**: Auto-detects connected drives/SD cards (`/Volumes` on macOS, drive letters on Windows) with quick-pick pills.
  - **On-the-Fly DAP Transcoding**: Optional per-profile transcoding to MP3, AAC (M4A), or Opus (`320k`/`256k`/`192k`) via `ffmpeg` while keeping the local library lossless.
  - **Out-of-Sync Format Detection**: Automatically detects and replaces stale-format files on the DAP when a track's format or transcode setting changes.
  - **Bulk Select All / Clear**: Quick selection buttons across Albums, Artists, Playlists, and Individual Songs tabs.
- **Synced `.lrc` Lyrics & ReplayGain**:
  - Automatically fetches synced/plain `.lrc` lyrics from LRCLIB on download (and via **Fetch Lyrics** in Library) and syncs `.lrc` sidecars to DAPs.
  - Optional `ffmpeg` ReplayGain loudness tag embedding on download.
- **Library & Queue Polish**:
  - Missing audio file detection banner in Library with **View Missing**, **Re-download Missing**, and **Remove Missing**.
  - **Retry All Failed** button in Downloads.
  - Startup loading splash screen while initial library, settings, and profiles hydrate.
  - **1-Click Self-Update**: Automatic in-place update and relaunch on packaged Windows (silent NSIS) and macOS (`.zip` bundle replacement).

## [1.1.0] - 2026-11-27

### Added
- **Artists Filter in DAP Sync**: Select entire artists to sync alongside Albums, Playlists, and Individual Songs.
- **YouTube Browser Cookies Setting**: Optional `--cookies-from-browser` support in Settings (used automatically as fallback for age-restricted tracks).
- **Tee-to-Disk Preview Caching & Queue Prefetching**: Caches completed preview streams to temp disk for instant replay/seeking and prefetches the next track in the queue.
- **Discover Tab State Persistence**: Keeps search results, filters, collections, and scroll position intact when switching tabs.

### Fixed
- **macOS Window Controls Clearance**: Added top padding and window-drag region to the sidebar so macOS traffic-light buttons no longer overlap the brand header.

## [1.0.0] - 2026-11-26

### Added
- Initial release of **DAP Music Sync**: YouTube Music search & URL resolver, audio preview player, tagged `FLAC`/`MP3`/`M4A`/`OPUS` downloads with square cover art, local library & playlists, DAP folder sync with `.m3u8` export and Mirror Mode, and GitHub Releases update checker.
