/**
 * The two rows the Bots rail lists: one bot, and one group chat.
 *
 * Rows only. Both take their bot or room and their context-menu callbacks as
 * props and own no roster state, so the pane above them decides what to list
 * and the row decides only how it reads.
 */

import {
  atom,
  cn,
  Codicon,
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  GlyphSpinner,
  haptic,
  host,
  queryClient,
  RowButton,
  SessionStatusDot,
  SidebarRowLead,
  Tip,
  useI18n,
  useValue
} from '@hermes/plugin-sdk'
import { memo, useCallback, useEffect, useReducer, useRef, useSyncExternalStore } from 'react'

import { avatarColor, botAppearance, BotFace } from './avatar'
import { isBackfilledFacePng } from './avatar-image'
import {
  $botChatFocused,
  $focusedBotOwner,
  $pendingBotOpen,
  $selectedRosterKey,
  focusedRosterOwner,
  saveSelectedRosterBot
} from './bot-state'
import { ensureBotMetadata, ensureBotProfile } from './canonical-chat'
import {
  $botAttention,
  $botMeta,
  $lastRoster,
  botActivitySession,
  botAttentionHint,
  botHandle,
  botRosterKey,
  botSelectionKey,
  botSourceStatus,
  isDefaultBot,
  newBotChat,
  ROSTER_KEY,
  saveBotMeta
} from './data'
import { $groupChats, $groupChatWorkspace } from './group-chat'
import { botGroups, groupLastActivity } from './group-membership'
import { toggleGroupChatPinned } from './group-pin'
import { $activeGroupMemberKeys } from './group-presence'
import { fallbackSelectionAfterHide } from './hidden-bots'
import { useBots } from './i18n'
import { displayName, stripPreviewMarkdown } from './labels'
import { duplicateBot } from './profile-ops'
import { botRecentSession, openBotRecentSession } from './recent-session'
import { botUnreadConnection, botUnreadProfile } from './remote-roster'
import { openRosterBot } from './roster-actions'
import { botRosterMeta, botWorkspaceOwnerKey, setBotsWorkspaceOwner } from './routing'
import { rowAge } from './row-age'
import {
  A2A_PREFIX_RE,
  botCanonicalSessionId,
  botRowOwnsWorkspace,
  previewKind,
  WORKER_ACTIVE_WINDOW_S,
  workerActiveAt
} from './row-helpers'
import { openBotScreen, toggleBotScreenAutoOpen } from './screen-open'
import type { GroupMember, RosterRow } from './types'
import {
  $botSections,
  $draggingBot,
  BOT_DRAG_MIME,
  botSectionId,
  groupChatSectionId,
  groupDragKey,
  moveBotsToSection,
  moveGroupChatsToSection
} from './user-sections'

interface ListenableStore {
  listen: (listener: () => void) => () => void
}

const $idleTurn = atom(false)
const $noConnection = atom<null | string>(null)

/** Subscribe to one or more stores and re-render only when the derived value
 *  for this row changes (Object.is), instead of on every roster-wide flip. */
function useDerivedValue<T>(stores: readonly ListenableStore[], select: () => T): T {
  const storesRef = useRef(stores)
  storesRef.current = stores

  const subscribe = useCallback((onStoreChange: () => void) => {
    const unsubs = storesRef.current.map(store => store.listen(onStoreChange))

    return () => {
      for (const unsub of unsubs) {
        unsub()
      }
    }
  }, [])

  return useSyncExternalStore(subscribe, select, select)
}

/** This bot is answering: in a group turn, or as the focused owner of a busy turn. */
function isBotThinking(bot: RosterRow, rosterKey: string, turnBusy: boolean, activeConnectionId: string): boolean {
  if ($activeGroupMemberKeys.get().has(rosterKey)) {
    return true
  }

  if (!turnBusy) {
    return false
  }

  const owner = focusedRosterOwner($focusedBotOwner.get())
  const botConnectionId = bot.connectionId || (bot.remoteSource ? '' : activeConnectionId)

  return Boolean(
    owner?.authoritative && owner.connectionId && owner.name === bot.name && owner.connectionId === botConnectionId
  )
}

