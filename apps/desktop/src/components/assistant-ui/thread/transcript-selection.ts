// Blink's `DOMSelection` getters (`isCollapsed`, and `rangeCount` when empty)
// force a synchronous style+layout flush, so scroll/rAF checks must not touch
// them. Keep the live Range between `selectionchange` events: its own fields
// follow DOM edits (which can collapse it with no event) without any flush.
let selectionListenerAttached = false
let selectionDirty = true
let cachedRange: null | Range = null

const markSelectionDirty = () => {
  selectionDirty = true
  cachedRange = null
}

function readSelectionRange(): null | Range {
  const selection = document.getSelection()

  return selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
}

// True while the user holds a non-collapsed text selection inside the
// transcript. use-stick-to-bottom only pauses for a selection while the mouse
// button is still down — a selection that persists after mouse-up must also
// pin the viewport, or streaming growth yanks it out from under the user
// (#115464). A collapsed caret (or a selection outside the transcript, e.g.
// in the composer) never pins.
export function hasTranscriptTextSelection(scrollElement?: Element | null): boolean {
  if (typeof document === 'undefined') {
    return false
  }

  if ('onselectionchange' in document) {
    if (!selectionListenerAttached) {
      document.addEventListener('selectionchange', markSelectionDirty)
      selectionListenerAttached = true
    }

    if (selectionDirty) {
      cachedRange = readSelectionRange()
      selectionDirty = false
    }
  } else {
    cachedRange = readSelectionRange()
  }

  const range = cachedRange

  if (!range || range.collapsed || !(range.startContainer.isConnected || range.endContainer.isConnected)) {
    return false
  }

  return !scrollElement || scrollElement.contains(range.startContainer) || scrollElement.contains(range.endContainer)
}
