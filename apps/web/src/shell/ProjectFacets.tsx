import { ChevronDown } from 'lucide-react'
import { Menu } from '@latch-code/ui'
import { defineCopy, formatNumber } from '../core/i18n.ts'

const COPY = defineCopy(
  { more: '更多', named: (facet: string) => `更多 · ${facet}` },
  { more: 'More', named: (facet: string) => `More · ${facet}` },
)

interface FoldedFacet {
  id: string
  label: string
  count?: number
  /** What waits for the person there, in words. */
  wait?: string | undefined
  onSelect: () => void
}

/**
 * 「更多」 at the end of the project's facets: the ones that are not asked for every day. While one of them is open the
 * control is the pressed one and names it, and whatever waits in any of them also shows here.
 */
export function MoreFacets({ facets, active }: { facets: readonly FoldedFacet[]; active: string }) {
  const open = facets.find(facet => facet.id === active)
  const waits = facets.flatMap(facet => facet.wait ?? [])
  return (
    <Menu
      label={COPY.more}
      align="end"
      selection
      trigger={props => (
        <button type="button" {...props} aria-pressed={!!open} aria-description={waits.join(' · ') || undefined}>
          {open ? COPY.named(open.label) : COPY.more}
          {!!open?.count && <small>{formatNumber(open.count)}</small>}
          {waits.length > 0 && <i className="space-dot" aria-hidden="true" />}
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
