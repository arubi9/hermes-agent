// @vitest-environment jsdom

import { render } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { assistantTextPart } from '@/lib/chat-messages'
import { $activeSessionId, $messages, $selectedStoredSessionId } from '@/store/session'
import { $sessionStates } from '@/store/session-states'

import {
  buildPrimarySlotView,
  emptyPrimaryPoolState,
  PRIMARY_THREAD_POOL_CAP,
  PrimaryThreadLayer,
  type PrimaryThreadSlotEntry,
  reconcilePrimaryPool,
  resolvePrimaryActiveSlot
} from './primary-thread-pool'

import { ZoneChatLandingSync } from './index'

const SCOPE = 'local\0default\0'

function entry(id: string, scopeKey = SCOPE, routeOwner?: { connectionId: string; profile: string }): PrimaryThreadSlotEntry {
  const expectedOwner = routeOwner ?? { connectionId: 'local', profile: 'default' }

  return {
    expectedOwner,
    isAmbientOwner: !routeOwner,
    key: `${scopeKey}\0${expectedOwner.connectionId}\0${expectedOwner.profile}\0${id}`,
    routeOwner,
    scopeKey,
    storedSessionId: id
  }
}

function statesFor(ids: string[], owner?: { connectionId: string; profile: string } | string) {
  return Object.fromEntries(ids.map(id => [`rt-${id}`, { owner, storedSessionId: id }]))
}

describe('reconcilePrimaryPool', () => {
  it('preserves stable DOM order on warm revisit while evicting the least-recently-used slot past cap', () => {
    const ids = Array.from({ length: PRIMARY_THREAD_POOL_CAP + 1 }, (_, i) => `chat-${i + 1}`)
    const sessionStates = statesFor(ids)
    let state = emptyPrimaryPoolState()

    for (let i = 0; i < PRIMARY_THREAD_POOL_CAP; i += 1) {
      state = reconcilePrimaryPool(state, {
        activeEntry: entry(ids[i]),
        activeRuntimeId: `rt-${ids[i]}`,
        removedSessionIds: new Set(),
        scopeKey: SCOPE,
        sessionStates,
        tileStoredIds: new Set()
      })
    }

    expect(state.slots.map(s => s.storedSessionId)).toEqual(['chat-1', 'chat-2', 'chat-3', 'chat-4', 'chat-5', 'chat-6'])

    // Revisiting chat-1 promotes its recency WITHOUT moving its DOM slot order.
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('chat-1'),
      activeRuntimeId: 'rt-chat-1',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates,
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['chat-1', 'chat-2', 'chat-3', 'chat-4', 'chat-5', 'chat-6'])

    // Opening chat-7 must evict chat-2 (LRU), NOT chat-1.
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('chat-7'),
      activeRuntimeId: 'rt-chat-7',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates,
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['chat-1', 'chat-3', 'chat-4', 'chat-5', 'chat-6', 'chat-7'])
  })

  it('wipes all slots on profile or connection scope switch and drops tiled, removed, or evicted sessions', () => {
    const sessionStates = statesFor(['a', 'b', 'c'])
    let state = emptyPrimaryPoolState()

    for (const id of ['a', 'b', 'c']) {
      state = reconcilePrimaryPool(state, {
        activeEntry: entry(id),
        activeRuntimeId: `rt-${id}`,
        removedSessionIds: new Set(),
        scopeKey: SCOPE,
        sessionStates,
        tileStoredIds: new Set()
      })
    }

    // Opening `a` as a tile and deleting `b` evicts both immediately.
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('c'),
      activeRuntimeId: 'rt-c',
      removedSessionIds: new Set(['b']),
      scopeKey: SCOPE,
      sessionStates,
      tileStoredIds: new Set(['a'])
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['c'])

    // Switching profile scope clears the pool cleanly.
    const nextScope = 'local\0work\0'
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('w1', nextScope),
      activeRuntimeId: 'rt-w1',
      removedSessionIds: new Set(),
      scopeKey: nextScope,
      sessionStates: statesFor(['w1'], 'work'),
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['w1'])
  })

  it('evicts inactive slots whose warm $sessionStates entry was dropped or belongs to another owner', () => {
    let state = emptyPrimaryPoolState()
    const both = statesFor(['a', 'b'], { connectionId: 'local', profile: 'default' })

    state = reconcilePrimaryPool(state, {
      activeEntry: entry('a'),
      activeRuntimeId: 'rt-a',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: both,
      tileStoredIds: new Set()
    })
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('b'),
      activeRuntimeId: 'rt-b',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: both,
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['a', 'b'])

    // Drop `a` from warm cache (or replace with another profile's twin id): `a` evicts immediately.
    const twinOnly = {
      'rt-a-other': { owner: { connectionId: 'local', profile: 'other' }, storedSessionId: 'a' },
      'rt-b': { owner: { connectionId: 'local', profile: 'default' }, storedSessionId: 'b' }
    }
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('b'),
      activeRuntimeId: 'rt-b',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: twinOnly,
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['b'])
  })

  it('retains the outgoing slot across a 1-frame route-mismatch gap while activeEntry is null', () => {
    const both = statesFor(['a', 'b'], { connectionId: 'local', profile: 'default' })
    let state = emptyPrimaryPoolState()

    state = reconcilePrimaryPool(state, {
      activeEntry: entry('a'),
      activeRuntimeId: 'rt-a',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: both,
      tileStoredIds: new Set()
    })
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('b'),
      activeRuntimeId: 'rt-b',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: both,
      tileStoredIds: new Set()
    })

    // Frame 0 of clicking `a`: URL moved before selectedStoredSessionId, so activeEntry is null while activeRuntimeId is still rt-b.
    state = reconcilePrimaryPool(state, {
      activeEntry: null,
      activeRuntimeId: 'rt-b',
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: both,
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['a', 'b'])

    // Warm route handoff on frame 0: `a` activates immediately while activeRuntimeId still points at outgoing `rt-b`.
    state = reconcilePrimaryPool(state, {
      activeEntry: entry('a'),
      activeRuntimeId: 'rt-b',
      activeRuntimeMatchesActive: false,
      removedSessionIds: new Set(),
      scopeKey: SCOPE,
      sessionStates: both,
      tileStoredIds: new Set()
    })
    expect(state.slots.map(s => s.storedSessionId)).toEqual(['a', 'b'])
    expect(state.order).toEqual([entry('b').key, entry('a').key])
  })
})

