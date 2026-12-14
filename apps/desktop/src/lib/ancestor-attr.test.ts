// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'

import { retainAncestorAttr } from './ancestor-attr'

describe('retainAncestorAttr', () => {
  it('ref-counts multiple holders and removes the attribute only after the final release', () => {
    const ancestor = window.document.createElement('div')

    const releaseFirst = retainAncestorAttr(ancestor, 'data-has-active')
    expect(ancestor.hasAttribute('data-has-active')).toBe(true)

    const releaseSecond = retainAncestorAttr(ancestor, 'data-has-active')
    expect(ancestor.hasAttribute('data-has-active')).toBe(true)

    releaseFirst()
    expect(ancestor.hasAttribute('data-has-active')).toBe(true)

    // Calling the same release twice must be idempotent and never decrement another holder's count.
    releaseFirst()
    expect(ancestor.hasAttribute('data-has-active')).toBe(true)

    releaseSecond()
    expect(ancestor.hasAttribute('data-has-active')).toBe(false)
  })

  it('tracks independent attributes on the same ancestor without interfering', () => {
    const ancestor = window.document.createElement('div')

    const releaseA = retainAncestorAttr(ancestor, 'data-a')
    const releaseB = retainAncestorAttr(ancestor, 'data-b')

    expect(ancestor.hasAttribute('data-a')).toBe(true)
    expect(ancestor.hasAttribute('data-b')).toBe(true)

    releaseA()
    expect(ancestor.hasAttribute('data-a')).toBe(false)
    expect(ancestor.hasAttribute('data-b')).toBe(true)

    releaseB()
    expect(ancestor.hasAttribute('data-b')).toBe(false)
  })

  it('returns a safe no-op release for null or undefined ancestors', () => {
    expect(() => retainAncestorAttr(null, 'data-a')()).not.toThrow()
    expect(() => retainAncestorAttr(undefined, 'data-a')()).not.toThrow()
  })
})
