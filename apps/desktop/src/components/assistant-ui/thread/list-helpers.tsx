import { ThreadPrimitive } from '@assistant-ui/react'
import {
  type ComponentProps,
  type CSSProperties,
  memo,
  type ReactNode,
  type RefCallback,
  type RefObject,
  useRef
} from 'react'

import { cn } from '@/lib/utils'
import { COMPOSER_CLEARANCE_SLOT, type ThreadScrollState } from '@/store/thread-scroll'

import { MessageRenderBoundary } from '../message-render-boundary'
import { PendingApprovalStack } from '../tool/approval'

import { prependLandingFromBottom, shouldAnchorBeforePrepend } from './prepend-anchor'
import { ResponseMessages } from './response-group'

export type ThreadMessageComponents = ComponentProps<typeof ThreadPrimitive.MessageByIndex>['components']

export type ThreadListGroup = { id: string; weight: number } & (
  | { index: number; kind: 'standalone' }
  | { ids: string[]; indices: number[]; kind: 'turn' }
)

interface TurnRowProps {
  beforeForkMarker: boolean
  components: ThreadMessageComponents
  group: ThreadListGroup
  resetKey: string
  virtualized: boolean
}

export const TurnRow = memo(function TurnRow({
  beforeForkMarker,
  components,
  group,
  resetKey,
  virtualized
}: TurnRowProps) {
  return (
    <div
      className={cn(
        'flex min-w-0 flex-col gap-(--conversation-turn-gap) pb-(--conversation-turn-gap) [contain-intrinsic-size:auto_37.5rem]',
        virtualized && '[content-visibility:auto]'
      )}
      data-before-fork-marker={beforeForkMarker ? '' : undefined}
      data-slot="aui_message-group"
    >
      <MessageRenderBoundary resetKey={resetKey}>
        {group.kind === 'turn' ? (
          <div
            className="composer-human-ai-pair-container relative flex min-w-0 flex-col gap-(--conversation-turn-gap)"
            data-slot="aui_turn-pair"
          >
            <ResponseMessages components={components} ids={group.ids} />
          </div>
        ) : (
          // Keep the outer row, but never reuse a lookup bound to a retired live id (#167358).
          <ThreadPrimitive.Unstable_MessageById components={components} key={group.id} messageId={group.id} />
        )}
      </MessageRenderBoundary>
    </div>
  )
})

// Secondary windows hide the titlebar chrome, so the scroller runs to
// the window's top edge and streamed text slides up under the OS
// traffic lights. NB: CSS calc() requires whitespace around the +/- operator.
export const SECONDARY_TITLEBAR_GAP = 'calc(var(--titlebar-height) + 0.75rem)'

export function SecondaryTitlebarStrip() {
  return (
    <div
      aria-hidden="true"
      className="absolute inset-x-0 top-0 z-10 h-(--titlebar-height) bg-background [-webkit-app-region:drag]"
    />
  )
}

export function TranscriptEdgeButton({
  label,
  marginClass,
  onClick,
  visible
}: {
  label: string
  marginClass: string
  onClick: () => void
  visible: boolean
}) {
  if (!visible) {
    return null
  }

  return (
    <button
      className={cn(
        'mx-auto rounded-full border border-border/65 bg-(--composer-fill) px-3 py-1 text-xs text-muted-foreground hover:text-foreground',
        marginClass
      )}
      onClick={onClick}
      type="button"
    >
      {label}
    </button>
  )
}

export function ThreadComposerClearance({
  clearanceRef,
  visible
}: {
  clearanceRef: RefObject<HTMLDivElement | null>
  visible: boolean
}) {
  if (!visible) {
    return null
  }

  return (
    <div
      aria-hidden="true"
      className="shrink-0"
      data-slot={COMPOSER_CLEARANCE_SLOT}
      ref={clearanceRef}
      style={{ height: 'calc(var(--thread-last-message-clearance) + var(--chat-overlay-clearance, 0px))' }}
    />
  )
}

