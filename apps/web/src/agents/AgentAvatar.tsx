import { memo, useEffect, useId, useRef, type RefObject } from 'react'
import { captureStill, defineGlyph, motionAllowed } from '@latch-code/ui'
import type { AgentAvatar as Avatar } from '@latch-code/protocol'
import {
  avatarName,
  avatarTier,
  BRACKET_PATHS,
  BRACKET_STROKE,
  EYE_X,
  eyeShape,
  UNKNOWN_AVATAR,
  PROP_ALERT,
  PROP_ASK,
  PROP_CURSOR,
  PROP_SLEEP,
  type AvatarState,
  type EyeShape,
} from './avatarFace.ts'
import { COMPILED_MATRIX_ICONS, MATRIX_EYE_R } from './avatarMatrix.ts'
import { useAvatarImage } from './avatarImage.ts'
import { avatarScheduler, type MotionPart, type MotionTarget } from './avatarMotion.ts'

function Eye({ shape }: { shape: EyeShape }) {
  if (shape.kind === 'circle') return <circle cx={shape.cx} cy={shape.cy} r={shape.r} className="agent-avatar-fill" />
  if (shape.kind === 'ellipse') return <ellipse cx={shape.cx} cy={shape.cy} rx={shape.rx} ry={shape.ry} className="agent-avatar-fill" />
  return <path d={shape.d} strokeWidth={shape.width} className="agent-avatar-line" />
}

