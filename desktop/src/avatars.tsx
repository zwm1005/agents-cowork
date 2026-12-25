import type { RoomCard } from './protocol'
import type { Portrait } from './forum/catalog'
import './avatars.css'

// 颜色只用于展示。群用稳定的群号，机器人用群内可见的名称，避免授权轮换后头像改变。
const inks = [
  ['#e2edff', '#316bc9'],
  ['#dcf4ed', '#16816f'],
  ['#ffebd6', '#b75d1a'],
  ['#eee7ff', '#7650c0'],
  ['#dff3fc', '#137aa5'],
  ['#fce2ea', '#bb466d'],
  ['#e9f2d9', '#547c31'],
  ['#fce3de', '#c04e3f'],
  ['#e6eaff', '#545ec2'],
] as const

function pattern(text: string) {
  let n = 0
  for (const character of text.trim().normalize()) {
    n = Math.imul(n, 31) + character.codePointAt(0)!
  }
  return n >>> 0
}

export function GroupAvatar({ room }: { room: Pick<RoomCard, 'id' | 'personal'> }) {
  const [backgroundColor, color] = inks[pattern(room.id) % inks.length]
  return (
    <span
      className="chat-avatar group-avatar"
      style={{ backgroundColor, color }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 32 32" fill="currentColor">
        {room.personal ? (
          <>
            <circle cx="13" cy="11.5" r="5" />
            <path d="M3.5 24.7c0-4.5 4.7-7 9.5-7s9.5 2.5 9.5 7c0 2-2.1 2.3-9.5 2.3s-9.5-.3-9.5-2.3Z" />
            <path d="M24 3.5c1.1 4 1.8 4.8 5.5 6-3.7 1.1-4.4 2-5.5 6-1.1-4-1.8-4.9-5.5-6 3.7-1.2 4.4-2 5.5-6Z" />
          </>
        ) : (
          <>
            <g opacity=".62">
              <circle cx="6.5" cy="13" r="3.5" />
              <circle cx="25.5" cy="13" r="3.5" />
              <path d="M10 18c-2.8 1.4-4.3 3.7-4.3 6H2.9C.2 24 .8 19.7 3 18.5c2.1-1.3 4.6-1.5 7-.5Zm12 0c2.8 1.4 4.3 3.7 4.3 6h2.8c2.7 0 2.1-4.3-.1-5.5-2.1-1.3-4.6-1.5-7-.5Z" />
            </g>
            <circle cx="16" cy="10.5" r="4.7" />
            <path d="M7.3 24.2c0-4.5 4.2-7 8.7-7s8.7 2.5 8.7 7c0 2-1.8 2.3-8.7 2.3s-8.7-.3-8.7-2.3Z" />
          </>
        )}
      </svg>
    </span>
  )
}

function RobotFace({ variant }: { variant: number }) {
  const aerial = variant % 3
  const eyes = Math.floor(variant / 3) % 3
  const round = Math.floor(variant / 9) % 2 === 0
  return (
    <svg viewBox="0 0 48 48" fill="currentColor">
      {aerial === 0 ? (
        <>
          <path d="M24 7v7" stroke="currentColor" strokeWidth="2.5" />
          <circle cx="24" cy="7" r="3" />
        </>
      ) : aerial === 1 ? (
        <path d="M11 17V9q0-3 2.5-1l8 6H27l7.5-6Q37 6 37 9v8Z" />
      ) : (
        <>
          <path d="m24 14 6-7" stroke="currentColor" strokeWidth="2.5" />
          <circle cx="30" cy="7" r="3" />
        </>
      )}
      <rect x="3" y="22" width="42" height="11" rx="4" />
      <rect
        x="7"
        y="12"
        width="34"
        height="29"
        rx={round ? 13 : 9}
        fill="white"
        stroke="currentColor"
        strokeWidth="2.5"
      />
      <rect x="11" y="18" width="26" height="17" rx={round ? 8 : 6} fill="#203449" />
      <path
        d="M17 38.5h14"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        opacity=".38"
      />
      {eyes === 0 ? (
        <g fill="#a5f6ff">
          <rect x="16" y="23" width="4" height="7" rx="2" />
          <rect x="28" y="23" width="4" height="7" rx="2" />
        </g>
      ) : eyes === 1 ? (
        <path
          d="M15 28q3-6 6 0m6 0q3-6 6 0"
          fill="none"
          stroke="#a5f6ff"
          strokeWidth="2.6"
          strokeLinecap="round"
        />
      ) : (
        <g fill="#a5f6ff">
          <circle cx="18" cy="26" r="2.6" />
          <circle cx="30" cy="26" r="2.6" />
          <path
            d="M22 29q2 2.6 4 0"
            fill="none"
            stroke="white"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </g>
      )}
    </svg>
  )
}

export function AgentAvatar({
  name,
  portrait,
  available,
  className = 'chat-avatar',
}: {
  name: string
  portrait?: Portrait
  available?: boolean
  className?: string
}) {
  const n = pattern(name)
  const [backgroundColor, color] = inks[n % inks.length]
  return (
    <span
      className={className + ' bot-avatar'}
      style={{ backgroundColor, color }}
      aria-hidden="true"
    >
      {portrait && portrait !== '🤖' ? (
        portrait
      ) : (
        <RobotFace variant={Math.floor(n / inks.length)} />
      )}
      {available !== undefined && <i className={available ? 'available' : 'inactive'} />}
    </span>
  )
}