describe('buildPrimarySlotView', () => {
  afterEach(() => {
    $activeSessionId.set(null)
    $selectedStoredSessionId.set(null)
    $messages.set([])
    $sessionStates.set({})
  })

  it('keeps warm runtime and messages stable across transient $activeSessionId=null gap while honoring #73646 unproven hold', () => {
    const warmMessages = [{ id: 'm1', parts: [assistantTextPart('Warm transcript')], role: 'assistant' as const }]
    $sessionStates.set({
      'rt-2': {
        awaitingResponse: false,
        branch: '',
        busy: false,
        cwd: '/repo',
        fast: false,
        messages: warmMessages,
        model: 'hermes',
        owner: { connectionId: 'local', profile: 'default' },
        personality: '',
        provider: 'openrouter',
        reasoningEffort: '',
        storedSessionId: 'chat-2',
        turnStartedAt: null,
        yolo: false
      } as never
    })

    const slotView = buildPrimarySlotView('chat-2', { connectionId: 'local', profile: 'default' }, true)

    // Warm proven click: selected moves to chat-2, $activeSessionId transiently null, $messages pre-seeded with warm transcript.
    $selectedStoredSessionId.set('chat-2')
    $activeSessionId.set(null)
    $messages.set(warmMessages)
    expect(slotView.$runtimeId.get()).toBe('rt-2')
    expect(slotView.$messages.get()).toBe(warmMessages)

    // Unproven warm click (#73646): use-session-actions clears $messages to [] while $activeSessionId is null.
    $messages.set([])
    expect(slotView.$messages.get()).toEqual([])
  })
})

