#!/usr/bin/env node
// Equivalence check comparing Hermes Desktop on `main` (base) vs `perf/chat-switch-smooth`
// (candidate) across real, large, empty, messy, and streaming chat-switching scenarios.
//
// Always runs isolated Electron instances with `seedConfig: false` against fresh
// throwaway synthetic HERMES_HOME temp directories — NEVER reads or writes `~/.hermes`.
//
// Usage:
//   node perf/chat_switch_equivalence.mjs \
//     --base-dir /path/to/main \
//     --cand-dir /path/to/worktree \
//     [--skip-base-build] [--skip-cand-build]

import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CAND_DIR = resolve(HERE, '..')

function parseArgs(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) continue
    const [k, v] = arg.slice(2).split(/=(.*)/s)
    if (v !== undefined) flags[k] = v
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i]
    else flags[k] = true
  }
  return flags
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function processBirth(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number.parseInt(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19], 10)
  } catch {
    return null
  }
}

function stopTempGateway(home) {
  try {
    const record = JSON.parse(readFileSync(join(home, 'gateway.pid'), 'utf8'))
    const pid = record?.pid
    if (record?.kind !== 'hermes-gateway' || !Number.isInteger(pid) || pid <= 0) return
    if (realpathSync.native(String(record.hermes_home)) !== realpathSync.native(home)) return
    const birth = processBirth(pid)
    if (!Number.isFinite(birth) || !Number.isFinite(record.start_time) || Math.abs(birth - record.start_time) > 200) return
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already exited
    }
  } catch {
    // no pid file
  }
}

function createSeededTempHome(repoRoot) {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-chat-switch-eq-'))
  const seeded = spawnSync(
    'python3',
    [join(HERE, 'seed_chat_bench_db.py'), '--hermes-home', dir, '--chats', '6', '--turns', '25', '--extra-rows', '40'],
    { encoding: 'utf8', cwd: repoRoot }
  )
  if (seeded.status !== 0) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`seed_chat_bench_db.py failed: ${seeded.stderr || seeded.stdout}`)
  }
  return { dir, meta: JSON.parse(seeded.stdout.trim()) }
}

async function waitOverlayGone(cdp, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const gone = await cdp.eval(`!document.querySelector('.portal-connecting-canvas')`)
    if (gone) return true
    await sleep(250)
  }
  return false
}

async function waitForSidebarRows(cdp, minCount = 4, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const n = await cdp.eval(`(() => {
      return Array.from(document.querySelectorAll('[data-slot="row-button"]'))
        .filter(b => b.textContent && b.textContent.includes('Bench Chat ')).length
    })()`)
    if (n >= minCount) return n
    await sleep(250)
  }
  return 0
}

const VIEWPORT_VISIBLE_HELPERS = `function isViewportMaskedOrInvisible(vp) {
  if (!vp) return true
  if (vp.closest('[data-session-switching], [data-pane-hidden], [aria-hidden="true"]')) return true
  const surface = vp.closest('[data-chat-surface]')
  let node = vp
  while (node) {
    const cs = getComputedStyle(node)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) <= 0) return true
    if (node === surface) break
    node = node.parentElement
  }
  return false
}`

