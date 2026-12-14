const counts = new WeakMap<HTMLElement, Map<string, number>>()

/**
 * Ref-count a presence `data-*` attribute on an ancestor element so multiple
 * descendants can claim the same styling flag without CSS `:has()` invalidation.
 */
export function retainAncestorAttr(ancestor: HTMLElement | null | undefined, attr: string): () => void {
  if (!ancestor) {
    return () => undefined
  }

  let map = counts.get(ancestor)

  if (!map) {
    map = new Map()
    counts.set(ancestor, map)
  }

  const next = (map.get(attr) ?? 0) + 1
  map.set(attr, next)

  if (next === 1) {
    ancestor.setAttribute(attr, '')
  }

  let released = false

  return () => {
    if (released) {
      return
    }

    released = true
    const current = (map.get(attr) ?? 1) - 1

    if (current <= 0) {
      map.delete(attr)
      ancestor.removeAttribute(attr)
    } else {
      map.set(attr, current)
    }
  }
}
