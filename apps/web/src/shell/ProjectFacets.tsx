import { ChevronDown } from 'lucide-react'
import { Menu } from '@latch-code/ui'
import { defineCopy, formatNumber } from '../core/i18n.ts'

const COPY = defineCopy(
  {
    more: '更多',
    named: (facet: string) => `更多 · ${facet}`,
    counted: (facet: string, count: number) => `${facet} ${formatNumber(count)} 项`,
  },
  {
    more: 'More',
    named: (facet: string) => `More · ${facet}`,
    counted: (facet: string, count: number) => `${facet}: ${formatNumber(count)}`,
  },
)

interface FoldedFacet {
  id: string
  label: string
  /** What is ready there: a plain number, as it stood on the facet itself. */
  count?: number
  /** What waits for the person there, in words. */
  wait?: string | undefined
  onSelect: () => void
}

/**
 * 「更多」 at the end of the project's facets: the ones that are not asked for every day. While one of them is open the
 * control names it and looks chosen, but it opens a menu and is no toggle, so it is never `aria-pressed`. What is ready or
 * waits in any of them also shows here.
 */
export function MoreFacets({ facets, active }: { facets: readonly FoldedFacet[]; active: string }) {
  const open = facets.find(facet => facet.id === active)
  const count = facets.reduce((sum, facet) => sum + (facet.count ?? 0), 0)
  const waits = facets.some(facet => facet.wait)
  const words = facets.flatMap(facet => [
    ...(facet.count ? [COPY.counted(facet.label, facet.count)] : []),
    ...(facet.wait ? [facet.wait] : []),
  ])
  return (
    <Menu
      label={COPY.more}
      align="end"
      selection
      trigger={props => (
        <button type="button" {...props} data-active={open ? '' : undefined} aria-description={words.join(' · ') || undefined}>
          {open ? COPY.named(open.label) : COPY.more}
          {count > 0 && <small>{formatNumber(count)}</small>}
          {waits && <i className="space-dot" aria-hidden="true" />}
          <ChevronDown size={14} aria-hidden="true" />
        </button>
      )}
      sections={[
        {
          id: 'project-facets',
          items: facets.map(facet => ({
            id: facet.id,
            label: facet.label,
            checked: facet === open,
            ...(facet.count ? { meta: formatNumber(facet.count) } : {}),
            ...(facet.wait
              ? {
                  tag: (
                    <>
                      <i className="space-dot" aria-hidden="true" />
                      <span className="sr-only">{facet.wait}</span>
                    </>
                  ),
                }
              : {}),
            onSelect: facet.onSelect,
          })),
        },
      ]}
    />
  )
}
