import type { ReactNode } from 'react'
import type { SimulatorLiveDescription } from '@latch-code/protocol'
import type { deviceLayout } from './zoom.ts'

type Layout = ReturnType<typeof deviceLayout>

/** A portrait body turned under the upright picture. Only the inner display receives gestures. */
export function DeviceFrame({
  layout,
  orientation,
  children,
}: {
  layout: Layout
  orientation: SimulatorLiveDescription['orientation'] | undefined
  children: ReactNode
}) {
  const { size, shell, classic, insetX, insetY, radius } = layout
  const width = size.width + insetX * 2
  const height = size.height + insetY * 2
  const w = Math.min(width, height)
  const h = Math.max(width, height)
  const tablet = shell === 'iPad'
  const corner = classic ? w * 0.13 : radius + Math.min(insetX, insetY)
  const angle = width > height ? (orientation === 4 ? -90 : 90) : orientation === 2 ? 180 : 0
  const rim = w * (tablet ? 0.006 : 0.009)
  const key = w * 0.011

  return (
    <div className="sim-device" data-family={shell} style={{ width, height, borderRadius: corner }}>
      {shell && w > 0 && (
        <svg
          className="sim-case"
          aria-hidden="true"
          width={w}
          height={h}
          style={{ transform: `translate(-50%, -50%) rotate(${angle}deg)` }}>
          <g className="sim-case-keys" strokeWidth={rim / 3}>
            {tablet ? (
              <>
                <rect x={w * 0.86} y={-key} width={w * 0.073} height={2 * key} rx={key / 3} />
                <rect x={w - key} y={h * 0.07} width={2 * key} height={h * 0.04} rx={key / 3} />
                <rect x={w - key} y={h * 0.119} width={2 * key} height={h * 0.04} rx={key / 3} />
              </>
            ) : (
              <>
                <rect x={w - key} y={h * 0.295} width={2 * key} height={h * 0.115} rx={key / 2} />
                <rect x={-key} y={h * 0.173} width={2 * key} height={h * 0.04} rx={key / 2} />
                <rect x={-key} y={h * 0.253} width={2 * key} height={h * 0.075} rx={key / 2} />
                <rect x={-key} y={h * 0.347} width={2 * key} height={h * 0.075} rx={key / 2} />
              </>
            )}
          </g>
          <rect className="sim-case-rim" width={w} height={h} rx={corner} strokeWidth={rim * 0.45} />
          <rect
            className="sim-case-glass"
            x={rim * 1.5}
            y={rim * 1.5}
            width={w - 3 * rim}
            height={h - 3 * rim}
            rx={corner - rim * 1.5}
            strokeWidth={rim}
          />
          {classic && (
            <>
              <circle className="sim-case-glass" cx={w / 2} cy={h - w * 0.076} r={w * 0.053} strokeWidth={rim / 2} />
              <rect className="sim-speaker" x={w * 0.425} y={w * 0.07} width={w * 0.15} height={rim} rx={rim / 2} />
            </>
          )}
        </svg>
      )}
      <div className="sim-display" style={{ ...size, borderRadius: radius }}>
        {children}
      </div>
    </div>
  )
}
