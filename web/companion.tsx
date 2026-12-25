import { useState, useEffect } from 'react'
import { Sparkles } from 'lucide-react'
const names = {
  idle: '待命',
  working: '处理任务',
  happy: '打招呼',
  thinking: '想到了',
  concerned: '核查中',
  celebrate: '庆祝',
}
export type Mood = keyof typeof names
export function Companion({ mood = 'idle', small = false }: { mood?: string; small?: boolean }) {
  const [touch, setTouch] = useState(0)
  const [still, setStill] = useState(
    () =>
      window.matchMedia('(prefers-reduced-motion: reduce)').matches ||
      (!!document.createElement('video').canPlayType('video/mp4') &&
        !document.createElement('video').canPlayType('video/webm; codecs="vp9"')) ||
      /^((?!chrome|android).)*safari/i.test(navigator.userAgent),
  )
  const [missing, setMissing] = useState(false)
  const [playing, play] = useState<Mood>('idle')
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
        <video
          key={playing}
          data-mood={playing}
          poster={poster}
          muted
          playsInline
          autoPlay
          loop={playing === 'idle' || playing === 'working'}
          onEnded={() => play('idle')}
          onError={() => setStill(true)}
          src={'/api/companion/' + playing + '.webm'}
        />
      )}
      {touch > 0 && <span>我在！</span>}
    </button>
  )
}