// ── bot row ──────────────────────────────────────────────────────────────────

interface BotRowProps {
  bot: RosterRow
  onDelete: (bot: RosterRow) => void
  onEdit: (bot: RosterRow) => void
  onGroup: (bot: RosterRow) => void
  /** Opens the New section dialog; the bot is filed into it on create. */
  onNewSection: (bot: RosterRow) => void
  showHandle?: boolean
}

function formatBotRowTooltip(label: string, handle: string, gatewayLabel: string, statusLabel: string): string {
  const dedupedGateway =
    gatewayLabel && gatewayLabel.trim().toLowerCase() === label.trim().toLowerCase() ? '' : gatewayLabel

  return [label, `@${handle}`, dedupedGateway, statusLabel].filter(Boolean).join(' · ')
}

function botChatPresentation(bot: RosterRow, available: boolean) {
  // A missing answer isn't an empty Bot Chat. Only a confirmed null should
  // show a draft, and a side session must never stand in for the remote chat.
  const unknown = bot.remoteSource && (bot.retained || !available || bot.canonical_session === undefined)
  const canonicalSessionId = botCanonicalSessionId(bot)
  const connectionId = botUnreadConnection(bot)
  const remoteStatus = unknown || bot.remoteTurn === 'unknown' ? 'idle' : bot.remoteTurn

  return {
    canonicalSessionId,
    ownerMarker: connectionId && bot.canonical_session?.id
      ? { connectionId, profile: botUnreadProfile(bot), id: bot.canonical_session.id }
      : undefined,
    previewSession: bot.canonical_session || (bot.remoteSource ? null : bot.last_session),
    remoteStatus: remoteStatus ?? (bot.remoteSource && canonicalSessionId ? ('idle' as const) : undefined)
  }
}