async function clickSidebarChat(cdp, idx) {
  const label = `Bench Chat ${idx}: Pipeline Review`
  const marker = `BENCH_MARKER_${idx}_T24`
  const res = await cdp.eval(`new Promise(resolve => {
    ${VIEWPORT_VISIBLE_HELPERS}
    const btns = Array.from(document.querySelectorAll('[data-slot="row-button"]'))
    const btn = btns.find(b => b.textContent && b.textContent.includes(${JSON.stringify(label)}))
    if (btn) btn.click()
    else location.hash = '#/bench-chat-' + ${idx}
    const maxPolls = 240
    let polls = 0
    const check = () => {
      const ws = document.querySelector('[data-session-anchor="workspace"]') || document
      const visibleVps = Array.from(ws.querySelectorAll('[data-slot="aui_thread-viewport"]'))
        .filter(vp => !vp.closest('[aria-hidden="true"], [data-pane-hidden]'))
      const vp = visibleVps[0] || null
      const masked = isViewportMaskedOrInvisible(vp)
      const text = vp?.textContent || ''
      const hasExpected = text.includes(${JSON.stringify(marker)})
      const timedOut = polls++ > maxPolls
      if ((hasExpected && !masked) || timedOut) {
        const activeRow = Array.from(document.querySelectorAll('[data-slot="row-button"]'))
          .find(b => b.getAttribute('aria-current') === 'page' || b.getAttribute('data-active') === 'true' || b.closest('[data-active="true"]'))
        const rect = vp ? vp.getBoundingClientRect() : null
        const hitEl = rect && rect.width > 10 && rect.height > 10
          ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          : null
        const hitInHidden = Boolean(hitEl?.closest('[data-pane-hidden], [aria-hidden="true"]'))
        const hitInsideActiveVp = Boolean(vp && hitEl && vp.contains(hitEl))
        const focusInHidden = Boolean(document.activeElement?.closest?.('[data-pane-hidden], [aria-hidden="true"]'))
        const leakedOthers = []
        for (let other = 1; other <= 6; other++) {
          if (other !== ${idx} && text.includes('BENCH_MARKER_' + other + '_T24')) leakedOthers.push(other)
        }
        resolve({
          idx: ${idx},
          clickedRow: Boolean(btn),
          visibleViewportCount: visibleVps.length,
          hasExpected,
          masked,
          timedOut,
          leakedOthers,
          activeRowHasLabel: Boolean(activeRow?.textContent?.includes(${JSON.stringify(`Bench Chat ${idx}`)})),
          hitInHidden,
          hitInsideActiveVp,
          focusInHidden
        })
        return
      }
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })`)
  await sleep(220)
  return res
}

async function runSidebarAndScrollScenarios(cdp) {
  await waitForSidebarRows(cdp, 6)
  // Warm up chats 1..4 first, then visit sequence exercising warm & cold returns
  const sequence = [1, 2, 3, 4, 1, 2, 3, 1]
  const visits = []
  for (const idx of sequence) {
    visits.push(await clickSidebarChat(cdp, idx))
  }

  // Scroll-position preservation on Chat 1: scroll up 800px, visit Chat 2, return to Chat 1
  await sleep(300)
  const beforeScroll = await cdp.eval(`(() => {
    const ws = document.querySelector('[data-session-anchor="workspace"]') || document
    const vp = Array.from(ws.querySelectorAll('[data-slot="aui_thread-viewport"]'))
      .find(el => !el.closest('[aria-hidden="true"], [data-pane-hidden]'))
    if (!vp) return null
    const targetTop = Math.max(0, vp.scrollHeight - vp.clientHeight - 800)
    vp.scrollTop = targetTop
    vp.dispatchEvent(new Event('scroll'))
    return {
      scrollTop: Math.round(vp.scrollTop),
      fromBottom: Math.round(vp.scrollHeight - vp.clientHeight - vp.scrollTop),
      maxScroll: Math.round(vp.scrollHeight - vp.clientHeight)
    }
  })()`)
  await sleep(200)
  await clickSidebarChat(cdp, 2)
  await sleep(250)
  await clickSidebarChat(cdp, 1)
  // Wait for scrollHeight & scrollTop to settle (base main remounts + async backfills)
  let prevMetric = ''
  let stable = 0
  for (let i = 0; i < 15; i++) {
    await sleep(200)
    const cur = await cdp.eval(`(() => {
      const ws = document.querySelector('[data-session-anchor="workspace"]') || document
      const vp = Array.from(ws.querySelectorAll('[data-slot="aui_thread-viewport"]'))
        .find(el => !el.closest('[aria-hidden="true"], [data-pane-hidden]'))
      return vp ? vp.scrollHeight + ':' + Math.round(vp.scrollTop) : ''
    })()`)
    if (cur && cur === prevMetric) {
      if (++stable >= 2) break
    } else {
      prevMetric = cur
      stable = 0
    }
  }
  const afterScroll = await cdp.eval(`(() => {
    const ws = document.querySelector('[data-session-anchor="workspace"]') || document
    const vp = Array.from(ws.querySelectorAll('[data-slot="aui_thread-viewport"]'))
      .find(el => !el.closest('[aria-hidden="true"], [data-pane-hidden]'))
    if (!vp) return null
    return {
      scrollTop: Math.round(vp.scrollTop),
      fromBottom: Math.round(vp.scrollHeight - vp.clientHeight - vp.scrollTop),
      maxScroll: Math.round(vp.scrollHeight - vp.clientHeight)
    }
  })()`)

  return { visits, beforeScroll, afterScroll }
}

