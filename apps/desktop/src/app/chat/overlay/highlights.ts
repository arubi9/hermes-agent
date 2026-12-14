/**
 * Highlight rules are mounted ONLY while a text effect is active.
 *
 * Leaving global `::highlight(...)` rules permanently in the main stylesheet
 * forces Blink to compute highlight pseudo-element styles on every element
 * during every style recalc even when `CSS.highlights` is empty (~30% of
 * full-pane style recalc time on a rich chat transcript).
 */
const HIGHLIGHT_STYLES = `
::highlight(hermes-text-effect-scatter) {
  color: transparent;
  text-shadow: none;
}
::highlight(hermes-text-effect-crest) {
  color: var(--ui-accent, currentColor);
  text-decoration: underline wavy color-mix(in srgb, var(--ui-accent, currentColor) 55%, transparent);
  text-shadow: 0 -1px 0 color-mix(in srgb, var(--ui-accent, currentColor) 30%, transparent);
}
::highlight(hermes-text-effect-wake) {
  color: color-mix(in srgb, var(--ui-accent, currentColor) 55%, currentColor);
}
`

const HIGHLIGHT_STYLE_ATTR = 'data-hermes-text-effect-highlights'
const activeHighlightNames = new Set<string>()
let highlightStyleEl: HTMLStyleElement | null = null

function ensureHighlightStyles(): void {
  if (typeof document === 'undefined' || !document.head) {
    return
  }

  if (highlightStyleEl?.isConnected) {
    return
  }

  const el = document.createElement('style')
  el.setAttribute(HIGHLIGHT_STYLE_ATTR, '')
  el.textContent = HIGHLIGHT_STYLES
  document.head.append(el)
  highlightStyleEl = el
}

function maybeDetachHighlightStyles(): void {
  if (activeHighlightNames.size > 0) {
    return
  }

  highlightStyleEl?.remove()
  highlightStyleEl = null
}

/** Shared registry entry; instances add and remove only their own Range objects. */
export function sharedHighlight(name: string): Highlight {
  ensureHighlightStyles()
  activeHighlightNames.add(name)

  const existing = CSS.highlights.get(name)

  if (existing) {
    return existing
  }

  const created = new Highlight()
  CSS.highlights.set(name, created)

  return created
}

export function release(name: string, ranges: Iterable<Range>) {
  const highlight = CSS.highlights.get(name)

  if (!highlight) {
    activeHighlightNames.delete(name)
    maybeDetachHighlightStyles()

    return
  }

  for (const range of ranges) {
    highlight.delete(range)
  }

  if (highlight.size === 0) {
    CSS.highlights.delete(name)
    activeHighlightNames.delete(name)
    maybeDetachHighlightStyles()
  }
}
