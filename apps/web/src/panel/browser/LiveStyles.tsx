import { useState } from 'react'
import { SlidersHorizontal, RotateCcw } from 'lucide-react'
import { Icon, IconButton } from '@latch-code/ui'
import type { BrowserStylePatch, BrowserStyleProperty, BrowserTarget, BrowserStyleChange } from '../../core/shell.ts'
import { defineCopy } from '../../core/i18n.ts'
import { formatCssColor } from './model.ts'

const COPY = defineCopy(
  {
    preview: '预览样式',
    reset: '还原样式',
    properties: { 'font-size': '字号', color: '文字颜色', 'border-radius': '圆角', padding: '内边距', gap: '间距' },
  },
  {
    preview: 'Preview styles',
    reset: 'Reset styles',
    properties: { 'font-size': 'Font size', color: 'Text color', 'border-radius': 'Radius', padding: 'Padding', gap: 'Gap' },
  },
)

const fields = ['font-size', 'color', 'border-radius', 'padding', 'gap'] as const
const name: Record<BrowserStyleProperty, string> = {
  'font-size': 'fontSize',
  color: 'color',
  'border-radius': 'borderRadius',
  padding: 'padding',
  gap: 'gap',
}

export function LiveStyles({
  target,
  changes,
  onChange,
}: {
  target: BrowserTarget
  changes: BrowserStyleChange[] | undefined
  onChange: (patch: BrowserStylePatch) => void
}) {
  const [patch, setPatch] = useState<BrowserStylePatch>(() => Object.fromEntries((changes ?? []).map(item => [item.property, item.value])))
  const update = (next: BrowserStylePatch) => {
    setPatch(next)
    // An unfinished number in one field should never block a valid change in another.
    const valid = Object.fromEntries(
      Object.entries(next).filter(([key, value]) => {
        if (key === 'color') return /^#[\da-f]{6}$/iu.test(value)
        const pixels = Number(value.slice(0, -2))
        return Number.isInteger(pixels) && pixels >= (key === 'font-size' ? 6 : 0) && pixels <= 128
      }),
    )
    onChange(valid)
  }
  return (
    <details className="browser-live-styles">
      <summary className="browser-live-summary">
        <Icon icon={SlidersHorizontal} size={12} />
        {COPY.preview}
        {changes?.length ? <span>{changes.length}</span> : null}
      </summary>
      <div className="browser-style-fields">
        {fields.map(key => {
          const color = key === 'color'
          const raw = target.styles?.[name[key]] ?? ''
          const previous = color ? formatCssColor(raw) : String(Number.parseInt(raw, 10) || 0)
          const value = patch[key]
          return (
            <label key={key}>
              {COPY.properties[key]}
              <input
                type={color ? 'color' : 'number'}
                min={key === 'font-size' ? 6 : 0}
                max={128}
                step={1}
                onBlur={event => {
                  if (color || event.target.validity.valid) return
                  const next = { ...patch }
                  const applied = changes?.find(change => change.property === key)
                  if (applied) next[key] = applied.value
                  else delete next[key]
                  setPatch(next)
                }}
                value={color ? (value ?? (/^#[\da-f]{6}$/iu.test(previous) ? previous : '#222222')) : (value?.slice(0, -2) ?? '')}
                placeholder={previous}
                onChange={event => {
                  const text = event.target.value
                  const next = { ...patch }
                  if (!text) delete next[key]
                  else next[key] = color ? text : String(event.target.valueAsNumber) + 'px'
                  if (!color && text && !event.target.validity.valid) {
                    setPatch(next)
                    return
                  }
                  update(next)
                }}
              />
            </label>
          )
        })}
        <IconButton icon={RotateCcw} label={COPY.reset} size="xs" onClick={() => update({})} disabled={!Object.keys(patch).length} />
      </div>
      {changes?.map(item => (
        <div className="browser-style-change" key={item.property}>
          {COPY.properties[item.property]} · {item.previousValue} → {item.value}
        </div>
      ))}
    </details>
  )
}
