import { AssistantRuntimeProvider, type ThreadMessage } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { atom, computed, type ReadableAtom } from 'nanostores'
import type * as React from 'react'
import { memo, useEffect, useRef } from 'react'

import type { ClientSessionState } from '@/app/types'
import { FreePlanLimitProvider, useFreePlanLimitOwner } from '@/components/assistant-ui/thread/use-free-plan-limit'
import type { PaneLifecycle } from '@/components/pane-shell/pane-lifecycle'
import {
  hiddenPaneProps,
  PaneLifecycleContext,
  PaneVisibleContext
} from '@/components/pane-shell/pane-visibility'
import type { ChatMessage } from '@/lib/chat-messages'
import { useIncrementalExternalStoreRuntime } from '@/lib/incremental-external-store-runtime'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import {
  $activeSessionId,
  $awaitingResponse,
  $busy,
  $connection,
  $currentCwd,
  $currentFastMode,
  $currentModel,
  $currentProvider,
  $currentReasoningEffort,
  $currentReasoningEffortWire,
  $currentServiceTier,
  $messages,
  $selectedStoredSessionId,
  $turnStartedAt,
  getSessionOwnerHint
} from '@/store/session'
import type { SessionOwnerScope } from '@/store/session-request-router'
import { $sessionStates } from '@/store/session-states'
import { sameSessionOwner } from '@/store/session-tile-identity'

import { ComposerScopeProvider, useComposerScope } from './composer/scope'
import { reasoningEffortPending, type SessionView, useSessionView } from './session-view'
import { lastVisibleMessageIsUser } from './thread-loading'
import { useChatAgentScope } from './use-chat-agent-scope'
import { chatOwnerRoute } from './use-chat-owner'

/** Maximum recently visited primary chats kept warm-hidden in the workspace pane. */
export const PRIMARY_THREAD_POOL_CAP = 6

const NO_MESSAGES: ChatMessage[] = []
const EMPTY_MESSAGE_REPOSITORY: { headId: null | string; messages: { message: ThreadMessage; parentId: null | string }[] } = {
  headId: null,
  messages: []
}
const noopAsync = async () => undefined

export interface PrimarySlotRouteOwner {
  connectionId: string
  profile: string
}

export interface PrimaryThreadSlotEntry {
  expectedOwner: PrimarySlotRouteOwner
  isAmbientOwner: boolean
  key: string
  routeOwner?: PrimarySlotRouteOwner
  scopeKey: string
  storedSessionId: string
}

export interface PrimaryPoolState {
  /** MRU recency order of slot keys (oldest first, newest last) for LRU eviction. */
  order: readonly string[]
  /** Stable DOM mount order — never reordered on switch so Blink preserves scrollTop. */
  slots: readonly PrimaryThreadSlotEntry[]
}

export interface ReconcilePrimaryPoolInput {
  activeEntry: PrimaryThreadSlotEntry | null
  activeRuntimeId: string | null
  /** True when `activeRuntimeId` already belongs to `activeEntry` (not the outgoing slot during a 1-frame route handoff). */
  activeRuntimeMatchesActive?: boolean
  removedSessionIds: ReadonlySet<string>
  scopeKey: string
  sessionStates: Readonly<Record<string, Pick<ClientSessionState, 'owner' | 'storedSessionId'> | undefined>>
  tileStoredIds: ReadonlySet<string>
}

export interface ResolvePrimaryActiveSlotInput {
  activeEntry: PrimaryThreadSlotEntry | null
  activeProfile: string
  canPoolScope: boolean
  connectionId: string
  removedSessionIds: ReadonlySet<string>
  routedRouteOwner?: PrimarySlotRouteOwner
  routedSessionId: null | string
  routeSessionMismatch: boolean
  scopeKey: string
  sessionStates: Readonly<Record<string, Pick<ClientSessionState, 'owner' | 'storedSessionId'> | undefined>>
  slots: readonly PrimaryThreadSlotEntry[]
  tileStoredIds: ReadonlySet<string>
}

/**
 * Resolve which pooled slot should be active on this render.
 *
 * On a warm sidebar click, React Router updates `location.pathname` one render
 * before `useRouteResume` updates `$selectedStoredSessionId` (`routeSessionMismatch`).
 * If the target chat already has a warm slot in the current scope, activate it
 * immediately instead of mounting and unmounting a fallback `<Thread>`.
 */