async function revealAndInspectTile(cdp, sid, expectedMarker) {
  return cdp.eval(`new Promise(resolve => {
    ${VIEWPORT_VISIBLE_HELPERS}
    window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify(`session-tile:${sid}`)})
    const maxPolls = 180
    let polls = 0
    const check = () => {
      const vps = Array.from(document.querySelectorAll('[data-slot="aui_thread-viewport"]'))
        .filter(vp => !vp.closest('[aria-hidden="true"], [data-pane-hidden]'))
      const vp = expectedMarker
        ? vps.find(n => (n.textContent || '').includes(expectedMarker)) || null
        : vps[vps.length - 1] || null
      const masked = isViewportMaskedOrInvisible(vp)
      const ready = expectedMarker ? Boolean(vp && !masked) : Boolean(vp && !masked && polls > 4)
      const timedOut = polls++ > maxPolls
      if (ready || timedOut) {
        const text = (vp?.textContent || '').replace(/\\s+/g, ' ').trim()
        const rect = vp ? vp.getBoundingClientRect() : null
        const hitEl = rect && rect.width > 10 && rect.height > 10
          ? document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)
          : null
        const zone = vp?.closest('[data-tree-group]')
        const visibleInZone = zone
          ? Array.from(zone.querySelectorAll('[data-slot="aui_thread-viewport"]'))
              .filter(n => !n.closest('[aria-hidden="true"], [data-pane-hidden]')).length
          : vps.length
        const tailIdx = expectedMarker ? text.indexOf('Large turn 19') : -1
        resolve({
          sid: ${JSON.stringify(sid)},
          found: Boolean(vp),
          masked,
          timedOut,
          visibleInZone,
          codeBlocks: vp ? vp.querySelectorAll('pre').length : 0,
          hitInHidden: Boolean(hitEl?.closest('[data-pane-hidden], [aria-hidden="true"]')),
          hitInsideActiveVp: Boolean(vp && hitEl && vp.contains(hitEl)),
          focusInHidden: Boolean(document.activeElement?.closest?.('[data-pane-hidden], [aria-hidden="true"]')),
          hasMarker: expectedMarker ? text.includes(expectedMarker) : true,
          textSample: text.slice(0, 600),
          streamTail: tailIdx >= 0 ? text.slice(tailIdx) : '',
          textLen: text.length
        })
        return
      }
      requestAnimationFrame(check)
    }
    const expectedMarker = ${JSON.stringify(expectedMarker)}
    requestAnimationFrame(check)
  })`)
}