export const BotRow = memo(function BotRow({ bot, onDelete, onEdit, onGroup, onNewSection, showHandle }: BotRowProps) {
  const { t } = useI18n()
  const b = useBots()
  // The worker pulse expires by the clock, and a memoized row no longer renders
  // with the pane: render once more when the current pulse runs out.
  const [, expirePulse] = useReducer((n: number) => n + 1, 0)
  const workerSeenAt = bot.worker_session?.last_active || 0

  useEffect(() => {
    const left = (workerSeenAt + WORKER_ACTIVE_WINDOW_S) * 1000 - Date.now()

    if (left <= 0) {
      return
    }

    const timer = window.setTimeout(expirePulse, left + 50)

    return () => window.clearTimeout(timer)
  }, [workerSeenAt])

  const rosterKey = botRosterKey(bot)
  const selectionKey = botSelectionKey(bot)
  const activeConnectionId = String(useValue(host.state.connectionId || $noConnection) || 'local').trim()
  const busyStore = host.state.busy || $idleTurn

  // Highlight follows the chat on screen (focused session's owner), not the
  // gateway socket's home — a focused tab doesn't swap the socket, and on the
  // old keying the wrong bot stayed highlighted while you read another's chat.
  // A selected group chat suppresses every bot-row highlight: the group row
  // owns the selection then (#88979).
  // The highlight follows whoever owns the MAIN workspace. While a chat owns
  // it, that chat's profile wins (a stale roster click must not key the
  // highlight to a bot you are not reading). With no focused chat, the
  // source-qualified selection is the owner — and it is the only rule that
  // can highlight a remote row, which has no focusable local chat.
  const isActive = useDerivedValue(
    [$focusedBotOwner, $selectedRosterKey, $botChatFocused, $groupChatWorkspace],
    () =>
      botRowOwnsWorkspace(
        bot,
        $groupChatWorkspace.get(),
        $botChatFocused.get(),
        focusedRosterOwner($focusedBotOwner.get()),
        $selectedRosterKey.get()
      )
  )
  const isOpening = useDerivedValue([$pendingBotOpen], () => $pendingBotOpen.get()?.key === rosterKey)
  const meta = useDerivedValue([$botMeta], () => botRosterMeta(bot, $botMeta.get()) ?? null)
  const hidden = Boolean(meta?.hidden)
  const pinned = Boolean(meta?.pinned)
  const currentSectionId = useDerivedValue([$botMeta], () => botSectionId(bot, $botMeta.get()))
  const sourceStatus = botSourceStatus(bot)
  const groups = botGroups(meta)
  const { canonicalSessionId, ownerMarker, previewSession, remoteStatus } = botChatPresentation(
    bot,
    sourceStatus.available
  )

  const { shape, color, image } = botAppearance(bot.name, meta)
  // Keep user photos/pets. Drop the 160px SVG backfill so the math face can move.
  const photo = Boolean(image && !isBackfilledFacePng(image))
  const activitySession = botActivitySession(bot)
  // A live kanban/tool worker gates only the pulse/mood (#90268). The age is
  // the last time the bot did ANYTHING — chat or delegated worker run — so a
  // delegate-only specialist that ran all day no longer snaps back to "11d"
  // the moment the 150 s liveness window lapses (#105874). An absent
  // worker_session (past the gateway's 20-row window) degrades to chat age.
  const workerActive = workerActiveAt(bot)
  const rowAgeTs = Math.max(activitySession?.last_active || 0, bot.worker_session?.last_active || 0)

  const thinking = useDerivedValue([$focusedBotOwner, busyStore, $activeGroupMemberKeys], () =>
    isBotThinking(bot, rosterKey, busyStore.get(), activeConnectionId)
  )
  const botMood = thinking ? 'think' : workerActive ? 'work' : 'idle'

  // Needs-attention badge (#93091 item 3): background failures record under
  // the selection key (group turns) or the route key (relay deliveries) —
  // check both. Local/unannotated rows carry no connectionId, so their relay
  // failures live under `<activeConnectionId>::<name>` — resolve that shape
  // too or active-gateway bots never badge. Hidden bots keep their entry;
  // hiding is display-only.
  const attention = useDerivedValue([$botAttention], () => {
    const attentionByKey = $botAttention.get()

    return (
      attentionByKey[selectionKey] ||
      attentionByKey[rosterKey] ||
      attentionByKey[`${bot?.connectionId || activeConnectionId}::${bot?.name || 'default'}`] ||
      null
    )
  })

  // WHO sent the last message (bot-to-bot DM vs human) — the full stored
  // history lives in the canonical chat, not inline.
  // Preview identity must match click identity (#88200): when the backend
  // resolved the pinned canonical chat, preview THAT session — not the
  // profile's most recent (but unrelated) activity. Liveness checks above
  // keep last_session semantics: any recent activity means the bot is alive.
  const { fromBot } = previewKind(previewSession?.preview, $lastRoster.get(), bot.connectionId)

  // DM previews read like DMs: strip the delivery prefix, keep the message.
  const displayPreview = stripPreviewMarkdown(
    fromBot ? (previewSession?.preview || '').replace(A2A_PREFIX_RE, '').trim() || '…' : previewSession?.preview || ''
  )

  const handle = botHandle(bot.name, bot)
  const gatewayLabel = bot.connectionLabel || (bot.connectionId === 'local' ? b.bot.thisDevice : '')
  const showDetailsRow = Boolean(showHandle || displayPreview || fromBot)

  const rowTooltip = formatBotRowTooltip(displayName(bot, meta), handle, gatewayLabel, sourceStatus.label)

  const warm = () => {
    // Multi-source row: pre-dial the agent's OWN source (feature-detected).
    if (bot.sourceScoped && typeof host.warmAgent === 'function') {
      try {
        host.warmAgent(bot.connectionId, bot.name)
      } catch {
        /* warm is best-effort */
      }

      return
    }

    if (typeof host.warmProfile !== 'function') {
      return
    }

    try {
      host.warmProfile(bot.name)
    } catch {
      /* warm is best-effort */
    }
  }

  // Rows and Active Now share the exact-owner open path; only that path may
  // activate a source and resolve the canonical Bot Chat. ⌘/⌃-click opens
  // the Bot Chat as a stacked tab beside the current one (same modifier the
  // Sessions rows honour) instead of replacing whatever main holds.
  const open = (event?: { ctrlKey?: boolean; metaKey?: boolean }) =>
    void openRosterBot(bot, { intent: event?.metaKey || event?.ctrlKey ? 'tab' : 'in-place' })

  // DRAG lives on the row button itself: it already takes pointer events, so
  // the click that opens the bot and the drag that files it are one element's
  // gestures. The drag carries the roster key under a private MIME type, so
  // only a section block can accept it.
  const sections = useValue($botSections)
  const dragging = useDerivedValue([$draggingBot], () => $draggingBot.get() === rosterKey)

  const row = (
    <RowButton
      aria-busy={isOpening || undefined}
      aria-label={rowTooltip}
      className={cn(
        'flex w-full min-w-0 max-w-full items-center gap-2.5 overflow-hidden rounded-md px-2 py-2 text-left transition-colors',
        'hover:bg-(--chrome-action-hover)',
        isActive && 'bg-(--ui-row-active-background)',
        // The row being dragged fades in place; the browser's drag image is
        // the row itself, so the ghost under the pointer is the full row.
        dragging && 'opacity-40'
      )}
      data-roster-key={rosterKey}
      draggable
      onClick={open}
      onDragEnd={() => $draggingBot.set(null)}
      onDragStart={event => {
        event.dataTransfer.setData(BOT_DRAG_MIME, rosterKey)
        event.dataTransfer.effectAllowed = 'move'
        $draggingBot.set(rosterKey)
      }}
      onPointerEnter={warm}
    >
      <div className={cn('shrink-0', !sourceStatus.available && 'grayscale opacity-60')}>
        <BotFace
          color={avatarColor(color, bot.name)}
          image={photo ? image : null}
          mood={botMood}
          name={bot.name}
          shape={shape}
          size={34}
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            {/* The session row's own lead cell, so a bot's name sits on the
                same left edge as every session name above it in the rail. */}
            <SidebarRowLead>
              <SessionStatusDot
                logicalSessionId={bot.canonical_session?.id}
                ownerMarker={ownerMarker}
                remoteStatus={remoteStatus}
                storedSessionId={canonicalSessionId}
              />
            </SidebarRowLead>
            {pinned ? (
              <Tip label={b.roster.pinned}>
                <Codicon className="shrink-0 text-[0.6875rem] text-(--ui-text-quaternary)" name="pinned" />
              </Tip>
            ) : null}
            {hidden ? (
              <Tip label={b.roster.hiddenFromRoster}>
                <Codicon className="shrink-0 text-[0.6875rem] text-(--ui-text-quaternary)" name="eye-closed" />
              </Tip>
            ) : null}
            <Tip label={rowTooltip}>
              <span className="min-w-0 truncate text-[0.8125rem] font-medium">{displayName(bot, meta)}</span>
            </Tip>
          </div>
          {attention ? (
            <Tip label={botAttentionHint(attention.reason)}>
              <Codicon
                aria-label={b.roster.needsAttention}
                className="shrink-0 text-[0.6875rem] text-ds-warning"
                name="warning"
              />
            </Tip>
          ) : null}
          {isOpening ? (
            <GlyphSpinner ariaLabel={b.bot.openingChat} className="shrink-0 text-xs text-(--ui-text-secondary)" />
          ) : null}
          {rowAgeTs ? (
            <span className="shrink-0 text-[0.6875rem] text-(--ui-text-quaternary)">
              {rowAge(rowAgeTs * 1000, t.sidebar.row)}
            </span>
          ) : null}
        </div>
        {showDetailsRow ? (
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-(--ui-text-tertiary)">
            {showHandle ? (
              <span className="shrink-0 font-mono text-[0.6875rem] text-(--ui-text-quaternary)">{`@${handle}`}</span>
            ) : null}
            {showHandle && displayPreview ? <span className="shrink-0 text-(--ui-text-quaternary)">·</span> : null}
            {displayPreview ? (
              <span className={cn('min-w-0 truncate', fromBot && 'italic')}>{displayPreview}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </RowButton>
  )

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => void openRosterBot(bot)}>{b.bot.openBotChat}</ContextMenuItem>
        <ContextMenuItem onSelect={() => void openRosterBot(bot, { intent: 'tab' })}>{b.bot.openBotChatInNewTab}</ContextMenuItem>
        <ContextMenuItem onSelect={() => openBotScreen(bot, meta)}>{b.screen.menu}</ContextMenuItem>
        <ContextMenuCheckboxItem
          checked={Boolean(meta?.screenAutoOpen)}
          onSelect={() => void toggleBotScreenAutoOpen(bot)}
        >
          {b.screen.autoOpenMenu}
        </ContextMenuCheckboxItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => {
            void ensureBotMetadata(bot)
              .then(current => {
                const pinned = Boolean(current.pinned)
                void saveBotMeta(bot, {
                  pinned: !pinned
                })
                host.notify({
                  kind: 'info',
                  message: pinned
                    ? b.bot.unpinnedToast(displayName(bot, current))
                    : b.bot.pinnedToast(displayName(bot, current))
                })
              })
              .catch(error => host.notifyError?.(error, b.bot.metadataLoadFailed))
          }}
        >
          {pinned ? b.bot.unpin : b.bot.pinToTop}
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            void ensureBotMetadata(bot)
              .then(current => {
                const hidden = Boolean(current.hidden)
                void saveBotMeta(bot, {
                  hidden: !hidden
                })

                if (!hidden) {
                  fallbackSelectionAfterHide(botSelectionKey(bot))
                }

                host.notify({
                  kind: 'info',
                  message: hidden
                    ? b.bot.unhiddenToast(displayName(bot, current))
                    : b.bot.hiddenToast(displayName(bot, current))
                })
              })
              .catch(error => host.notifyError?.(error, b.bot.metadataLoadFailed))
          }}
        >
          {hidden ? b.bot.unhide : b.bot.hide}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() =>
            void ensureBotProfile(bot)
              .then(onEdit)
              .catch(error => host.notifyError?.(error, b.bot.loadFailed))
          }
        >
          {b.bot.editMenu}
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() =>
            void ensureBotMetadata(bot)
              .then(() => onGroup(bot))
              .catch(error => host.notifyError?.(error, b.bot.groupsLoadFailed))
          }
        >
          {groups.length ? b.bot.groupsMenu(groups.join(', ')) : b.bot.manageGroups}
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => {
            host.notify({
              kind: 'info',
              message: `Duplicating ${displayName(bot, meta)}…`
            })
            duplicateBot(bot, $lastRoster.get())
              .then(name => {
                queryClient.invalidateQueries({
                  queryKey: ROSTER_KEY
                })
                host.notify({
                  kind: 'success',
                  message: `Created ${name} — full copy of ${bot.name}`
                })
              })
              .catch(err => host.notifyError(err, b.bot.duplicateFailed))
          }}
        >
          {b.bot.duplicate}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => {
            saveSelectedRosterBot(bot)
            setBotsWorkspaceOwner(botWorkspaceOwnerKey(bot), bot)
            newBotChat(bot)
          }}
        >
          {b.bot.newChatWith}
        </ContextMenuItem>
        {/* Click-to-latest (#93054): the freshest listed session — a cron run,
            a delegated job, a side thread — without moving the row click off
            the canonical Bot Chat. */}
        <ContextMenuItem disabled={!botRecentSession(bot)} onSelect={() => void openBotRecentSession(bot)}>
          Open recent session
        </ContextMenuItem>
        <ContextMenuSeparator />
        {/* Filing. Membership is one field on the bot's meta (`sectionId`), so
            this is a one-field write and no list anywhere has to be kept in
            sync with it. */}
        <ContextMenuSub>
          <ContextMenuSubTrigger>{b.sections.moveTo}</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {sections.map(section => (
              <ContextMenuItem
                disabled={section.id === currentSectionId}
                key={section.id}
                onSelect={() => void moveBotsToSection([bot], section.id)}
              >
                <Codicon className="mr-1.5" name="folder" />
                {section.name}
              </ContextMenuItem>
            ))}
            {sections.length ? <ContextMenuSeparator /> : null}
            <ContextMenuItem onSelect={() => onNewSection(bot)}>
              <Codicon className="mr-1.5" name="new-folder" />
              {b.sections.newSectionEllipsis}
            </ContextMenuItem>
            {currentSectionId ? (
              <ContextMenuItem onSelect={() => void moveBotsToSection([bot], null)}>
                <Codicon className="mr-1.5" name="inbox" />
                {b.sections.removeFromSection}
              </ContextMenuItem>
            ) : null}
          </ContextMenuSubContent>
        </ContextMenuSub>
        {isDefaultBot(bot) ? null : <ContextMenuSeparator />}
        {isDefaultBot(bot) ? null : (
          <ContextMenuItem onSelect={() => onDelete(bot)} variant="destructive">
            {t.common.delete}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
})

