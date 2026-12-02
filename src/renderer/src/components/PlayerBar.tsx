import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  AudioWaveform,
  Check,
  Disc3,
  Download,
  FileText,
  Image as ImageIcon,
  ListMusic,
  Loader2,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  X
} from 'lucide-react'
import { useAppStore } from '../state/useAppStore'
import { formatDurationSec } from '../utils/format'

type ExpandedViewMode = 'art' | 'visualizer' | 'lyrics'
type VisualizerMode = 'bars' | 'scope' | 'alchemy' | 'battery'

interface SyncedLyricLine {
  timeSec: number
  text: string
}

function parseSyncedLrc(raw: string): SyncedLyricLine[] {
  const lines: SyncedLyricLine[] = []
  for (const line of raw.split(/\r?\n/)) {
    const matches = [...line.matchAll(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g)]
    if (matches.length === 0) continue
    const text = line.replace(/\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g, '').trim()
    for (const m of matches) {
      const mins = parseInt(m[1], 10)
      const secs = parseInt(m[2], 10)
      const msRaw = m[3] || '0'
      const frac = parseInt(msRaw, 10) / Math.pow(10, msRaw.length)
      lines.push({ timeSec: mins * 60 + secs + frac, text: text || '♪' })
    }
  }
  return lines.sort((a, b) => a.timeSec - b.timeSec)
}