export function resolvePrimaryActiveSlot(input: ResolvePrimaryActiveSlotInput): {
  activeEntry: PrimaryThreadSlotEntry | null
  activeRuntimeMatchesActive: boolean
} {
  if (input.activeEntry || !input.routeSessionMismatch || !input.canPoolScope || !input.routedSessionId) {
    return { activeEntry: input.activeEntry, activeRuntimeMatchesActive: true }
  }

  const routedExpected = input.routedRouteOwner ?? {
    connectionId: input.connectionId || 'local',
    profile: input.activeProfile
  }
  const routedKey = `${input.scopeKey}\0${routedExpected.connectionId}\0${routedExpected.profile}\0${input.routedSessionId}`
  const warmSlot = input.slots.find(slot => slot.key === routedKey) ?? null

  if (
    warmSlot &&
    !input.tileStoredIds.has(input.routedSessionId) &&
    !input.removedSessionIds.has(input.routedSessionId) &&
    slotHasWarmRuntime(warmSlot, null, input.sessionStates)
  ) {
    return { activeEntry: warmSlot, activeRuntimeMatchesActive: false }
  }

  return { activeEntry: null, activeRuntimeMatchesActive: true }
}

export function emptyPrimaryPoolState(): PrimaryPoolState {
  return { order: [], slots: [] }
}

/** Check whether a `$sessionStates` slice belongs to this slot's owner scope. */
export function matchesPrimarySlotOwner(
  stateOwner: SessionOwnerScope | undefined,
  expectedOwner: PrimarySlotRouteOwner,
  isAmbientOwner: boolean
): boolean {
  if (!stateOwner) {
    return isAmbientOwner
  }

  if (typeof stateOwner === 'string') {
    return isAmbientOwner && normalizeProfileKey(stateOwner) === normalizeProfileKey(expectedOwner.profile)
  }

  return sameSessionOwner(stateOwner, expectedOwner)
}

/** Resolve the runtime id in `$sessionStates` that currently owns this primary slot. */
export function resolvePrimarySlotRuntimeId(
  storedSessionId: string,
  expectedOwner: PrimarySlotRouteOwner,
  isAmbientOwner: boolean,
  activeRuntimeId: string | null,
  selectedStoredId: string | null,
  states: Readonly<Record<string, Pick<ClientSessionState, 'owner' | 'storedSessionId'> | undefined>>
): string | null {
  if (selectedStoredId === storedSessionId && activeRuntimeId) {
    const activeState = states[activeRuntimeId]

    if (
      !activeState ||
      (activeState.storedSessionId === storedSessionId &&
        matchesPrimarySlotOwner(activeState.owner, expectedOwner, isAmbientOwner))
    ) {
      return activeRuntimeId
    }
  }

  for (const [runtimeId, state] of Object.entries(states)) {
    if (
      state &&
      state.storedSessionId === storedSessionId &&
      matchesPrimarySlotOwner(state.owner, expectedOwner, isAmbientOwner)
    ) {
      return runtimeId
    }
  }

  return null
}

export function slotHasWarmRuntime(
  entry: PrimaryThreadSlotEntry,
  activeRuntimeId: string | null,
  states: Readonly<Record<string, Pick<ClientSessionState, 'owner' | 'storedSessionId'> | undefined>>
): boolean {
  for (const [runtimeId, state] of Object.entries(states)) {
    if (
      state &&
      runtimeId !== activeRuntimeId &&
      state.storedSessionId === entry.storedSessionId &&
      matchesPrimarySlotOwner(state.owner, entry.expectedOwner, entry.isAmbientOwner)
    ) {
      return true
    }
  }

  return false
}

/**
 * Pure LRU pool reconciliation for recently visited primary chats.
 *
 * Preserves stable DOM order in `slots` so revealing a warm chat never moves DOM
 * nodes (moving nodes resets `scrollTop` in Blink), while tracking recency in
 * `order` for bounded eviction. Inactive slots live only while their warm
 * `$sessionStates` slice exists in the same profile/connection scope and they
 * are neither open as a tile nor pending removal.
 */