async function runEmptyAndMessyScenarios(cdp) {
  const longToken = 'X'.repeat(320)
  const messyMarkdown = [
    '## Messy Markdown — 日本語テスト',
    '',
    'Marker: `EQ_MESSY_MARKER_OK`',
    '',
    '- outer',
    '  - nested **bold** and *italic* and ~~strike~~',
    '    - deep `inline_code()`',
    '',
    '```json',
    '{"unicode": "café 🚀", "nested": [1, 2, 3]}',
    '```',
    '',
    '| col_a | col_b |',
    '|---|---|',
    '| alpha | βeta |',
    '| unclosed | backtick ` here |',
    ''
  ].join('\n')
  const messyMessages = [
    {
      id: 'messy-u0',
      role: 'user',
      timestamp: 1700000001000,
      parts: [{ type: 'text', text: `Messy input: 🚀 日本語テスト café naïve مرحبا ${longToken}` }]
    },
    {
      id: 'messy-w0',
      role: 'assistant',
      timestamp: 1700000001500,
      pending: false,
      parts: [
        { type: 'text', text: 'Checking messy outputs.' },
        {
          type: 'tool-call',
          toolCallId: 'messy-tc-1',
          toolName: 'terminal',
          args: { command: 'echo ""' },
          argsText: '{"command":"echo \\"\\""}',
          result: JSON.stringify({ success: true, output: '' })
        },
        {
          type: 'tool-call',
          toolCallId: 'messy-tc-2',
          toolName: 'terminal',
          args: { command: 'fail-cmd' },
          argsText: '{"command":"fail-cmd"}',
          result: JSON.stringify({ success: false, error: 'line1\nline2\nstderr: boom' })
        }
      ]
    },
    {
      id: 'messy-a0',
      role: 'assistant',
      timestamp: 1700000002000,
      pending: false,
      parts: [{ type: 'text', text: messyMarkdown }]
    }
  ]

  await cdp.eval(`(() => {
    const hook = window.__HERMES_SESSION_TILES__
    const open = (sid, rid, messages) => {
      hook.open(sid, 'center')
      hook.patch(sid, { runtimeId: rid })
      hook.update(rid, () => ({
        storedSessionId: sid, messages, branch: '', cwd: '', model: '', provider: '',
        reasoningEffort: '', serviceTier: '', fast: false, yolo: false, personality: '',
        busy: false, awaitingResponse: false, streamId: null, sawAssistantPayload: messages.length > 0,
        pendingBranchGroup: null, interrupted: false, interimBoundaryPending: false,
        needsInput: false, turnStartedAt: null, usage: null
      }))
    }
    open('eq-empty', 'eq-rt-empty', [])
    open('eq-messy', 'eq-rt-messy', ${JSON.stringify(messyMessages)})
    return true
  })()`)
  await sleep(250)

  const emptyRes = await revealAndInspectTile(cdp, 'eq-empty', null)
  await sleep(200)
  const messyRes = await revealAndInspectTile(cdp, 'eq-messy', 'EQ_MESSY_MARKER_OK')
  await sleep(200)

  await cdp.eval(`(() => {
    const hook = window.__HERMES_SESSION_TILES__
    hook.close('eq-empty')
    hook.close('eq-messy')
    window.__HERMES_LAYOUT_TREE__?.reveal?.('workspace')
    return true
  })()`)
  await sleep(250)

  return { empty: emptyRes, messy: messyRes }
}