export const PlayerBar: React.FC = () => {
  const {
    currentTrack,
    streamBaseUrl,
    playbackQueue,
    queueIndex,
    isPlaying,
    isBuffering,
    playerError,
    shuffle,
    repeatMode,
    tracks,
    setIsPlaying,
    setIsBuffering,
    setPlayerError,
    toggleShuffle,
    cycleRepeatMode,
    playNext,
    playPrev,
    jumpToQueueIndex,
    removeFromQueue,
    enqueueRemoteTracks
  } = useAppStore()

  const audioRef = useRef<HTMLAudioElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const analyserRef = useRef<AnalyserNode | null>(null)
  const sourceNodeRef = useRef<MediaElementAudioSourceNode | null>(null)
  const activeLyricRef = useRef<HTMLDivElement | null>(null)

  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [volume, setVolume] = useState(0.85)
  const [muted, setMuted] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [expandedOpen, setExpandedOpen] = useState(false)
  const [expandedView, setExpandedView] = useState<ExpandedViewMode>('art')
  const [visualizerMode, setVisualizerMode] = useState<VisualizerMode>('bars')
  const [lyricsData, setLyricsData] = useState<{ syncedLyrics?: string; plainLyrics?: string } | null>(
    null
  )
  const [lyricsLoading, setLyricsLoading] = useState(false)

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !currentTrack) return

    let cancelled = false
    setCurrentTime(0)
    setDuration(currentTrack.durationSec || 0)
    setPlayerError(null)
    setIsBuffering(true)

    const startPlayback = async (): Promise<void> => {
      const base = streamBaseUrl || (await window.api.getStreamBaseUrl())
      let resolvedAudioSrc = ''

      if (currentTrack.source === 'remote' && currentTrack.videoId) {
        const warm = await window.api.warmPreviewStream(currentTrack.videoId)
        if (cancelled) return
        if (!warm.ready) {
          setIsBuffering(false)
          setIsPlaying(false)
          setPlayerError(warm.error || 'Could not load stream preview')
          return
        }
        if (warm.durationSec) {
          setDuration(warm.durationSec)
        }
        resolvedAudioSrc =
          warm.streamUrl || `${base}/remote/${encodeURIComponent(currentTrack.videoId)}`
      } else if (currentTrack.source === 'local' && currentTrack.libraryTrackId) {
        resolvedAudioSrc = `${base}/local/${encodeURIComponent(currentTrack.libraryTrackId)}`
      } else {
        resolvedAudioSrc = currentTrack.streamUri
      }

      if (cancelled) return
      audio.src = resolvedAudioSrc
      audio.load()
      try {
        await audio.play()
        if (!cancelled) {
          setIsPlaying(true)
          setIsBuffering(false)
          const nextItem = playbackQueue[queueIndex + 1]
          if (nextItem?.source === 'remote' && nextItem.videoId) {
            window.api.prefetchPreviewStream(nextItem.videoId).catch(() => {})
          }
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setIsBuffering(false)
          setIsPlaying(false)
          setPlayerError(err instanceof Error ? err.message : 'Playback failed')
        }
      }
    }

    startPlayback()
    return () => {
      cancelled = true
    }
  }, [currentTrack?.id])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !currentTrack || !audio.src) return
    if (isPlaying && audio.paused && !isBuffering) {
      audio.play().catch(() => setIsPlaying(false))
    } else if (!isPlaying && !audio.paused) {
      audio.pause()
    }
  }, [isPlaying])

  useEffect(() => {
    if (audioRef.current) {
      audioRef.current.volume = muted ? 0 : volume
    }
  }, [volume, muted])

  // OS MediaSession metadata & transport controls
  useEffect(() => {
    if (!('mediaSession' in navigator)) return
    if (!currentTrack) {
      navigator.mediaSession.metadata = null
      navigator.mediaSession.playbackState = 'none'
      return
    }
    navigator.mediaSession.metadata = new MediaMetadata({
      title: currentTrack.title,
      artist: currentTrack.artist,
      album: currentTrack.album || '',
      artwork: currentTrack.thumbnailUrl
        ? [{ src: currentTrack.thumbnailUrl, sizes: '512x512', type: 'image/jpeg' }]
        : []
    })
    navigator.mediaSession.setActionHandler('play', () => setIsPlaying(true))
    navigator.mediaSession.setActionHandler('pause', () => setIsPlaying(false))
    navigator.mediaSession.setActionHandler('previoustrack', () => playPrev())
    navigator.mediaSession.setActionHandler('nexttrack', () => playNext())
    navigator.mediaSession.setActionHandler('seekto', (details) => {
      if (details.seekTime !== undefined && audioRef.current) {
        audioRef.current.currentTime = details.seekTime
        setCurrentTime(details.seekTime)
      }
    })
  }, [currentTrack?.id])

  useEffect(() => {
    if ('mediaSession' in navigator && currentTrack) {
      navigator.mediaSession.playbackState = isPlaying ? 'playing' : 'paused'
    }
  }, [isPlaying, currentTrack?.id])

  // Keyboard shortcuts (Space: play/pause, Left/Right: seek 5s, Up/Down: volume)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (!currentTrack) return
      if (e.code === 'Space') {
        e.preventDefault()
        setIsPlaying(!isPlaying)
      } else if (e.code === 'ArrowRight' && audioRef.current) {
        e.preventDefault()
        const next = Math.min(duration || 0, audioRef.current.currentTime + 5)
        audioRef.current.currentTime = next
        setCurrentTime(next)
      } else if (e.code === 'ArrowLeft' && audioRef.current) {
        e.preventDefault()
        const prev = Math.max(0, audioRef.current.currentTime - 5)
        audioRef.current.currentTime = prev
        setCurrentTime(prev)
      } else if (e.code === 'ArrowUp') {
        e.preventDefault()
        setMuted(false)
        setVolume((v) => Math.min(1, Math.round((v + 0.05) * 100) / 100))
      } else if (e.code === 'ArrowDown') {
        e.preventDefault()
        setMuted(false)
        setVolume((v) => Math.max(0, Math.round((v - 0.05) * 100) / 100))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [currentTrack?.id, isPlaying, duration])

  // Fetch lyrics for the current track when expanded lyrics view is active (or track changes while open)
  useEffect(() => {
    if (!currentTrack) {
      setLyricsData(null)
      return
    }
    let cancelled = false
    setLyricsData(null)
    setLyricsLoading(true)
    const libTrack =
      currentTrack.libraryTrackId
        ? tracks.find((t) => t.id === currentTrack.libraryTrackId)
        : currentTrack.videoId
          ? tracks.find((t) => t.sourceVideoId === currentTrack.videoId && !t.missingOnDisk)
          : undefined

    window.api
      .getTrackLyrics({
        filePath: libTrack?.filePath,
        title: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album,
        durationSec: currentTrack.durationSec
      })
      .then((res) => {
        if (!cancelled) setLyricsData(res)
      })
      .catch(() => {
        if (!cancelled) setLyricsData(null)
      })
      .finally(() => {
        if (!cancelled) setLyricsLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [currentTrack?.id])

  const syncedLines = useMemo(
    () => (lyricsData?.syncedLyrics ? parseSyncedLrc(lyricsData.syncedLyrics) : []),
    [lyricsData?.syncedLyrics]
  )

  const activeLyricIndex = useMemo(() => {
    if (syncedLines.length === 0) return -1
    let idx = -1
    for (let i = 0; i < syncedLines.length; i++) {
      if (currentTime + 0.2 >= syncedLines[i].timeSec) {
        idx = i
      } else {
        break
      }
    }
    return idx
  }, [syncedLines, currentTime])

  useEffect(() => {
    if (expandedOpen && expandedView === 'lyrics' && activeLyricRef.current) {
      activeLyricRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }
  }, [activeLyricIndex, expandedOpen, expandedView])

  // Real-time Web Audio API Visualizer
  useEffect(() => {
    if (!expandedOpen || expandedView !== 'visualizer') return
    const audio = audioRef.current
    const canvas = canvasRef.current
    if (!audio || !canvas) return

    if (!audioCtxRef.current) {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const ctx = new Ctx()
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 128
      analyser.smoothingTimeConstant = 0.82
      const source = ctx.createMediaElementSource(audio)
      source.connect(analyser)
      analyser.connect(ctx.destination)
      audioCtxRef.current = ctx
      analyserRef.current = analyser
      sourceNodeRef.current = source
    }

    if (audioCtxRef.current.state === 'suspended' && isPlaying) {
      audioCtxRef.current.resume().catch(() => {})
    }

    const analyser = analyserRef.current!
    const freqLen = analyser.frequencyBinCount
    const freqData = new Uint8Array(freqLen)
    const timeData = new Uint8Array(analyser.fftSize)
    const peaks = new Float32Array(48)
    let angle = 0
    let rafId = 0

    const draw = (): void => {
      rafId = requestAnimationFrame(draw)
      const ctx2d = canvas.getContext('2d')
      if (!ctx2d) return

      const width = canvas.width
      const height = canvas.height

      if (visualizerMode === 'scope') {
        // Classic WMP Scope with phosphor persistence trail
        ctx2d.fillStyle = 'rgba(9, 11, 16, 0.25)'
        ctx2d.fillRect(0, 0, width, height)
        analyser.getByteTimeDomainData(timeData)

        ctx2d.lineWidth = 2.5
        ctx2d.strokeStyle = '#38bdf8'
        ctx2d.shadowColor = '#38bdf8'
        ctx2d.shadowBlur = 10
        ctx2d.beginPath()

        const slice = width / timeData.length
        for (let i = 0; i < timeData.length; i++) {
          const v = timeData[i] / 128.0
          const y = (v * height) / 2
          const x = i * slice
          if (i === 0) ctx2d.moveTo(x, y)
          else ctx2d.lineTo(x, y)
        }
        ctx2d.stroke()
        ctx2d.shadowBlur = 0
        return
      }

      if (visualizerMode === 'alchemy') {
        // Classic WMP Alchemy-inspired radial orb & rotating spectrum ring
        ctx2d.fillStyle = 'rgba(9, 11, 16, 0.22)'
        ctx2d.fillRect(0, 0, width, height)
        analyser.getByteFrequencyData(freqData)

        const cx = width / 2
        const cy = height / 2
        const bass = (freqData[1] + freqData[2] + freqData[3]) / (3 * 255)
        const baseRadius = 46 + bass * 28
        angle += 0.008 + bass * 0.015

        // Glowing center orb
        const orb = ctx2d.createRadialGradient(cx, cy, 4, cx, cy, baseRadius * 1.4)
        orb.addColorStop(0, 'rgba(251, 113, 133, 0.9)')
        orb.addColorStop(0.5, 'rgba(244, 63, 94, 0.35)')
        orb.addColorStop(1, 'rgba(56, 189, 248, 0)')
        ctx2d.fillStyle = orb
        ctx2d.beginPath()
        ctx2d.arc(cx, cy, baseRadius * 1.4, 0, Math.PI * 2)
        ctx2d.fill()

        const spokes = 48
        for (let i = 0; i < spokes; i++) {
          const val = freqData[i % freqLen] / 255
          const theta = angle + (i / spokes) * Math.PI * 2
          const inner = baseRadius
          const outer = baseRadius + 10 + val * 75
          ctx2d.strokeStyle = i % 2 === 0 ? '#38bdf8' : '#f43f5e'
          ctx2d.lineWidth = 3
          ctx2d.beginPath()
          ctx2d.moveTo(cx + Math.cos(theta) * inner, cy + Math.sin(theta) * inner)
          ctx2d.lineTo(cx + Math.cos(theta) * outer, cy + Math.sin(theta) * outer)
          ctx2d.stroke()
        }
        return
      }

      if (visualizerMode === 'battery') {
        // Classic WMP Battery mirrored center-out plasma bars
        ctx2d.clearRect(0, 0, width, height)
        analyser.getByteFrequencyData(freqData)
        const barCount = Math.min(48, freqLen)
        const gap = 4
        const barWidth = (width - gap * (barCount - 1)) / barCount
        const midY = height / 2

        for (let i = 0; i < barCount; i++) {
          const val = freqData[i] / 255
          const halfH = Math.max(3, val * (midY - 10))
          const x = i * (barWidth + gap)

          const grad = ctx2d.createLinearGradient(0, midY - halfH, 0, midY + halfH)
          grad.addColorStop(0, '#38bdf8')
          grad.addColorStop(0.5, '#f43f5e')
          grad.addColorStop(1, '#38bdf8')
          ctx2d.fillStyle = grad
          ctx2d.beginPath()
          ctx2d.roundRect(x, midY - halfH, barWidth, halfH * 2, 3)
          ctx2d.fill()
        }
        return
      }

      // Default: 'bars' — Classic WMP Bars & Falling Peaks
      ctx2d.clearRect(0, 0, width, height)
      analyser.getByteFrequencyData(freqData)
      const barCount = Math.min(48, freqLen)
      const gap = 4
      const barWidth = (width - gap * (barCount - 1)) / barCount

      for (let i = 0; i < barCount; i++) {
        const val = freqData[i] / 255
        const barH = Math.max(4, val * (height - 20))
        const x = i * (barWidth + gap)
        const y = height - barH

        if (barH > peaks[i]) {
          peaks[i] = barH
        } else {
          peaks[i] = Math.max(barH, peaks[i] - 1.2)
        }

        const grad = ctx2d.createLinearGradient(0, y, 0, height)
        grad.addColorStop(0, '#38bdf8')
        grad.addColorStop(0.5, '#fb7185')
        grad.addColorStop(1, '#f43f5e')
        ctx2d.fillStyle = grad
        ctx2d.beginPath()
        ctx2d.roundRect(x, y, barWidth, barH, 4)
        ctx2d.fill()

        // Peak-hold cap
        ctx2d.fillStyle = '#f3f5f9'
        ctx2d.fillRect(x, height - peaks[i] - 4, barWidth, 3)
      }
    }

    draw()
    return () => cancelAnimationFrame(rafId)
  }, [expandedOpen, expandedView, visualizerMode, isPlaying])

  const ownedInLibrary =
    currentTrack?.source === 'local' ||
    Boolean(
      currentTrack?.videoId &&
        tracks.some((t) => t.sourceVideoId === currentTrack.videoId && !t.missingOnDisk)
    )

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const val = parseFloat(e.target.value)
    setCurrentTime(val)
    if (audioRef.current) {
      audioRef.current.currentTime = val
    }
  }

  return (
    <footer className="player-bar">
      <audio
        ref={audioRef}
        crossOrigin="anonymous"
        onTimeUpdate={() => {
          if (audioRef.current) setCurrentTime(audioRef.current.currentTime)
        }}
        onLoadedMetadata={() => {
          if (audioRef.current && isFinite(audioRef.current.duration) && audioRef.current.duration > 0) {
            setDuration(audioRef.current.duration)
          }
          setIsBuffering(false)
        }}
        onWaiting={() => setIsBuffering(true)}
        onPlaying={() => {
          setIsBuffering(false)
          setIsPlaying(true)
        }}
        onPause={() => {
          if (audioRef.current && !audioRef.current.ended) {
            setIsPlaying(false)
          }
        }}
        onEnded={() => {
          if (repeatMode === 'one' && audioRef.current) {
            audioRef.current.currentTime = 0
            audioRef.current.play().catch(() => {})
          } else {
            playNext()
          }
        }}
        onError={() => {
          setIsBuffering(false)
          setIsPlaying(false)
          setPlayerError('Stream unavailable or interrupted.')
        }}
      />

      {/* Left: Track Info */}
      <div
        className={`player-track ${currentTrack ? 'clickable' : ''}`}
        onClick={() => {
          if (currentTrack) setExpandedOpen((o) => !o)
        }}
        title={currentTrack ? 'Click to expand Now Playing' : undefined}
      >
        {currentTrack ? (
          <>
            <div className="player-thumb">
              {currentTrack.thumbnailUrl ? (
                <img src={currentTrack.thumbnailUrl} alt={currentTrack.title} />
              ) : (
                <Disc3 size={24} className="muted-icon" />
              )}
            </div>
            <div className="player-meta">
              <div className="player-title-row">
                <span className="player-title" title={currentTrack.title}>
                  {currentTrack.title}
                </span>
                <span
                  className={`source-pill ${currentTrack.source === 'local' ? 'local' : 'preview'}`}
                >
                  {currentTrack.source === 'local' ? 'LIBRARY' : 'PREVIEW'}
                </span>
              </div>
              <div className="player-artist">
                {currentTrack.artist}
                {currentTrack.album ? ` · ${currentTrack.album}` : ''}
              </div>
              {playerError && <div className="player-error">{playerError}</div>}
            </div>
          </>
        ) : (
          <div className="player-empty">
            <Disc3 size={22} className="muted-icon" />
            <span>Click play on any search result or library song to listen</span>
          </div>
        )}
      </div>

      {/* Center: Transport & Seek */}
      <div className="player-center">
        <div className="player-controls">
          <button
            className={`icon-btn ${shuffle ? 'active' : ''}`}
            disabled={!currentTrack}
            onClick={toggleShuffle}
            title={shuffle ? 'Shuffle: On' : 'Shuffle: Off'}
          >
            <Shuffle size={15} />
          </button>
          <button
            className="icon-btn"
            disabled={!currentTrack || queueIndex <= 0}
            onClick={playPrev}
            title="Previous"
          >
            <SkipBack size={18} />
          </button>
          <button
            className="play-main-btn"
            disabled={!currentTrack}
            onClick={() => setIsPlaying(!isPlaying)}
            title={isPlaying ? 'Pause' : 'Play'}
          >
            {isBuffering ? (
              <Loader2 size={20} className="spin" />
            ) : isPlaying ? (
              <Pause size={20} />
            ) : (
              <Play size={20} style={{ marginLeft: 2 }} />
            )}
          </button>
          <button
            className="icon-btn"
            disabled={
              !currentTrack ||
              (!shuffle && repeatMode !== 'all' && queueIndex >= playbackQueue.length - 1)
            }
            onClick={playNext}
            title="Next"
          >
            <SkipForward size={18} />
          </button>
          <button
            className={`icon-btn ${repeatMode !== 'off' ? 'active' : ''}`}
            disabled={!currentTrack}
            onClick={cycleRepeatMode}
            title={
              repeatMode === 'off'
                ? 'Repeat: Off'
                : repeatMode === 'all'
                  ? 'Repeat: All'
                  : 'Repeat: One'
            }
          >
            {repeatMode === 'one' ? <Repeat1 size={15} /> : <Repeat size={15} />}
          </button>
        </div>

        <div className="player-scrubber">
          <span className="time-label">{formatDurationSec(currentTime)}</span>
          <input
            type="range"
            min={0}
            max={Math.max(duration, 1)}
            step={0.25}
            value={Math.min(currentTime, Math.max(duration, 1))}
            disabled={!currentTrack || duration <= 0}
            onChange={handleSeek}
          />
          <span className="time-label">{formatDurationSec(duration)}</span>
        </div>
      </div>

      {/* Right: Quick Download, Expand & Volume */}
      <div className="player-right">
        {currentTrack && currentTrack.source === 'remote' && currentTrack.videoId && (
          ownedInLibrary ? (
            <span className="owned-pill" title="Already saved in your Library">
              <Check size={14} /> Saved
            </span>
          ) : (
            <button
              className="btn btn-secondary btn-sm"
              onClick={() =>
                enqueueRemoteTracks([
                  {
                    videoId: currentTrack.videoId!,
                    url:
                      currentTrack.remoteUrl ||
                      `https://music.youtube.com/watch?v=${currentTrack.videoId}`,
                    title: currentTrack.title,
                    artist: currentTrack.artist,
                    album: currentTrack.album,
                    durationSec: currentTrack.durationSec,
                    thumbnailUrl: currentTrack.thumbnailUrl
                  }
                ])
              }
            >
              <Download size={14} /> Save to Library
            </button>
          )
        )}

        <button
          className={`icon-btn ${queueOpen && !expandedOpen ? 'active' : ''}`}
          disabled={playbackQueue.length === 0}
          onClick={() => {
            if (expandedOpen) setExpandedOpen(false)
            setQueueOpen((o) => !o)
          }}
          title={`Up Next Queue (${playbackQueue.length})`}
        >
          <ListMusic size={17} />
        </button>

        <button
          className={`icon-btn ${expandedOpen ? 'active' : ''}`}
          disabled={!currentTrack}
          onClick={() => {
            setQueueOpen(false)
            setExpandedOpen((o) => !o)
          }}
          title={expandedOpen ? 'Minimize Now Playing' : 'Expand Now Playing'}
        >
          {expandedOpen ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
        </button>

        <div className="volume-box">
          <button
            className="icon-btn"
            onClick={() => setMuted(!muted)}
            title={muted ? 'Unmute' : 'Mute'}
          >
            {muted || volume === 0 ? <VolumeX size={17} /> : <Volume2 size={17} />}
          </button>
          <input
            type="range"
            min={0}
            max={1}
            step={0.02}
            value={muted ? 0 : volume}
            onChange={(e) => {
              setMuted(false)
              setVolume(parseFloat(e.target.value))
            }}
          />
        </div>
      </div>

      {queueOpen && !expandedOpen && playbackQueue.length > 0 && (
        <div className="queue-drawer">
          <div className="queue-drawer-header">
            <span>Up Next ({playbackQueue.length})</span>
            <button className="icon-btn" onClick={() => setQueueOpen(false)} title="Close Queue">
              <X size={15} />
            </button>
          </div>
          <div className="queue-drawer-list">
            {playbackQueue.map((item, idx) => {
              const isCurrent = idx === queueIndex
              return (
                <div
                  key={`${item.id}-${idx}`}
                  className={`queue-drawer-item ${isCurrent ? 'active' : ''}`}
                  onClick={() => jumpToQueueIndex(idx)}
                >
                  <div className="queue-drawer-info">
                    <div className="queue-drawer-title">{item.title}</div>
                    <div className="queue-drawer-sub">{item.artist}</div>
                  </div>
                  {!isCurrent && (
                    <button
                      className="icon-btn"
                      title="Remove from queue"
                      onClick={(e) => {
                        e.stopPropagation()
                        removeFromQueue(idx)
                      }}
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>
              )
            })}
          </div>
        </div>
      )}

      {expandedOpen && currentTrack && (
        <div className="now-playing-overlay">
          <div className="now-playing-topbar">
            <div className="filter-pills">
              <button
                className={`pill ${expandedView === 'art' ? 'active' : ''}`}
                onClick={() => setExpandedView('art')}
              >
                <ImageIcon size={14} /> Song Art
              </button>
              <button
                className={`pill ${expandedView === 'visualizer' ? 'active' : ''}`}
                onClick={() => setExpandedView('visualizer')}
              >
                <AudioWaveform size={14} /> Visualizer
              </button>
              <button
                className={`pill ${expandedView === 'lyrics' ? 'active' : ''}`}
                onClick={() => setExpandedView('lyrics')}
              >
                <FileText size={14} /> Lyrics
              </button>
            </div>

            <button
              className="btn btn-ghost btn-sm"
              onClick={() => setExpandedOpen(false)}
              title="Minimize Now Playing"
            >
              <Minimize2 size={15} /> Minimize
            </button>
          </div>

          <div className="now-playing-body">
            <div className="now-playing-stage">
              {expandedView === 'art' && (
                <div className="now-playing-art-view">
                  <div className="now-playing-artwork">
                    {currentTrack.thumbnailUrl ? (
                      <img src={currentTrack.thumbnailUrl} alt={currentTrack.title} />
                    ) : (
                      <Disc3 size={72} className="muted-icon" />
                    )}
                  </div>
                  <div className="now-playing-caption">
                    <h2>{currentTrack.title}</h2>
                    <p>
                      {currentTrack.artist}
                      {currentTrack.album ? ` · ${currentTrack.album}` : ''}
                    </p>
                  </div>
                </div>
              )}

              {expandedView === 'visualizer' && (
                <div className="now-playing-visualizer-view">
                  <div className="filter-pills">
                    {(
                      [
                        { id: 'bars', label: 'Bars & Peaks' },
                        { id: 'scope', label: 'Scope' },
                        { id: 'alchemy', label: 'Alchemy' },
                        { id: 'battery', label: 'Battery' }
                      ] as Array<{ id: VisualizerMode; label: string }>
                    ).map((m) => (
                      <button
                        key={m.id}
                        className={`pill ${visualizerMode === m.id ? 'active' : ''}`}
                        onClick={() => setVisualizerMode(m.id)}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>
                  <canvas
                    ref={canvasRef}
                    width={640}
                    height={260}
                    className="visualizer-canvas"
                  />
                  <div className="now-playing-caption">
                    <h2>{currentTrack.title}</h2>
                    <p>
                      {currentTrack.artist}
                      {currentTrack.album ? ` · ${currentTrack.album}` : ''}
                    </p>
                  </div>
                </div>
              )}

              {expandedView === 'lyrics' && (
                <div className="now-playing-lyrics-view">
                  {lyricsLoading ? (
                    <div className="lyrics-empty">
                      <Loader2 size={22} className="spin" />
                      <span>Searching for lyrics...</span>
                    </div>
                  ) : syncedLines.length > 0 ? (
                    <div className="lyrics-scroll">
                      {syncedLines.map((line, i) => {
                        const isActive = i === activeLyricIndex
                        return (
                          <div
                            key={`${line.timeSec}-${i}`}
                            ref={isActive ? activeLyricRef : undefined}
                            className={`lyric-line synced ${isActive ? 'active' : ''}`}
                            onClick={() => {
                              if (audioRef.current) {
                                audioRef.current.currentTime = line.timeSec
                                setCurrentTime(line.timeSec)
                              }
                            }}
                          >
                            {line.text}
                          </div>
                        )
                      })}
                    </div>
                  ) : lyricsData?.plainLyrics ? (
                    <div className="lyrics-scroll">
                      {lyricsData.plainLyrics.split(/\r?\n/).map((line, i) => (
                        <div key={i} className="lyric-line">
                          {line || '\u00A0'}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="lyrics-empty">
                      <FileText size={28} className="muted-icon" />
                      <span>No lyrics found for "{currentTrack.title}".</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <aside className="now-playing-queue">
              <div className="now-playing-queue-header">
                <span>Up Next ({playbackQueue.length})</span>
              </div>
              <div className="now-playing-queue-list">
                {playbackQueue.map((item, idx) => {
                  const isCurrent = idx === queueIndex
                  return (
                    <div
                      key={`${item.id}-${idx}`}
                      className={`queue-drawer-item ${isCurrent ? 'active' : ''}`}
                      onClick={() => jumpToQueueIndex(idx)}
                    >
                      <div className="queue-drawer-info">
                        <div className="queue-drawer-title">{item.title}</div>
                        <div className="queue-drawer-sub">{item.artist}</div>
                      </div>
                      {!isCurrent && (
                        <button
                          className="icon-btn"
                          title="Remove from queue"
                          onClick={(e) => {
                            e.stopPropagation()
                            removeFromQueue(idx)
                          }}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </aside>
          </div>
        </div>
      )}
    </footer>
  )
}