/** One group chat as one quiet roster row. The room owns one visual identity;
 *  member details stay in its tooltip and workspace instead of competing
 *  with bot avatars in the narrow sidebar. */
interface GroupRowProps {
  active: boolean
  group: string
  members: GroupMember[]
  needsYou: boolean
  onDisband: (room: { members: GroupMember[]; name: string }) => void
  /** Opens the New section dialog; the group is filed into it on create. */
  onNewSection: (group: string) => void
  onOpen: (group: string) => void
}

export function GroupRow({ active, group, members, needsYou, onOpen, onDisband, onNewSection }: GroupRowProps) {
  const { t } = useI18n()
  const b = useBots()
  const rooms = useValue($groupChats)
  const sections = useValue($botSections)
  const currentSectionId = groupChatSectionId(group, rooms)

  const room = rooms[group] || {
    log: []
  }

  const log = Array.isArray(room.log) ? room.log : []
  const last = log.length ? log[log.length - 1] : null
  const lastAt = groupLastActivity(room)
  // Room previews speak the same handle vocabulary as the roster, mentions
  // and the group prompt: the primary profile is @hermes, not @default.
  const lastFrom = last?.from?.name || ''

  const lastHandle = botHandle(
    lastFrom || 'bot',
    members.find(member => member?.name === lastFrom)
  )

  const preview = last
    ? `${last.from?.kind === 'user' ? b.group.you : `@${lastHandle}`}: ${stripPreviewMarkdown(last.text) || '…'}`
    : b.group.memberCount(members.length)

  const availableMembers = members.filter(member => botSourceStatus(member).available).length
  const availabilityLabel = b.group.availableCount(availableMembers, members.length)

  // Same drag contract as a bot row, under the group's own key shape so a
  // drop zone can tell which kind landed without decoding roster keys.
  const dragKey = groupDragKey(group)
  const dragging = useDerivedValue([$draggingBot], () => $draggingBot.get() === dragKey)

  const row = (
    <RowButton
      aria-label={`${group}, ${b.group.memberCount(members.length)}, ${availabilityLabel}`}
      className={cn(
        'flex w-full min-w-0 max-w-full items-center gap-2.5 overflow-hidden rounded-md px-2 py-2 text-left transition-colors',
        'hover:bg-(--chrome-action-hover)',
        active && 'bg-(--ui-row-active-background)',
        dragging && 'opacity-40'
      )}
      draggable
      onClick={() => {
        haptic('tap')
        onOpen(group)
      }}
      onDragEnd={() => $draggingBot.set(null)}
      onDragStart={event => {
        event.dataTransfer.setData(BOT_DRAG_MIME, dragKey)
        event.dataTransfer.effectAllowed = 'move'
        $draggingBot.set(dragKey)
      }}
    >
      <div className="relative flex w-[34px] shrink-0 items-center justify-center">
        {room.image ? (
          <img
            alt=""
            className={cn(
              'size-8 rounded-md object-cover ring-1 ring-(--ui-stroke-tertiary)',
              availableMembers === 0 && 'grayscale opacity-60'
            )}
            src={room.image}
          />
        ) : (
          <span
            className={cn(
              'flex size-8 items-center justify-center rounded-md bg-(--chrome-action-hover) text-(--ui-text-tertiary)',
              availableMembers === 0 && 'opacity-60'
            )}
          >
            <Codicon name="organization" />
          </span>
        )}
        {members.length > 0 && availableMembers < members.length ? (
          <Tip label={availabilityLabel}>
            <span
              aria-label={availabilityLabel}
              className="absolute -bottom-0.5 -right-0.5 flex size-4 items-center justify-center rounded-full bg-(--ui-bg-primary) text-[0.625rem] text-ds-warning ring-1 ring-(--ui-stroke-tertiary)"
            >
              <Codicon name="debug-disconnect" />
            </span>
          </Tip>
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium">{group}</span>
          {room.pinned ? (
            <Tip label={b.roster.pinned}>
              <Codicon className="shrink-0 text-[0.6875rem] text-(--ui-text-quaternary)" name="pinned" />
            </Tip>
          ) : null}
          {needsYou ? (
            <Tip label={b.group.needsYourInput}>
              <Codicon aria-label={b.roster.needsInput} className="shrink-0 text-(--ui-accent)" name="question" />
            </Tip>
          ) : null}
          {lastAt ? (
            <span className="shrink-0 text-[0.6875rem] text-(--ui-text-quaternary)">
              {rowAge(lastAt, t.sidebar.row)}
            </span>
          ) : null}
        </div>
        <div className="min-w-0 truncate text-xs text-(--ui-text-tertiary)">{preview}</div>
      </div>
    </RowButton>
  )

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onOpen(group)}>{b.canonical.openGroup}</ContextMenuItem>
        <ContextMenuSeparator />
        {/* Same affordance as a bot row's pin; pinned rooms lead the roster
            band, and the flag lives on the room record. */}
        <ContextMenuItem
          onSelect={() => {
            const pinned = toggleGroupChatPinned(group)

            if (pinned !== null) {
              host.notify({ kind: 'info', message: pinned ? b.group.groupPinned(group) : b.group.groupUnpinned(group) })
            }
          }}
        >
          {room.pinned ? b.group.unpinGroup : b.group.pinGroup}
        </ContextMenuItem>
        {/* Filing — the same submenu a bot row gets, driving the room-record
            assignment instead of profile meta. */}
        <ContextMenuSub>
          <ContextMenuSubTrigger>{b.sections.moveTo}</ContextMenuSubTrigger>
          <ContextMenuSubContent>
            {sections.map(section => (
              <ContextMenuItem
                disabled={section.id === currentSectionId}
                key={section.id}
                onSelect={() => moveGroupChatsToSection([group], section.id)}
              >
                <Codicon className="mr-1.5" name="folder" />
                {section.name}
              </ContextMenuItem>
            ))}
            {sections.length ? <ContextMenuSeparator /> : null}
            <ContextMenuItem onSelect={() => onNewSection(group)}>
              <Codicon className="mr-1.5" name="new-folder" />
              {b.sections.newSectionEllipsis}
            </ContextMenuItem>
            {currentSectionId ? (
              <ContextMenuItem onSelect={() => moveGroupChatsToSection([group], null)}>
                <Codicon className="mr-1.5" name="inbox" />
                {b.sections.removeFromSection}
              </ContextMenuItem>
            ) : null}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSeparator />
        <ContextMenuItem
          className="text-destructive focus:text-destructive"
          onSelect={() =>
            onDisband({
              name: group,
              members
            })
          }
        >
          {b.group.disbandAction}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