describe('resolvePrimaryActiveSlot', () => {
  it('activates a warm pooled slot on the route-mismatch frame with activeRuntimeMatchesActive=false', () => {
    const slotA = entry('chat-a')
    const slotB = entry('chat-b')
    const resolved = resolvePrimaryActiveSlot({
      activeEntry: null,
      activeProfile: 'default',
      canPoolScope: true,
      connectionId: 'local',
      removedSessionIds: new Set(),
      routedSessionId: 'chat-a',
      routeSessionMismatch: true,
      scopeKey: SCOPE,
      sessionStates: statesFor(['chat-a', 'chat-b'], { connectionId: 'local', profile: 'default' }),
      slots: [slotA, slotB],
      tileStoredIds: new Set()
    })

    expect(resolved).toEqual({ activeEntry: slotA, activeRuntimeMatchesActive: false })
  })

  it('returns null on cold, evicted, tiled, or removed routes during mismatch', () => {
    const slotA = entry('chat-a')
    const base = {
      activeEntry: null,
      activeProfile: 'default',
      canPoolScope: true,
      connectionId: 'local',
      removedSessionIds: new Set<string>(),
      routedSessionId: 'chat-a',
      routeSessionMismatch: true,
      scopeKey: SCOPE,
      sessionStates: statesFor(['chat-a'], { connectionId: 'local', profile: 'default' }),
      slots: [slotA],
      tileStoredIds: new Set<string>()
    }

    expect(resolvePrimaryActiveSlot({ ...base, routedSessionId: 'chat-cold' })).toEqual({
      activeEntry: null,
      activeRuntimeMatchesActive: true
    })
    expect(resolvePrimaryActiveSlot({ ...base, sessionStates: {} })).toEqual({
      activeEntry: null,
      activeRuntimeMatchesActive: true
    })
    expect(resolvePrimaryActiveSlot({ ...base, tileStoredIds: new Set(['chat-a']) })).toEqual({
      activeEntry: null,
      activeRuntimeMatchesActive: true
    })
    expect(resolvePrimaryActiveSlot({ ...base, removedSessionIds: new Set(['chat-a']) })).toEqual({
      activeEntry: null,
      activeRuntimeMatchesActive: true
    })
  })
})

describe('PrimaryThreadLayer', () => {
  it('keeps static z-0 layer classes and toggles data-pane-hidden so hidden layers stack behind active via CSS without class invalidation', () => {
    const { container } = render(
      createElement(
        'div',
        null,
        createElement(PrimaryThreadLayer, {
          active: true,
          children: createElement('span', null, 'active-chat'),
          outerLifecycle: 'visible',
          outerPaneVisible: true
        }),
        createElement(PrimaryThreadLayer, {
          active: false,
          children: createElement('span', null, 'hidden-chat'),
          outerLifecycle: 'visible',
          outerPaneVisible: true
        })
      )
    )

    const layers = container.querySelectorAll<HTMLElement>('[data-pane-layer]')
    expect(layers).toHaveLength(2)
    expect(layers[0].className).toBe(layers[1].className)
    expect(layers[0].className).toContain('z-0')
    expect(layers[0].hasAttribute('data-pane-hidden')).toBe(false)
    expect(layers[1].hasAttribute('data-pane-hidden')).toBe(true)
  })
})

describe('ZoneChatLandingSync', () => {
  it('sets data-zone-chat-landing on initial mount and clears it when hidden, exited, or unmounted', () => {
    function Surface({ landing, visible }: { landing: boolean; visible: boolean }) {
      return createElement(
        'div',
        { 'data-tree-group': 'g1' },
        createElement(
          PaneVisibleContext.Provider,
          { value: visible },
          createElement('div', { 'data-chat-surface': '' }, createElement(ZoneChatLandingSync, { landing }))
        )
      )
    }

    const { container, rerender, unmount } = render(createElement(Surface, { landing: true, visible: true }))
    const group = container.querySelector<HTMLElement>('[data-tree-group="g1"]')!
    expect(group.hasAttribute('data-zone-chat-landing')).toBe(true)

    rerender(createElement(Surface, { landing: true, visible: false }))
    expect(group.hasAttribute('data-zone-chat-landing')).toBe(false)

    rerender(createElement(Surface, { landing: true, visible: true }))
    expect(group.hasAttribute('data-zone-chat-landing')).toBe(true)

    rerender(createElement(Surface, { landing: false, visible: true }))
    expect(group.hasAttribute('data-zone-chat-landing')).toBe(false)

    rerender(createElement(Surface, { landing: true, visible: true }))
    expect(group.hasAttribute('data-zone-chat-landing')).toBe(true)

    unmount()
    expect(group.hasAttribute('data-zone-chat-landing')).toBe(false)
  })
})