export function reconcilePrimaryPool(prev: PrimaryPoolState, input: ReconcilePrimaryPoolInput): PrimaryPoolState {
  const {
    activeEntry,
    activeRuntimeId,
    activeRuntimeMatchesActive = true,
    removedSessionIds,
    scopeKey,
    sessionStates,
    tileStoredIds
  } = input
  const activeKey =
    activeEntry && !tileStoredIds.has(activeEntry.storedSessionId) && !removedSessionIds.has(activeEntry.storedSessionId)
      ? activeEntry.key
      : null

  const keptSlots: PrimaryThreadSlotEntry[] = []
  const keptKeys = new Set<string>()
  // Only treat `activeRuntimeId` as a lineage-rotation collision when the
  // active slot itself owns that runtime. During a transient navigation gap
  // (`activeKey === null`) or warm route handoff (`!activeRuntimeMatchesActive`),
  // `activeRuntimeId` still belongs to the outgoing slot.
  const conflictRuntimeId = activeKey && activeRuntimeMatchesActive ? activeRuntimeId : null

  for (const slot of prev.slots) {
    if (
      slot.scopeKey !== scopeKey ||
      tileStoredIds.has(slot.storedSessionId) ||
      removedSessionIds.has(slot.storedSessionId)
    ) {
      continue
    }

    if (slot.key === activeKey || slotHasWarmRuntime(slot, conflictRuntimeId, sessionStates)) {
      keptSlots.push(slot)
      keptKeys.add(slot.key)
    }
  }

  let nextOrder = prev.order.filter(key => keptKeys.has(key))

  if (activeEntry && activeKey) {
    if (!keptKeys.has(activeKey)) {
      keptSlots.push(activeEntry)
      keptKeys.add(activeKey)
    }

    nextOrder = [...nextOrder.filter(key => key !== activeKey), activeKey]
  }

  if (keptSlots.length > PRIMARY_THREAD_POOL_CAP) {
    const evict = new Set<string>()
    let remaining = keptSlots.length

    for (const key of nextOrder) {
      if (remaining <= PRIMARY_THREAD_POOL_CAP) {
        break
      }

      if (key !== activeKey) {
        evict.add(key)
        remaining -= 1
      }
    }

    if (evict.size > 0) {
      return {
        order: nextOrder.filter(key => !evict.has(key)),
        slots: keptSlots.filter(slot => !evict.has(slot.key))
      }
    }
  }

  return { order: nextOrder, slots: keptSlots }
}

/**
 * Per-slot `SessionView` bound to one primary `storedSessionId` within one
 * profile/connection scope.
 *
 * When a warm sidebar click transiently clears `$activeSessionId` while
 * `openResumeGateway` resolves, `$runtimeId` stays bound to the session's warm
 * `$sessionStates` slice instead of flickering to `null`. If `use-session-actions`
 * cleared `$messages` to `[]` for an unproven warm cache (`#73646`) or cold load,
 * `$messages` honors that hold and returns `NO_MESSAGES` until the authoritative
 * transcript lands.
 */
export function buildPrimarySlotView(
  storedSessionId: string,
  expectedOwner: PrimarySlotRouteOwner,
  isAmbientOwner: boolean
): SessionView {
  const $runtimeId = computed([$activeSessionId, $selectedStoredSessionId, $sessionStates], (activeId, selected, states) =>
    resolvePrimarySlotRuntimeId(storedSessionId, expectedOwner, isAmbientOwner, activeId, selected, states)
  )

  const $state = computed([$runtimeId, $sessionStates], (runtimeId, states) => (runtimeId ? states[runtimeId] : undefined))

  const $slotMessages = computed(
    [$state, $activeSessionId, $selectedStoredSessionId, $messages],
    (state, activeId, selected, draftMessages) => {
      const isSelected = selected === storedSessionId

      if (isSelected && !activeId && draftMessages.length === 0) {
        // Respect `#73646` unproven warm-cache suppression / cold-load hold.
        return NO_MESSAGES
      }

      if (state) {
        return state.messages
      }

      return isSelected ? draftMessages : NO_MESSAGES
    }
  )

  const slotField = <T,>(select: (state: ClientSessionState) => T, $draft: ReadableAtom<T>, fallback: T): ReadableAtom<T> =>
    computed([$state, $selectedStoredSessionId, $draft], (state, selected, draft) =>
      state ? select(state) : selected === storedSessionId ? draft : fallback
    )

  return {
    kind: 'primary',
    $awaitingResponse: slotField(state => state.awaitingResponse, $awaitingResponse, false),
    $busy: computed([$state, $selectedStoredSessionId, $busy], (state, selected, draftBusy) =>
      state ? state.busy : selected === storedSessionId ? draftBusy : false
    ),
    $cwd: slotField(state => state.cwd, $currentCwd, ''),
    $fast: slotField(state => state.fast, $currentFastMode, false),
    $serviceTier: slotField(state => state.serviceTier ?? '', $currentServiceTier, ''),
    $lastVisibleIsUser: computed($slotMessages, lastVisibleMessageIsUser),
    $messages: $slotMessages,
    $messagesEmpty: computed($slotMessages, messages => messages.length === 0),
    $model: slotField(state => state.model, $currentModel, ''),
    $provider: slotField(state => state.provider, $currentProvider, ''),
    $reasoningEffort: slotField(state => state.reasoningEffort, $currentReasoningEffort, ''),
    $reasoningEffortPending: computed([$state], state => (state ? reasoningEffortPending(state) : true)),
    $reasoningEffortWire: slotField(state => state.reasoningEffortWire ?? '', $currentReasoningEffortWire, ''),
    $runtimeId,
    $storedId: atom(storedSessionId),
    $transcriptStoredId: computed($state, state => state?.storedSessionId ?? null),
    $turnStartedAt: slotField(state => state.turnStartedAt, $turnStartedAt, null)
  }
}

