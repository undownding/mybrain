import { useState, useEffect, useRef } from 'react'
import { Sparkles } from 'lucide-react'
import './companion.css'

const names = {
  idle: '待命',
  working: '处理任务',
  happy: '打招呼',
  thinking: '想到了',
  concerned: '核查中',
  celebrate: '庆祝',
}
export type Mood = keyof typeof names

// Keep a single surface while switching clips. Downsample premultiplied
// pixels from the full frame, not the individual VP9 color and alpha planes.
function useFrames(mood: Mood, still: boolean) {
  const video = useRef<HTMLVideoElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const movie = video.current
    const surface = canvas.current
    if (still || !movie || !surface || !movie.requestVideoFrameCallback) return
    const out = surface.getContext('2d')
    const buffer = document.createElement('canvas')
    const source = buffer.getContext('2d')
    if (!source || !out) return
    let lastTime = Infinity
    let frameHandle = 0
    let transition = 0
    const draw: VideoFrameRequestCallback = (_, { mediaTime }) => {
      if (movie.readyState >= 2 && movie.videoWidth && surface.clientWidth) {
        if (buffer.width !== movie.videoWidth || buffer.height !== movie.videoHeight) {
          buffer.width = movie.videoWidth
          buffer.height = movie.videoHeight
          source.globalCompositeOperation = 'copy'
        }
        source.drawImage(movie, 0, 0)
        const side = Math.min(buffer.width, Math.round(surface.clientWidth * window.devicePixelRatio))
        let mix = mood === 'idle' ? 0.72 : 1
        if (surface.width !== side || surface.height !== side) {
          surface.width = surface.height = side
          out.imageSmoothingQuality = 'high'
          transition = 0
          mix = 1
        } else if (mediaTime < lastTime) {
          // A new expression or a loop. Ease in the first three frames.
          transition = 3
        }
        lastTime = mediaTime
        if (transition > 0) {
          mix = 1 / (1 + transition)
          transition--
        }
        out.globalAlpha = mix
        if (mix < 1) {
          // Crossfade premultiplied colors and alpha together. Source-over
          // would leave trails as the transparent silhouette moves.
          out.globalCompositeOperation = 'destination-out'
          out.fillRect(0, 0, side, side)
          out.globalCompositeOperation = 'lighter'
        } else {
          out.globalCompositeOperation = 'copy'
        }
        out.drawImage(buffer, 0, 0, side, side)
        if (surface.dataset.ready !== mood) surface.dataset.ready = mood
      }
      frameHandle = movie.requestVideoFrameCallback(draw)
    }
    frameHandle = movie.requestVideoFrameCallback(draw)
    return () => movie.cancelVideoFrameCallback(frameHandle)
  }, [mood, still])
  return { video, canvas }
}

export function Companion({ mood = 'idle', small = false }: { mood?: string; small?: boolean }) {
  const [touch, setTouch] = useState(0)
  const [reduce] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)'))
  const [reduced, setReduced] = useState(reduce.matches)
  useEffect(() => {
    const changed = () => setReduced(reduce.matches)
    reduce.addEventListener('change', changed)
    return () => reduce.removeEventListener('change', changed)
  }, [reduce])
  const [noVideo, setNoVideo] = useState(
    () =>
      (!!document.createElement('video').canPlayType('video/mp4') &&
        !document.createElement('video').canPlayType('video/webm; codecs="vp9"')) ||
      /^((?!chrome|android).)*safari/i.test(navigator.userAgent),
  )
  const still = reduced || noVideo
  const [missing, setMissing] = useState(false)
  const [playing, play] = useState<Mood>('idle')
  const { video, canvas } = useFrames(playing, still)
  useEffect(() => {
    play(touch ? 'happy' : Object.hasOwn(names, mood) ? (mood as Mood) : 'idle')
    if (touch) {
      const t = setTimeout(() => setTouch(0), 4000)
      return () => clearTimeout(t)
    }
  }, [mood, touch])
  const poster = '/api/companion/' + (still ? playing : 'idle') + '.png'
  return (
    <button
      type="button"
      className={'pet' + (small ? ' small' : '')}
      title={'白龙 · ' + names[playing]}
      aria-label={'向副官白龙打招呼，当前' + names[playing]}
      onClick={() => setTouch(Date.now())}
    >
      {missing ? (
        <Sparkles size={44} />
      ) : still ? (
        <img alt="白龙" src={poster} onError={() => setMissing(true)} />
      ) : (
        <>
          <canvas aria-hidden="true" ref={canvas} />
          <video
            ref={video}
            key={playing}
            data-mood={playing}
            poster={poster}
            muted
            playsInline
            autoPlay
            loop={playing === 'idle' || playing === 'working'}
            onEnded={() => play('idle')}
            onError={() => setNoVideo(true)}
            src={'/api/companion/' + playing + '.webm'}
          />
        </>
      )}
      {touch > 0 && <span>我在！</span>}
    </button>
  )
}