export interface HotHiddenSnapshot {
  budget: number
  hiddenCount: number
  sessionKey: string | null | undefined
  storageKey: string
  structural: string
  weight: string
}

export function computeHotRevealFlags(input: {
  hiddenCount: number
  hiddenDrifted: boolean
  hiddenSnapshot: HotHiddenSnapshot | null
  renderBudget: number
  sessionKey: string | null | undefined
  sessionSwitched: boolean
  storageKey: string
  structural: string
  weight: string
}): { hotRevealUnchanged: boolean; hotRevealUntrimmed: boolean } {
  const { hiddenSnapshot } = input
  const hotRevealUntrimmed =
    !input.sessionSwitched &&
    hiddenSnapshot !== null &&
    hiddenSnapshot.sessionKey === input.sessionKey &&
    hiddenSnapshot.storageKey === input.storageKey &&
    (input.renderBudget >= hiddenSnapshot.budget || input.hiddenCount <= hiddenSnapshot.hiddenCount)

  const hotRevealUnchanged =
    hotRevealUntrimmed &&
    !input.hiddenDrifted &&
    hiddenSnapshot.structural === input.structural &&
    hiddenSnapshot.weight === input.weight

  return { hotRevealUnchanged, hotRevealUntrimmed }
}

export interface HotRevealState {
  hiddenCount: number
  hiddenScrollDrifted: boolean
  hotHiddenSnapshot: HotHiddenSnapshot | null
  hotRevealUnchanged: boolean
  renderBudget: number
  structuralSignature: string
  weightSignature: string
}

export function useHotRevealRef(
  renderBudget: number,
  structuralSignature: string,
  weightSignature: string
): RefObject<HotRevealState> {
  const ref = useRef<HotRevealState>({
    hiddenCount: 0,
    hiddenScrollDrifted: false,
    hotHiddenSnapshot: null,
    hotRevealUnchanged: false,
    renderBudget,
    structuralSignature,
    weightSignature
  })
  ref.current.renderBudget = renderBudget
  ref.current.structuralSignature = structuralSignature
  ref.current.weightSignature = weightSignature

  return ref
}

export interface PrependCommitSnapshot {
  firstGroupKey: null | string
  groupCount: number
  hiddenCount: number
  paneVisible: boolean
  renderBudget: number
}

export function evaluatePrependCommit(input: {
  alreadyRestoredInCommit: boolean
  el: HTMLElement | null
  hotRevealUnchanged: boolean
  isRunning: boolean
  liveScrollState: ThreadScrollState
  loadSettled: boolean
  loadTarget: ThreadScrollState
  next: PrependCommitSnapshot
  prev: PrependCommitSnapshot
  restoreFromBottomRefValue: number | null
}): { restoreFromBottom: number | null; shouldApplyRestore: boolean } {
  const rowsChanged =
    !input.prev.paneVisible ||
    input.next.hiddenCount !== input.prev.hiddenCount ||
    input.next.firstGroupKey !== input.prev.firstGroupKey ||
    input.next.groupCount !== input.prev.groupCount
  const didPrependOrReveal = rowsChanged || input.next.renderBudget > input.prev.renderBudget
  const anchored = didPrependOrReveal ? input.restoreFromBottomRefValue : null
  const needsClientHeight = anchored != null && shouldAnchorBeforePrepend(input.loadSettled, input.loadTarget)
  const restoreFromBottom = prependLandingFromBottom(
    anchored,
    input.liveScrollState,
    needsClientHeight ? (input.el?.clientHeight ?? 0) : 0,
    { settled: input.loadSettled, target: input.loadTarget }
  )

  const shouldApplyRestore =
    input.next.paneVisible &&
    !input.alreadyRestoredInCommit &&
    !input.isRunning &&
    (!input.hotRevealUnchanged || rowsChanged) &&
    (restoreFromBottom == null || input.liveScrollState.kind === 'bottom')

  return { restoreFromBottom, shouldApplyRestore }
}