function targetOf(svg: SVGSVGElement): MotionTarget {
  return {
    play(part: MotionPart, keyframes: Keyframe[], duration: number) {
      // The scheduler already stands still then; a face is never moved past the person's choice by a late call.
      if (!motionAllowed() || captureStill()) return
      for (const element of svg.querySelectorAll(`[data-part='${part}']`))
        if (typeof element.animate === 'function') element.animate(keyframes, { duration, easing: 'ease-in-out' })
      // Playful cartoon head-tilt & celebratory jelly-hop for expressive dot-matrix icons (zero extra timers).
      if (svg.hasAttribute('data-matrix')) {
        const tilt = svg.querySelector(`[data-part='tilt']`)
        if (tilt && typeof tilt.animate === 'function') {
          if (part === 'happy') {
            tilt.animate(
              [
                { transform: 'scale(1, 1) translateY(0)' },
                { transform: 'scale(1.07, 0.93) translateY(0.6px)', offset: 0.25 },
                { transform: 'scale(0.96, 1.05) translateY(-1.2px)', offset: 0.6 },
                { transform: 'scale(1, 1) translateY(0)' },
              ],
              { duration: 520, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
            )
          } else if (part === 'eyes') {
            const away = typeof keyframes[1]?.transform === 'string' ? keyframes[1].transform : ''
            const dir = away.includes('-') ? -1 : 1
            tilt.animate(
              [
                { transform: 'rotate(0deg) translateY(0)' },
                { transform: `rotate(${dir * 3.2}deg) translateY(-0.6px)`, offset: 0.25 },
                { transform: `rotate(${dir * 3.2}deg) translateY(-0.6px)`, offset: 0.8 },
                { transform: 'rotate(0deg) translateY(0)' },
              ],
              { duration, easing: 'ease-in-out' },
            )
          }
        }
      }
    },
    setMoving(moving: boolean) {
      if (moving) svg.setAttribute('data-moving', '')
      else svg.removeAttribute('data-moving')
    },
    setLooping(looping: boolean) {
      if (looping) svg.setAttribute('data-looping', '')
      else svg.removeAttribute('data-looping')
    },
    setPhase(seconds: number) {
      svg.style.setProperty('--avatar-phase', `${seconds}s`)
    },
  }
}

/** Joins the page's one scheduler while mounted; a run that ends in the open page gets one squint. */
function useAvatarMotion(ref: RefObject<SVGSVGElement | null>, size: number, state: AvatarState, still: boolean) {
  const tier = still ? 'still' : avatarTier(size)
  const handle = useRef<ReturnType<ReturnType<typeof avatarScheduler>['add']>>(undefined)
  const last = useRef(state)
  useEffect(() => {
    const svg = ref.current
    if (!svg || tier === 'still') return undefined
    const added = avatarScheduler().add(svg, targetOf(svg), tier, last.current)
    handle.current = added
    return () => {
      added.remove()
      handle.current = undefined
    }
  }, [ref, tier])
  useEffect(() => {
    const previous = last.current
    last.current = state
    if (previous === state) return
    handle.current?.setState(state)
    if (previous === 'running' && state === 'idle') handle.current?.celebrate()
  }, [state])
}

export interface AgentAvatarProps {
  avatar: Avatar | 'unknown'
  size: number
  state?: AvatarState
  /** False only where the face stands for itself, such as a choice in the picker. */
  decorative?: boolean
  /** Never moves: a choice among many, which should not all blink at once. */
  still?: boolean
  /** Draw the icon cropped tightly without its rounded plate (for tinted inline chips). */
  bare?: boolean
  className?: string
}

function sameAvatar(a: Avatar | 'unknown', b: Avatar | 'unknown'): boolean {
  if (a === b) return true
  if (a === 'unknown' || b === 'unknown' || a.kind !== b.kind) return false
  if (a.hue !== b.hue || a.bracket !== b.bracket || a.eyes !== b.eyes) return false
  if (a.kind === 'matrix' && b.kind === 'matrix') return a.icon === b.icon && (a.tone ?? 'spark') === (b.tone ?? 'spark')
  if (a.kind === 'image' && b.kind === 'image') return a.image === b.image && a.icon === b.icon && a.tone === b.tone
  return true
}

function propsEqual(prev: AgentAvatarProps, next: AgentAvatarProps): boolean {
  return (
    prev.size === next.size
    && (prev.state ?? 'idle') === (next.state ?? 'idle')
    && (prev.decorative ?? true) === (next.decorative ?? true)
    && (prev.still ?? false) === (next.still ?? false)
    && (prev.bare ?? false) === (next.bare ?? false)
    && prev.className === next.className
    && sameAvatar(prev.avatar, next.avatar)
  )
}

/**
 * An Agent's avatar:
 * - `kind: 'face'`: classic pair of brackets around two eyes on a soft plate.
 * - `kind: 'matrix'`: 7x7 precision dot-matrix companion compiled into single-path SVG layers (zero per-dot DOM bloat,
 *   zero React re-renders during animation), driven by the page's single `AvatarScheduler`.
 * - `kind: 'image'`: the Host-verified picture on the same plate, falling back to its vector icon until loaded.
 */
export const AgentAvatar = memo(function AgentAvatar({
  avatar,
  size,
  state = 'idle',
  decorative = true,
  still = false,
  bare = false,
  className,
}: AgentAvatarProps) {
  const ref = useRef<SVGSVGElement>(null)
  useAvatarMotion(ref, size, state, still)
  const face = avatar === 'unknown' ? UNKNOWN_AVATAR : avatar
  const picture = useAvatarImage(avatar !== 'unknown' && avatar.kind === 'image' ? avatar.image : undefined)
  const clip = useId()
  const tier = avatarTier(size)
  const isMatrix = !picture && avatar !== 'unknown' && avatar.kind === 'matrix'
  const matrix = isMatrix ? (COMPILED_MATRIX_ICONS[avatar.icon] ?? COMPILED_MATRIX_ICONS.cat) : undefined
  const matrixTone = isMatrix ? (avatar.tone ?? 'spark') : undefined
  const croppedFace = bare && !picture
  const props = tier === 'full' && !croppedFace
  const resting = state === 'resting'
  const hasAltRunning = Boolean(matrix?.alt && state === 'running' && tier === 'full' && !still)
  const viewBox = croppedFace ? (isMatrix ? '5.5 5.5 29 29' : '8 8.5 24 24') : '0 0 40 40'

  return (
    <svg
      ref={ref}
      className={className ? `agent-avatar ${className}` : 'agent-avatar'}
      width={size}
      height={size}
      viewBox={viewBox}
      data-hue={face.hue}
      data-state={state}
      data-tier={tier}
      data-picture={picture ? '' : undefined}
      data-matrix={matrix ? matrix.id : undefined}
      data-matrix-tone={matrixTone}
      data-bare={bare ? '' : undefined}
      focusable="false"
      {...(decorative || avatar === 'unknown' ? { 'aria-hidden': true } : { role: 'img', 'aria-label': avatarName(avatar) })}>
      {!croppedFace && (
        <rect
          className={matrix ? 'agent-avatar-plate agent-matrix-plate' : 'agent-avatar-plate'}
          x={matrix ? '0.5' : undefined}
          y={matrix ? '0.5' : undefined}
          width={matrix ? '39' : '40'}
          height={matrix ? '39' : '40'}
          rx="13"
        />
      )}
      {picture && (
        <>
          <clipPath id={clip}>
            <rect width="40" height="40" rx="13" />
          </clipPath>
          <image href={picture} width="40" height="40" preserveAspectRatio="xMidYMid slice" clipPath={`url(#${clip})`} />
        </>
      )}

      {matrix ? (
        <g className="agent-matrix-stage" data-part={matrix.expressive ? 'tilt' : undefined}>
          {/* Primary pose: 4-layer depth-shaded pillow dots + seamless eye halo + live blinking/glancing eyes */}
          <g className={hasAltRunning ? 'agent-matrix-pose-a' : undefined}>
            {matrix.bodyPath && <path d={matrix.bodyPath} className="agent-matrix-body" />}
            {matrix.shadePath && <path d={matrix.shadePath} className="agent-matrix-shade" />}
            {matrix.cheekPath && <path d={matrix.cheekPath} className="agent-matrix-cheek" />}
            {matrix.haloPath && <path d={matrix.haloPath} className="agent-matrix-halo" />}
            {matrix.accentPath && <path d={matrix.accentPath} className="agent-matrix-spark" />}
            {matrix.eyes.length > 0 && (
              <g className={matrix.expressive ? 'agent-avatar-gaze' : undefined}>
                <g data-part={matrix.expressive ? 'eyes' : undefined}>
                  <g className="agent-avatar-base" data-part="base" opacity={resting ? 0 : undefined}>
                    {matrix.eyes.map((pt, index) => (
                      <g key={index} data-part="eye" className="agent-avatar-eye">
                        <circle cx={pt.cx} cy={pt.cy} r={MATRIX_EYE_R} className="agent-matrix-spark" />
                      </g>
                    ))}
                  </g>
                  {props && matrix.happyPath && (
                    <g data-part="happy" opacity="0">
                      <path d={matrix.happyPath} strokeWidth="1.6" className="agent-matrix-spark-line" />
                    </g>
                  )}
                  {resting && matrix.shutPath && (
                    <g>
                      <path d={matrix.shutPath} strokeWidth="1.5" className="agent-matrix-spark-line" />
                    </g>
                  )}
                </g>
              </g>
            )}
          </g>
          {/* Optional 2nd pose crossfaded via GPU CSS steps(1) while running + looping */}
          {hasAltRunning && matrix.alt && (
            <g className="agent-matrix-pose-b" aria-hidden="true">
              {matrix.alt.bodyPath && <path d={matrix.alt.bodyPath} className="agent-matrix-body" />}
              {matrix.alt.shadePath && <path d={matrix.alt.shadePath} className="agent-matrix-shade" />}
              {matrix.alt.cheekPath && <path d={matrix.alt.cheekPath} className="agent-matrix-cheek" />}
              {matrix.alt.haloPath && <path d={matrix.alt.haloPath} className="agent-matrix-halo" />}
              {matrix.alt.sparkPath && <path d={matrix.alt.sparkPath} className="agent-matrix-spark" />}
            </g>
          )}
        </g>
      ) : (
        <>
          {!picture
            && BRACKET_PATHS[face.bracket].map(d => <path key={d} d={d} strokeWidth={BRACKET_STROKE} className="agent-avatar-line" />)}
          <g className="agent-avatar-gaze" display={picture ? 'none' : undefined}>
            <g data-part="eyes">
              <g className="agent-avatar-base" data-part="base" opacity={resting ? 0 : undefined}>
                {EYE_X.map(x => (
                  <g key={x} data-part="eye" className="agent-avatar-eye">
                    <Eye shape={eyeShape(face.eyes, x)} />
                  </g>
                ))}
              </g>
              {props && (
                <g data-part="happy" opacity="0">
                  {EYE_X.map(x => (
                    <Eye key={x} shape={eyeShape('happy', x)} />
                  ))}
                </g>
              )}
              {resting && (
                <g>
                  {EYE_X.map(x => (
                    <Eye key={x} shape={eyeShape('shut', x)} />
                  ))}
                </g>
              )}
            </g>
          </g>
        </>
      )}

      {props && state === 'running' && <rect className="agent-avatar-cursor agent-avatar-fill" {...PROP_CURSOR} />}
      {props && state === 'waiting' && (
        <g className="agent-avatar-prop" data-part="ask" data-tone="waiting">
          <path d={PROP_ASK.d} strokeWidth="1.5" />
          <circle cx={PROP_ASK.dot.cx} cy={PROP_ASK.dot.cy} r="0.95" />
        </g>
      )}
      {props && state === 'failed' && (
        <g className="agent-avatar-prop" data-tone="failed">
          <path d={PROP_ALERT.d} strokeWidth="1.7" />
          <circle cx={PROP_ALERT.dot.cx} cy={PROP_ALERT.dot.cy} r="1" />
        </g>
      )}
      {props && resting && <path className="agent-avatar-sleep agent-avatar-line" d={PROP_SLEEP} strokeWidth="1.3" />}
    </svg>
  )
}, propsEqual)

/** The face's dot eyes at the mark's size: a touch smaller, so the braces do not crowd them. */
const MARK_EYE = 1.3
/** The face is cropped out of its 40 grid: this corner becomes the glyph's origin, and 24 units of the face fill its 16. */
const MARK_ORIGIN = { x: 8, y: 8.5 }
const MARK_SCALE = 16 / 24
const round2 = (value: number) => Math.round(value * 100) / 100
/** A path of the face moved onto the glyph's grid; its numbers are all absolute x, y pairs. */
const cropped = (d: string) => {
  let index = 0
  return d.replace(/-?\d+(?:\.\d+)?/gu, number => {
    const value = (Number(number) - (index++ % 2 === 0 ? MARK_ORIGIN.x : MARK_ORIGIN.y)) * MARK_SCALE
    return String(round2(value))
  })
}

/**
 * The 我的 Agent entry as an icon, wherever it is drawn (the switch, the shut sidebar's title row, the palette, a phone's
 * tab bar, a subagent's row): the face of the Agents, curly braces around dot eyes (`{··}`), cropped to the face and in
 * one colour. It is a Latch glyph, so it takes the sizes, the line and the solid variant (a heavier line) of the rest of
 * the set; the braces' tips are rounded where they turn, as on the face.
 */
export const AgentsGlyph = defineGlyph(
  'agents',
  <>
    {BRACKET_PATHS.curly.map(d => (
      <path key={d} d={cropped(d)} strokeLinejoin="round" />
    ))}
    {EYE_X.map(x => {
      const eye = eyeShape('dot', x)
      const [cx, cy] = eye.kind === 'circle' ? [eye.cx, eye.cy] : [x, 21.2]
      return (
        <circle
          key={x}
          cx={round2((cx - MARK_ORIGIN.x) * MARK_SCALE)}
          cy={round2((cy - MARK_ORIGIN.y) * MARK_SCALE)}
          r={MARK_EYE}
          fill="currentColor"
          stroke="none"
        />
      )
    })}
  </>,
)