async function runLargeAndStreamingScenarios(cdp) {
  await cdp.eval(`(() => {
    const hook = window.__HERMES_SESSION_TILES__
    const makeTurns = (sid, count) => {
      const msgs = []
      for (let i = 0; i < count; i++) {
        msgs.push({
          id: sid + '-u' + i, role: 'user', timestamp: 1700000100000 + i * 1000,
          parts: [{ type: 'text', text: 'Large turn ' + i + ' in ' + sid }]
        })
        msgs.push({
          id: sid + '-a' + i, role: 'assistant', timestamp: 1700000100500 + i * 1000, pending: false,
          parts: [
            {
              type: 'tool-call', toolCallId: sid + '-tc-' + i, toolName: 'read_file',
              args: { path: 'src/f' + i + '.ts' }, argsText: '{"path":"src/f' + i + '.ts"}',
              result: JSON.stringify({ success: true, output: 'ok-' + i })
            },
            { type: 'text', text: 'Result ' + i + ' EQ_LARGE_' + sid + '_T' + i + '\\n\\n\`\`\`ts\\nexport const v' + i + ' = ' + i + '\\n\`\`\`' }
          ]
        })
      }
      return msgs
    }
    const ids = ['eq-large-1', 'eq-large-2', 'eq-large-3', 'eq-large-4', 'eq-large-5', 'eq-large-6']
    let leader = null
    for (let idx = 0; idx < ids.length; idx++) {
      const sid = ids[idx]
      const rid = 'eq-rt-' + sid
      if (leader) hook.open(sid, 'center', 'session-tile:' + leader)
      else { leader = sid; hook.open(sid, 'center') }
      hook.patch(sid, { runtimeId: rid })
      const streaming = idx > 0
      const msgs = makeTurns(sid, 20)
      if (streaming) {
        msgs.push({
          id: rid + '-stream', role: 'assistant', timestamp: 1700000500000, pending: true,
          parts: [{ type: 'text', text: 'Stream start ' + sid + ':\\n' }]
        })
      }
      hook.update(rid, () => ({
        storedSessionId: sid, messages: msgs, branch: '', cwd: '', model: '', provider: '',
        reasoningEffort: '', serviceTier: '', fast: false, yolo: false, personality: '',
        busy: streaming, awaitingResponse: false, streamId: streaming ? rid + '-stream' : null,
        sawAssistantPayload: true, pendingBranchGroup: null, interrupted: false,
        interimBoundaryPending: false, needsInput: false, turnStartedAt: streaming ? Date.now() : null, usage: null
      }))
    }
    window.__EQ_IDS__ = ids
    return true
  })()`)
  await sleep(300)

  // Reveal all 6 once so tabs 2..6 are warm-hidden when tab 1 is active
  for (let i = 1; i <= 6; i++) {
    await revealAndInspectTile(cdp, `eq-large-${i}`, `EQ_LARGE_eq-large-${i}_T19`)
    await sleep(120)
  }
  const activeTab1 = await revealAndInspectTile(cdp, 'eq-large-1', 'EQ_LARGE_eq-large-1_T19')
  await sleep(150)

  // Drive deterministic streaming updates on hidden tabs 2..6 while typing into tab 1's composer
  await cdp.eval(`(() => {
    const hook = window.__HERMES_SESSION_TILES__
    const hiddenRids = ['eq-rt-eq-large-2', 'eq-rt-eq-large-3', 'eq-rt-eq-large-4', 'eq-rt-eq-large-5', 'eq-rt-eq-large-6']
    let tick = 0
    window.__EQ_STREAM_DONE__ = false
    const step = () => {
      tick += 1
      for (const rid of hiddenRids) {
        const sid = rid.slice('eq-rt-'.length)
        hook.update(rid, prev => {
          const messages = prev.messages.map(m => {
            if (m.id !== prev.streamId) return m
            const parts = m.parts.slice()
            if (tick === 8) {
              parts.push({
                type: 'tool-call', toolCallId: rid + '-bg-tool', toolName: 'terminal',
                args: { command: 'check' }, argsText: '{"command":"check"}'
              })
            } else if (tick === 16) {
              const ti = parts.findIndex(p => p.type === 'tool-call' && p.toolCallId === rid + '-bg-tool')
              if (ti >= 0) parts[ti] = { ...parts[ti], result: JSON.stringify({ success: true, output: 'BG_TOOL_OK_' + sid }) }
              parts.push({ type: 'text', text: '' })
            } else {
              const piece = tick === 24 ? ' STREAM_DONE_' + sid + '_TICK_24' : ' chunk-' + tick
              const last = parts[parts.length - 1]
              if (last && last.type === 'text') parts[parts.length - 1] = { type: 'text', text: last.text + piece }
              else parts.push({ type: 'text', text: piece })
            }
            return { ...m, parts, pending: tick < 24 }
          })
          return { ...prev, messages, busy: tick < 24, streamId: tick < 24 ? prev.streamId : null }
        })
      }
      if (tick < 24) setTimeout(step, 30)
      else window.__EQ_STREAM_DONE__ = true
    }
    setTimeout(step, 30)
    return true
  })()`)

  // Focus composer on tab 1 and type a deterministic string while tabs 2..6 stream in the background
  const draftText = 'Draft check: alpha-beta 123 — no dropped chars!'
  await cdp.eval(`(() => {
    const inputs = Array.from(document.querySelectorAll('[data-slot="composer-rich-input"]'))
    const el = inputs.find(n => !n.closest('[aria-hidden="true"], [data-pane-hidden]'))
    if (el) el.focus()
    return Boolean(el)
  })()`)
  for (const ch of draftText) {
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch })
    await sleep(18)
  }

  // Wait for background stream completion
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (await cdp.eval(`Boolean(window.__EQ_STREAM_DONE__)`)) break
    await sleep(100)
  }
  await sleep(200)

  const draftBeforeSwitch = await cdp.eval(`(() => {
    const inputs = Array.from(document.querySelectorAll('[data-slot="composer-rich-input"]'))
    const el = inputs.find(n => !n.closest('[aria-hidden="true"], [data-pane-hidden]'))
    return (el?.textContent || '').trim()
  })()`)

  // Reveal every background-streamed tab 2..6 and verify exact final streamed marker + zero cross-leak
  const streamedReveals = []
  for (let i = 2; i <= 6; i++) {
    const sid = `eq-large-${i}`
    const inspect = await revealAndInspectTile(cdp, sid, `STREAM_DONE_${sid}_TICK_24`)
    streamedReveals.push(inspect)
    await sleep(140)
  }

  // Return to tab 1 and verify draft survived switches
  await revealAndInspectTile(cdp, 'eq-large-1', 'EQ_LARGE_eq-large-1_T19')
  await sleep(180)
  const draftAfterSwitch = await cdp.eval(`(() => {
    const inputs = Array.from(document.querySelectorAll('[data-slot="composer-rich-input"]'))
    const el = inputs.find(n => !n.closest('[aria-hidden="true"], [data-pane-hidden]'))
    return (el?.textContent || '').trim()
  })()`)

  await cdp.eval(`(() => {
    const hook = window.__HERMES_SESSION_TILES__
    for (const sid of window.__EQ_IDS__ || []) hook.close(sid)
    window.__HERMES_LAYOUT_TREE__?.reveal?.('workspace')
    return true
  })()`)
  await sleep(250)

  return { activeTab1, draftBeforeSwitch, draftAfterSwitch, streamedReveals }
}