interface PrimaryComposerRuntimeBoundaryProps {
  busy: boolean
  children: React.ReactNode
  onReload: (parentId: string | null) => Promise<void>
  routeOwner?: PrimarySlotRouteOwner
}

/**
 * Outer boundary for the primary chat surface. Provides the single shared
 * `ComposerScopeProvider`, `FreePlanLimitProvider`, and a lightweight composer-only
 * `AssistantRuntimeProvider` so `ChatBar` stays mounted across sidebar switches
 * without coupling keystrokes to thread message selectors.
 */
export function PrimaryComposerRuntimeBoundary({
  busy,
  children,
  onReload,
  routeOwner
}: PrimaryComposerRuntimeBoundaryProps) {
  const view = useSessionView()
  const runtimeId = useStore(view.$runtimeId)
  const storedId = useStore(view.$storedId)
  const connection = useStore($connection)
  const activeProfile = useStore($activeGatewayProfile)
  const connectionId = connection?.connectionId || (connection?.mode === 'local' ? 'local' : '')
  const hintedOwner = storedId
    ? getSessionOwnerHint(storedId, connectionId ? { connectionId, profile: activeProfile } : undefined)
    : undefined
  const { connectionId: ownerConnection, profile: ownerProfile } = chatOwnerRoute(routeOwner, hintedOwner)
  const parentScope = useComposerScope()
  const composerScope = useChatAgentScope(storedId, parentScope, {
    connectionId: ownerConnection,
    profile: ownerProfile
  })

  // Subscribe only to free-plan-limit tail state so normal streaming flushes
  // never re-render this outer composer boundary.
  const freeLimitMessages = useStoreSelector(view.$messages, messages => {
    const tail = messages.findLast(message => !message.hidden)

    return tail?.role === 'assistant' && tail.errorSurface?.code === 'free_plan_limit' ? messages : NO_MESSAGES
  })

  const freeLimit = useFreePlanLimitOwner({
    busy,
    isHistorical: false,
    messages: freeLimitMessages,
    reload: onReload,
    sessionId: runtimeId,
    storedId,
    view
  })

  const composerRuntime = useIncrementalExternalStoreRuntime<ThreadMessage>({
    isRunning: busy,
    messageRepository: EMPTY_MESSAGE_REPOSITORY,
    onNew: noopAsync
  })

  return (
    <ComposerScopeProvider value={composerScope}>
      <FreePlanLimitProvider value={freeLimit}>
        <AssistantRuntimeProvider runtime={composerRuntime}>{children}</AssistantRuntimeProvider>
      </FreePlanLimitProvider>
    </ComposerScopeProvider>
  )
}

interface PrimaryThreadLayerProps {
  active: boolean
  children: React.ReactNode
  outerLifecycle: PaneLifecycle
  outerPaneVisible: boolean
}

/**
 * Keep-alive visibility shell for one pooled primary chat slot. Mirrors
 * `InlinePaneLayer` in `tree-group.tsx`: toggles `data-pane-hidden`
 * (`content-visibility: hidden`) and isolates `PaneVisibleContext` without
 * passing `active` into the memoized slot body so warm sidebar switches do
 * zero React subtree reconciliation.
 */
export const PrimaryThreadLayer = memo(function PrimaryThreadLayer({
  active,
  children,
  outerLifecycle,
  outerPaneVisible
}: PrimaryThreadLayerProps) {
  const visible = outerPaneVisible && active
  const lifecycle: PaneLifecycle = visible ? outerLifecycle : 'hot-hidden'
  const layerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (visible) {
      return
    }

    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) {
        return
      }

      const layer = layerRef.current
      const focused = document.activeElement

      if (layer && focused instanceof HTMLElement && layer.contains(focused)) {
        focused.blur()
      }
    })

    return () => {
      cancelled = true
    }
  }, [visible])

  return (
    <PaneLifecycleContext.Provider value={lifecycle}>
      <PaneVisibleContext.Provider value={visible}>
        <div
          className="absolute inset-0 z-0 overflow-hidden contain-[strict]"
          data-pane-layer=""
          ref={layerRef}
          {...hiddenPaneProps(!active)}
        >
          {children}
        </div>
      </PaneVisibleContext.Provider>
    </PaneLifecycleContext.Provider>
  )
})
