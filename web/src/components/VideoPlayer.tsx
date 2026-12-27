import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BeButton, BeLink, BeRangeInput } from '@/components/beui';

function formatVideoTime(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0:00';
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function PlayGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8.2 5.4v13.2c0 .7.8 1.1 1.4.7l10-6.6c.5-.3.5-1.1 0-1.4l-10-6.6c-.6-.4-1.4 0-1.4.7Z" fill="currentColor" />
    </svg>
  );
}

function PauseGlyph({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x="6.5" y="5" width="3.8" height="14" rx="1" fill="currentColor" />
      <rect x="13.7" y="5" width="3.8" height="14" rx="1" fill="currentColor" />
    </svg>
  );
}

function ReplayGlyph({ size = 24 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5a7 7 0 1 1-6.3 4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
      <path d="M5.5 3.5v5.6h5.6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function VolumeGlyph({ muted }: { muted: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M4 9.5v5h3.4l4.4 3.6V5.9L7.4 9.5H4Z" fill="currentColor" />
      {muted ? (
        <path d="m16 9.5 4.5 4.5M20.5 9.5 16 14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      ) : (
        <>
          <path d="M15.2 9a4.4 4.4 0 0 1 0 6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M17.8 6.7a7.6 7.6 0 0 1 0 10.6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </>
      )}
    </svg>
  );
}

function FullscreenGlyph({ active }: { active: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      {active ? (
        <>
          <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </>
      ) : (
        <>
          <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        </>
      )}
    </svg>
  );
}

interface VideoPlayerProps {
  src: string;
  poster?: string;
  className?: string;
  ariaLabel?: string;
  /** 自定义失败态；未提供时显示默认“[视频] 点击打开”。 */
  fallback?: ReactNode;
}

/** 仿微信视频消息：无原生 controls，圆角缩略图 + 居中播放 + 悬停显示自定义控制条。 */
export function VideoPlayer({ src, poster, className, ariaLabel = '视频消息', fallback }: VideoPlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(false);
  const [ended, setEnded] = useState(false);
  const [muted, setMuted] = useState(false);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const onFullscreenChange = () => setFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  if (failed) {
    if (fallback !== undefined) return <>{fallback}</>;
    return (
      <div className="wb-media-fallback">
        <BeLink href={src} target="_blank" rel="noopener noreferrer">[视频] 点击打开</BeLink>
      </div>
    );
  }

  const toggle = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      if (video.ended || (duration > 0 && video.currentTime >= duration)) {
        video.currentTime = 0;
        setCurrentTime(0);
        setEnded(false);
      }
      void video.play().catch(() => setFailed(true));
    } else {
      video.pause();
    }
  };

  const seek = (value: number) => {
    const video = videoRef.current;
    if (!video) return;
    const next = Math.max(0, Math.min(value, duration || 0));
    video.currentTime = next;
    setCurrentTime(next);
    if (ended && next < duration) setEnded(false);
  };

  const toggleMute = () => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  };

  const toggleFullscreen = () => {
    const container = containerRef.current;
    if (!container) return;
    if (document.fullscreenElement) {
      void document.exitFullscreen?.();
    } else {
      void container.requestFullscreen?.().catch(() => undefined);
    }
  };

  const progress = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;
  const timeLabel = duration > 0 ? `${formatVideoTime(currentTime)} / ${formatVideoTime(duration)}` : '0:00 / 0:00';

  return (
    <div
      ref={containerRef}
      className={`wb-video-player ${playing ? 'is-playing' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={ariaLabel}
      onClick={(event) => event.stopPropagation()}
    >
      <video
        ref={videoRef}
        className="wb-video-el"
        src={src}
        poster={poster}
        playsInline
        preload="metadata"
        onClick={toggle}
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          const nextDuration = Number.isFinite(video.duration) ? video.duration : 0;
          setDuration(nextDuration);
          // 取一个很靠前的时间点作为封面，避免未播放时只显示黑底
          if (nextDuration > 0 && video.currentTime === 0) {
            try {
              video.currentTime = Math.min(0.1, nextDuration / 10);
            } catch {
              // 某些浏览器在 metadata 阶段不允许 seek，忽略
            }
          }
        }}
        onDurationChange={(event) => {
          const nextDuration = Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : 0;
          setDuration(nextDuration);
        }}
        onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
        onPlay={() => {
          setPlaying(true);
          setEnded(false);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => {
          setPlaying(false);
          setEnded(true);
        }}
        onVolumeChange={(event) => setMuted(event.currentTarget.muted)}
        onError={() => setFailed(true)}
      />

      {!playing ? (
        <BeButton
          type="text"
          className="wb-video-center"
          aria-label={ended ? '重新播放视频' : '播放视频'}
          onClick={toggle}
        >
          {ended ? <ReplayGlyph /> : <PlayGlyph size={24} />}
        </BeButton>
      ) : null}

      {!playing && duration > 0 ? <span className="wb-video-duration">{formatVideoTime(duration)}</span> : null}

      <div className="wb-video-controls">
        <BeRangeInput
          type="range"
          className="wb-video-range"
          min={0}
          max={duration || 0}
          step={0.01}
          value={Math.min(currentTime, duration || 0)}
          onChange={(event) => seek(Number(event.target.value))}
          aria-label="播放进度"
          style={{
            background: `linear-gradient(to right, #ffffff 0%, #ffffff ${progress}%, rgba(255,255,255,0.32) ${progress}%, rgba(255,255,255,0.32) 100%)`,
          }}
        />
        <div className="wb-video-control-row">
          <BeButton type="text" className="wb-video-btn" aria-label={playing ? '暂停' : '播放'} onClick={toggle}>
            {playing ? <PauseGlyph /> : <PlayGlyph />}
          </BeButton>
          <span className="wb-video-time">{timeLabel}</span>
          <span className="wb-video-spacer" />
          <BeButton type="text" className="wb-video-btn" aria-label={muted ? '取消静音' : '静音'} onClick={toggleMute}>
            <VolumeGlyph muted={muted} />
          </BeButton>
          <BeButton type="text" className="wb-video-btn" aria-label={fullscreen ? '退出全屏' : '全屏'} onClick={toggleFullscreen}>
            <FullscreenGlyph active={fullscreen} />
          </BeButton>
        </div>
      </div>
    </div>
  );
}