async function captureBuildSnapshot(repoDir, { port, skipBuild, label }) {
  const desktopDir = join(repoDir, 'apps/desktop')
  const launchUrl = pathToFileURL(join(desktopDir, 'scripts/perf/lib/launch.mjs')).href
  const { buildProdRenderer, startIsolatedInstance } = await import(launchUrl)

  if (!existsSync(join(desktopDir, 'build/install-stamp.json'))) {
    const stamped = spawnSync(process.execPath, [join(desktopDir, 'scripts/write-build-stamp.mjs')], {
      cwd: desktopDir,
      stdio: 'inherit'
    })
    if (stamped.status !== 0) throw new Error(`${label}: write-build-stamp exited ${stamped.status}`)
  }

  if (!skipBuild) {
    console.log(`[eq:${label}] building prod renderer (VITE_PERF_PROBE=1)...`)
    await buildProdRenderer()
  }

  const seeded = createSeededTempHome(repoDir)
  let instance = null
  const pageErrors = []

  try {
    console.log(`[eq:${label}] launching isolated Electron (port=${port}, seedConfig=false)...`)
    instance = await startIsolatedInstance({
      port,
      prod: true,
      seedConfig: false,
      hermesHome: seeded.dir,
      settleMs: 3000
    })
    const { cdp } = instance
    await cdp.send('Runtime.enable')
    await waitOverlayGone(cdp)
    await sleep(600)

    // Attach uncaught error collector
    await cdp.eval(`(() => {
      window.__EQ_ERRORS__ = []
      window.addEventListener('error', e => window.__EQ_ERRORS__.push(String(e.message || e.error)))
      window.addEventListener('unhandledrejection', e => window.__EQ_ERRORS__.push(String(e.reason)))
      return true
    })()`)

    const sidebar = await runSidebarAndScrollScenarios(cdp)
    const emptyMessy = await runEmptyAndMessyScenarios(cdp)
    const largeStreaming = await runLargeAndStreamingScenarios(cdp)
    const capturedErrors = JSON.parse(await cdp.eval(`JSON.stringify(window.__EQ_ERRORS__ || [])`))
    pageErrors.push(...capturedErrors)

    return { label, sidebar, emptyMessy, largeStreaming, pageErrors }
  } finally {
    if (instance) {
      if (typeof instance.teardown !== 'function') {
        throw new Error(`[eq:${label}] isolated instance is missing teardown()`)
      }
      await Promise.resolve(instance.teardown())
    }
    stopTempGateway(seeded.dir)
    await sleep(400)
    rmSync(seeded.dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
}

function compareSnapshots(base, cand) {
  const failures = []
  const assertEq = (path, a, b) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      failures.push(`${path}: base=${JSON.stringify(a)} !== cand=${JSON.stringify(b)}`)
    }
  }
  const assertTrue = (path, cond, detail) => {
    if (!cond) failures.push(`${path}: ${detail}`)
  }

  assertEq('pageErrors', base.pageErrors, cand.pageErrors)
  assertTrue('cand.pageErrors', cand.pageErrors.length === 0, `unexpected errors: ${JSON.stringify(cand.pageErrors)}`)

  // 1. Sidebar switches + hidden-pane isolation
  assertEq('sidebar.visits.length', base.sidebar.visits.length, cand.sidebar.visits.length)
  for (let i = 0; i < cand.sidebar.visits.length; i++) {
    const bv = base.sidebar.visits[i]
    const cv = cand.sidebar.visits[i]
    assertEq(`sidebar.visit[${i}].hasExpected`, bv.hasExpected, cv.hasExpected)
    assertEq(`sidebar.visit[${i}].visibleViewportCount`, bv.visibleViewportCount, cv.visibleViewportCount)
    assertEq(`sidebar.visit[${i}].leakedOthers`, bv.leakedOthers, cv.leakedOthers)
    assertEq(`sidebar.visit[${i}].activeRowHasLabel`, bv.activeRowHasLabel, cv.activeRowHasLabel)
    assertTrue(`sidebar.visit[${i}].candHasExpected`, cv.hasExpected, 'missing expected marker')
    assertTrue(`sidebar.visit[${i}].candNotMasked`, !cv.masked && !cv.timedOut, `masked=${cv.masked}, timedOut=${cv.timedOut}`)
    assertTrue(`sidebar.visit[${i}].baseNotTimedOut`, !bv.masked && !bv.timedOut, `base masked=${bv.masked}, timedOut=${bv.timedOut}`)
    assertTrue(`sidebar.visit[${i}].candHitIsolation`, !cv.hitInHidden && cv.hitInsideActiveVp, 'hit-test missed active viewport')
    assertTrue(`sidebar.visit[${i}].candNoHiddenFocus`, !cv.focusInHidden, 'focus trapped in hidden layer')
  }

  // 2. Scroll preservation on warm sidebar revisit (cand must preserve within <= 40px AND be no worse than base)
  const baseBefore = base.sidebar.beforeScroll
  const baseAfter = base.sidebar.afterScroll
  const candBefore = cand.sidebar.beforeScroll
  const candAfter = cand.sidebar.afterScroll
  assertTrue('scroll.metricsPresent', Boolean(baseBefore && baseAfter && candBefore && candAfter), 'missing scroll metrics')
  if (baseBefore && baseAfter && candBefore && candAfter) {
    const baseDrift = Math.min(
      Math.abs(baseAfter.fromBottom - baseBefore.fromBottom),
      Math.abs(baseAfter.scrollTop - baseBefore.scrollTop)
    )
    const candDrift = Math.min(
      Math.abs(candAfter.fromBottom - candBefore.fromBottom),
      Math.abs(candAfter.scrollTop - candBefore.scrollTop)
    )
    assertTrue(
      'cand.scroll.preserved',
      candAfter.fromBottom > 400 && candDrift <= 40,
      `cand scrollTop ${candBefore.scrollTop}->${candAfter.scrollTop}, fromBottom ${candBefore.fromBottom}->${candAfter.fromBottom}, drift=${candDrift} (base drift=${baseDrift})`
    )
    assertTrue(
      'cand.scroll.notWorseThanBase',
      candDrift <= Math.max(baseDrift, 40),
      `candDrift=${candDrift} > baseDrift=${baseDrift}`
    )
  }

  // 3. Empty & messy inputs
  for (const key of ['empty', 'messy']) {
    const b = base.emptyMessy[key]
    const c = cand.emptyMessy[key]
    assertEq(`emptyMessy.${key}.found`, b.found, c.found)
    assertEq(`emptyMessy.${key}.visibleInZone`, b.visibleInZone, c.visibleInZone)
    assertEq(`emptyMessy.${key}.codeBlocks`, b.codeBlocks, c.codeBlocks)
    assertEq(`emptyMessy.${key}.hasMarker`, b.hasMarker, c.hasMarker)
    assertEq(`emptyMessy.${key}.textSample`, b.textSample, c.textSample)
    assertTrue(`emptyMessy.${key}.candVisible`, !c.masked && !c.timedOut, `masked=${c.masked}, timedOut=${c.timedOut}`)
    assertTrue(`emptyMessy.${key}.baseVisible`, !b.masked && !b.timedOut, `base masked=${b.masked}, timedOut=${b.timedOut}`)
    assertTrue(`emptyMessy.${key}.candHitIsolation`, !c.hitInHidden && c.hitInsideActiveVp, 'hit-test failed')
  }

  // 4. Large 6-tab + background streaming catch-up + live typing draft preservation
  assertEq('largeStreaming.draftBeforeSwitch', base.largeStreaming.draftBeforeSwitch, cand.largeStreaming.draftBeforeSwitch)
  assertEq('largeStreaming.draftAfterSwitch', base.largeStreaming.draftAfterSwitch, cand.largeStreaming.draftAfterSwitch)
  assertTrue(
    'largeStreaming.candDraftExact',
    cand.largeStreaming.draftBeforeSwitch.includes('Draft check: alpha-beta 123 — no dropped chars!'),
    `got "${cand.largeStreaming.draftBeforeSwitch}"`
  )
  assertEq('largeStreaming.streamedReveals.length', base.largeStreaming.streamedReveals.length, cand.largeStreaming.streamedReveals.length)
  for (let i = 0; i < cand.largeStreaming.streamedReveals.length; i++) {
    const b = base.largeStreaming.streamedReveals[i]
    const c = cand.largeStreaming.streamedReveals[i]
    assertEq(`streamed[${i}].found`, b.found, c.found)
    assertEq(`streamed[${i}].hasMarker`, b.hasMarker, c.hasMarker)
    assertEq(`streamed[${i}].visibleInZone`, b.visibleInZone, c.visibleInZone)
    assertEq(`streamed[${i}].streamTail`, b.streamTail, c.streamTail)
    assertTrue(`streamed[${i}].candHasTail`, c.streamTail.includes(`STREAM_DONE_${c.sid}_TICK_24`), `missing final streamed marker in tail for ${c.sid}`)
    assertTrue(`streamed[${i}].candHasMarker`, c.hasMarker && !c.masked && !c.timedOut, `missing/masked final streamed marker for ${c.sid}`)
    assertTrue(`streamed[${i}].baseVisible`, !b.masked && !b.timedOut, `base masked/timedOut for ${b.sid}`)
    assertTrue(`streamed[${i}].candHitIsolation`, !c.hitInHidden && c.hitInsideActiveVp, `hit-test failed for ${c.sid}`)
  }

  return failures
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const baseDir = resolve(String(flags['base-dir'] || resolve(DEFAULT_CAND_DIR, '../..')))
  const candDir = resolve(String(flags['cand-dir'] || DEFAULT_CAND_DIR))
  const baseSnap = await captureBuildSnapshot(baseDir, {
    port: Number(flags['base-port'] || 9241),
    skipBuild: Boolean(flags['skip-base-build']),
    label: 'base'
  })
  const candSnap = await captureBuildSnapshot(candDir, {
    port: Number(flags['cand-port'] || 9242),
    skipBuild: Boolean(flags['skip-cand-build']),
    label: 'cand'
  })

  const failures = compareSnapshots(baseSnap, candSnap)
  console.log('\n=== CHAT SWITCH EQUIVALENCE SUMMARY ===')
  console.log(JSON.stringify({
    baseScroll: { before: baseSnap.sidebar.beforeScroll, after: baseSnap.sidebar.afterScroll },
    candScroll: { before: candSnap.sidebar.beforeScroll, after: candSnap.sidebar.afterScroll },
    baseDraft: { before: baseSnap.largeStreaming.draftBeforeSwitch, after: baseSnap.largeStreaming.draftAfterSwitch },
    candDraft: { before: candSnap.largeStreaming.draftBeforeSwitch, after: candSnap.largeStreaming.draftAfterSwitch },
    sidebarVisits: candSnap.sidebar.visits.length,
    streamedTabsChecked: candSnap.largeStreaming.streamedReveals.length,
    failures
  }, null, 2))

  if (failures.length > 0) {
    console.error(`\nEQUIVALENCE FAILED (${failures.length} mismatch(es)):`)
    for (const f of failures) console.error('  -', f)
    process.exit(1)
  }
  console.log('\nEQUIVALENCE PASSED: 0 mismatches across all scenarios.')
  process.exit(0)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
