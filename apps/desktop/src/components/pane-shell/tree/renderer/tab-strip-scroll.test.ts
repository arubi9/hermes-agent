// @vitest-environment jsdom

import { render } from '@testing-library/react'
import { createElement, useRef } from 'react'
import { describe, expect, it } from 'vitest'

import { tabStripScrollLeft, useActiveTabVisible } from './tab-strip-scroll'

describe('tabStripScrollLeft', () => {
  // 300px window over 900px of tabs + "+" → 600px of scroll range.
  const strip = (over: Partial<Parameters<typeof tabStripScrollLeft>[0]> = {}) =>
    tabStripScrollLeft({
      clientWidth: 300,
      last: false,
      scrollLeft: 0,
      scrollWidth: 900,
      tabEnd: 0,
      tabStart: 0,
      ...over
    })

  it('scrolls to the end for the last tab so the "+" comes with it', () => {
    expect(strip({ last: true, scrollLeft: 0, tabEnd: 880, tabStart: 780 })).toBe(600)
  })

  it('leaves the offset alone when the tab is already fully visible', () => {
    expect(strip({ scrollLeft: 200, tabEnd: 400, tabStart: 300 })).toBe(200)
  })

  it('scrolls left to the tab start when it sits before the window', () => {
    expect(strip({ scrollLeft: 400, tabEnd: 200, tabStart: 100 })).toBe(100)
  })

  it('scrolls right just far enough to reveal a tab past the window', () => {
    expect(strip({ scrollLeft: 0, tabEnd: 450, tabStart: 350 })).toBe(150)
  })

  it('never exceeds the scrollable range', () => {
    expect(strip({ last: true, scrollWidth: 250 })).toBe(0)
    expect(strip({ scrollLeft: 0, tabEnd: 1200, tabStart: 1100 })).toBe(600)
  })
})

describe('useActiveTabVisible', () => {
  it('reveals the activated tab after content growth creates overflow at an unchanged strip width', () => {
    let scrollWidth = 200

    function Strip({ activeId }: { activeId: string }) {
      const scrollerRef = useRef<HTMLDivElement>(null)
      useActiveTabVisible(scrollerRef, activeId, { enabled: true, last: activeId === 'b', tabCount: 2 })

      return createElement(
        'div',
        { 'data-testid': 'scroller', ref: scrollerRef },
        createElement('div', { 'data-tree-tab': 'a' }, 'Tab A'),
        createElement('div', { 'data-tree-tab': 'b' }, 'Tab B')
      )
    }

    const { container, rerender } = render(createElement(Strip, { activeId: 'a' }))
    const scroller = container.querySelector<HTMLDivElement>('[data-testid="scroller"]')!
    const tabB = container.querySelector<HTMLDivElement>('[data-tree-tab="b"]')!

    Object.defineProperty(scroller, 'clientWidth', { configurable: true, get: () => 200 })
    Object.defineProperty(scroller, 'scrollWidth', { configurable: true, get: () => scrollWidth })
    scroller.getBoundingClientRect = () =>
      ({ bottom: 32, height: 32, left: 0, right: 200, toJSON: () => ({}), top: 0, width: 200, x: 0, y: 0 }) as DOMRect
    tabB.getBoundingClientRect = () =>
      ({ bottom: 32, height: 32, left: 260, right: 400, toJSON: () => ({}), top: 0, width: 140, x: 260, y: 0 }) as DOMRect

    // Initial activation fits (scrollWidth === clientWidth), then titles grow without resizing the scroller.
    rerender(createElement(Strip, { activeId: 'a' }))
    expect(scroller.scrollLeft).toBe(0)

    scrollWidth = 400
    rerender(createElement(Strip, { activeId: 'b' }))
    expect(scroller.scrollLeft).toBe(200)
  })
})