export function applyPrependScrollLanding(
  el: HTMLElement | null,
  restoreFromBottom: number | null,
  anchorHeight: number | null
): boolean {
  if (!el || restoreFromBottom == null) {
    return false
  }

  const height = el.scrollHeight

  if (height <= (anchorHeight ?? 0) || height < restoreFromBottom) {
    return false
  }

  el.scrollTop = height - restoreFromBottom

  return true
}

export function ThreadViewportShell({
  clampToComposer,
  clearanceRef,
  contentRef,
  emptyPlaceholder,
  followingBottom,
  loadingIndicator,
  onShowEarlier,
  onShowNewer,
  opening,
  promptEdgeRef,
  renderEmpty,
  rowsNode,
  scrollRef,
  secondaryWindow,
  showEarlierLabel,
  showEarlierVisible,
  showNewerLabel,
  showNewerVisible,
  threadContentTopPad,
  wheelShieldRef
}: {
  clampToComposer?: boolean
  clearanceRef: RefObject<HTMLDivElement | null>
  contentRef: RefCallback<HTMLDivElement>
  emptyPlaceholder?: ReactNode
  followingBottom: boolean
  loadingIndicator?: ReactNode
  onShowEarlier: () => void
  onShowNewer: () => void
  opening: ReactNode
  promptEdgeRef: RefObject<HTMLDivElement | null>
  renderEmpty: boolean
  rowsNode: ReactNode
  scrollRef: RefCallback<HTMLDivElement>
  secondaryWindow: boolean
  showEarlierLabel: string
  showEarlierVisible: boolean
  showNewerLabel: string
  showNewerVisible: boolean
  threadContentTopPad: string
  wheelShieldRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <div
      className="relative min-h-0 max-w-full overflow-hidden contain-[layout_paint]"
      style={
        {
          height: clampToComposer ? 'var(--thread-viewport-height)' : '100%',
          ...(secondaryWindow ? { '--sticky-human-top': SECONDARY_TITLEBAR_GAP } : {})
        } as CSSProperties
      }
    >
      {secondaryWindow && <SecondaryTitlebarStrip />}
      <div
        className="size-full overflow-x-hidden overflow-y-auto overscroll-contain"
        data-following={followingBottom ? 'true' : 'false'}
        data-slot="aui_thread-viewport"
        ref={scrollRef}
      >
        <div
          className={cn(
            'relative mx-auto flex min-h-full w-full max-w-(--composer-width) min-w-0 flex-col px-6',
            renderEmpty ? 'py-8' : threadContentTopPad
          )}
          data-slot="aui_thread-content"
          ref={contentRef}
        >
          <TranscriptEdgeButton label={showEarlierLabel} marginClass="mb-(--conversation-turn-gap)" onClick={onShowEarlier} visible={showEarlierVisible} />
          {opening}
          {renderEmpty ? (
            <div className="grid flex-1 grid-rows-[minmax(0,1fr)_auto] gap-(--conversation-turn-gap)">{emptyPlaceholder}</div>
          ) : (
            rowsNode
          )}
          <TranscriptEdgeButton label={showNewerLabel} marginClass="mt-(--conversation-turn-gap)" onClick={onShowNewer} visible={showNewerVisible} />
          <PendingApprovalStack />
          {!renderEmpty && loadingIndicator}
          <ThreadComposerClearance clearanceRef={clearanceRef} visible={!renderEmpty && Boolean(clampToComposer)} />
          <div aria-hidden="true" className="pointer-events-none z-30 hidden" data-slot="aui_wheel-scroll-shield" ref={wheelShieldRef} />
        </div>
      </div>
      <div aria-hidden="true" className="hidden" data-slot="aui_sticky-prompt-edge" ref={promptEdgeRef} />
    </div>
  )
}
