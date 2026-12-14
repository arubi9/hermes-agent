#!/usr/bin/env node
// Repeatable Hermes Desktop chat-switching & active-work smoothness benchmark.
//
// Measures real production minified Desktop builds (VITE_PERF_PROBE=1) running
// in an isolated Electron 44 instance (seedConfig: false, isolated temp HERMES_HOME
// seeded purely with synthetic SQLite chats — NEVER reads user's real Hermes home).
//
// Workloads:
//   1. sidebar_switch      Real sidebar clicks between 6 rich 25-turn chats
//                          backed by the isolated local gateway (warm hits + mask clear)
//   2. tile_switch_idle    6 open populated tabs (30 agent turns w/ tools + 300 sidebar rows):
//                          cold first reveal, cycling all 6 tabs (incl. parked), hot 2-3 tab flip
//   3. switch_under_work   Rapid tab switching across 6 populated chats WHILE 5 chats
//                          actively stream tokens + live tool-call rounds (33ms flush cadence)
//   4. active_work_smooth  2 visible split panes + 4 background tabs all actively streaming
//                          tokens + tool calls + sidebar updates while typing & scrolling
//
// Usage:
//   node perf/chat_switch_bench.mjs --baseline [--runs 5] [--profile]
//   node perf/chat_switch_bench.mjs --label <name> [--status candidate|kept|reverted] [--runs 5] [--only a,b] [--skip-build] [--profile]

import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const DESKTOP_DIR = join(REPO_ROOT, 'apps/desktop')
const BASELINE_CSV = join(HERE, 'chat_switch_baseline.csv')
const RESULTS_CSV = join(HERE, 'chat_switch_results.csv')
const PROFILE_DIR = process.env.PERF_PROFILE_DIR || join(tmpdir(), 'hermes-perf-chat-switch-profiles')

const { buildProdRenderer, startIsolatedInstance } = await import(
  join(DESKTOP_DIR, 'scripts/perf/lib/launch.mjs')
)
const { sleep, withCpuProfile } = await import(join(DESKTOP_DIR, 'scripts/perf/lib/cdp.mjs'))
const { cpuProfileTopSelf, percentile } = await import(join(DESKTOP_DIR, 'scripts/perf/lib/stats.mjs'))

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

function round(n, dp = 2) {
  const f = 10 ** dp
  return Math.round(n * f) / f
}

function stats(arr) {
  if (!arr.length) return { p50: 0, p95: 0, p99: 0, mean: 0, stdev: 0, cv_pct: 0, min: 0, max: 0 }
  const sorted = [...arr].sort((a, b) => a - b)
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length
  const variance = arr.length > 1 ? arr.reduce((a, x) => a + (x - mean) ** 2, 0) / (arr.length - 1) : 0
  const stdev = Math.sqrt(variance)
  return {
    min: round(sorted[0]),
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1]),
    mean: round(mean),
    stdev: round(stdev),
    cv_pct: mean > 0 ? round((stdev / mean) * 100) : 0
  }
}

function perfMetricsMap(metricsResp) {
  const out = {}
  for (const m of metricsResp?.metrics || []) out[m.name] = m.value
  return out
}

function diffMetrics(before, after) {
  const ms = k => round(((after[k] ?? 0) - (before[k] ?? 0)) * 1000)
  const num = k => Math.round((after[k] ?? 0) - (before[k] ?? 0))
  return {
    script_ms: ms('ScriptDuration'),
    recalc_style_ms: ms('RecalcStyleDuration'),
    layout_ms: ms('LayoutDuration'),
    task_ms: ms('TaskDuration'),
    recalc_style_count: num('RecalcStyleCount'),
    layout_count: num('LayoutCount'),
    js_heap_mb: round((after.JSHeapUsedSize ?? 0) / (1024 * 1024)),
    nodes: Math.round(after.Nodes ?? 0)
  }
}

function processBirth(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return Number.parseInt(stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19], 10)
  } catch {
    return null
  }
}

function stopCustomTempGateway(home) {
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
      // already gone
    }
  } catch {
    // no gateway pid
  }
}

function createSeededTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-chat-switch-home-'))
  const seeded = spawnSync(
    'python3',
    [join(HERE, 'seed_chat_bench_db.py'), '--hermes-home', dir, '--chats', '6', '--turns', '25', '--extra-rows', '60'],
    { encoding: 'utf8', cwd: REPO_ROOT }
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

const ARM_RECORDERS = `(() => {
  window.__CS_GEN__ = (window.__CS_GEN__ || 0) + 1
  const gen = window.__CS_GEN__
  window.__CS_FT__ = { times: [], stop: false }
  let last = performance.now()
  const tick = () => {
    if (window.__CS_GEN__ !== gen || window.__CS_FT__.stop) return
    const now = performance.now()
    window.__CS_FT__.times.push(now - last)
    last = now
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
  window.__CS_LT__ = { entries: [], stop: false }
  try {
    const po = new PerformanceObserver(list => {
      if (window.__CS_LT__.stop) return
      for (const e of list.getEntries()) {
        window.__CS_LT__.entries.push({ duration: e.duration, startTime: e.startTime })
      }
    })
    po.observe({ entryTypes: ['longtask'] })
    window.__CS_LT__.po = po
  } catch {}
  return 'armed'
})()`

const COLLECT_RECORDERS = `(() => {
  if (window.__CS_FT__) window.__CS_FT__.stop = true
  if (window.__CS_LT__) {
    window.__CS_LT__.stop = true
    try { window.__CS_LT__.po?.disconnect() } catch {}
  }
  return JSON.stringify({
    frames: window.__CS_FT__?.times || [],
    longtasks: window.__CS_LT__?.entries || []
  })
})()`

function summarizeFrames(data, warmupMs = 0) {
  const frames = []
  let acc = 0
  for (const f of data.frames) {
    acc += f
    if (acc >= warmupMs) frames.push(f)
  }
  const sorted = [...frames].sort((a, b) => a - b)
  const windowS = frames.reduce((a, b) => a + b, 0) / 1000
  const avgFps = windowS > 0 ? frames.length / windowS : 0
  let worstFps = avgFps
  for (let i = 0, j = 0, sum = 0; j < frames.length; j++) {
    sum += frames[j]
    while (sum > 1000) sum -= frames[i++]
    if (sum >= 900) worstFps = Math.min(worstFps, ((j - i + 1) / sum) * 1000)
  }
  const lt = (data.longtasks || []).map(e => e.duration)
  return {
    avg_fps: round(avgFps, 1),
    worst_1s_fps: round(worstFps, 1),
    frame_p50_ms: round(percentile(sorted, 0.5)),
    frame_p95_ms: round(percentile(sorted, 0.95)),
    frame_p99_ms: round(percentile(sorted, 0.99)),
    frame_max_ms: round(sorted.length ? sorted[sorted.length - 1] : 0),
    slow_frames_gt33: frames.filter(f => f > 33).length,
    stalls_gt50: frames.filter(f => f > 50).length,
    longtasks_n: lt.length,
    longtask_max_ms: round(lt.length ? Math.max(...lt) : 0)
  }
}

// =========================================================================
// Helper: Seed populated session tiles + optional split zones + streaming
// =========================================================================
const SEED_TILES = (prefix, count, turns, zones, streamingCount, seedSessionsCount) => `(() => {
  const hook = window.__HERMES_SESSION_TILES__
  if (!hook || !hook.update) throw new Error('missing __HERMES_SESSION_TILES__')
  const toolPart = (sid, i, k) => {
    const args = { command: 'rg -n "handler" src/mod-' + i + ' | head -40', background: false }
    return {
      type: 'tool-call', toolCallId: sid + '-t' + i + '-' + k, toolName: k % 2 ? 'read_file' : 'terminal',
      args, argsText: JSON.stringify(args),
      result: JSON.stringify({ success: true, output: Array.from({ length: 14 }, (_, l) =>
        'src/mod-' + i + '.ts:' + (l * 7 + 3) + ':  const handler = wrap(ctx, retry)').join('\\n') })
    }
  }
  const turn = (sid, i) => [
    {
      id: sid + '-u' + i, role: 'user', timestamp: 1700000000000 + i * 1000,
      parts: [{ type: 'text', text: 'Question ' + i + ' in ' + sid + ': check error handling and queue bounds.' }]
    },
    {
      id: sid + '-w' + i, role: 'assistant', timestamp: 1700000000200 + i * 1000, pending: false,
      parts: [{ type: 'text', text: 'Inspecting module ' + i + '.' }, toolPart(sid, i, 0), toolPart(sid, i, 1)]
    },
    {
      id: sid + '-a' + i, role: 'assistant', timestamp: 1700000000500 + i * 1000, pending: false,
      parts: [{ type: 'text', text: [
        '## Finding ' + i + ' (' + sid + ')', '',
        'The handler bounds queue depth for hunk \`' + i + '\` [TILE_MARK_' + sid + '_T' + i + ']:', '',
        '- Catch block preserves original error cause.',
        '- See [the design](https://example.com/design) for retry budget.', '',
        '\`\`\`ts',
        'async function drain' + i + '(xs: number[]) {',
        '  return xs.reduce((a, b) => a + b, 0)',
        '}',
        '\`\`\`', '',
        '| stage | covered |', '|---|---|', '| enqueue | yes |', '| drain | yes |', ''
      ].join('\\n') }]
    }
  ]

  if (${seedSessionsCount} > 0) {
    window.__CS_SAVED_SESSIONS__ = hook.sessions()
    const existing = hook.sessions()
    const extra = Array.from({ length: ${seedSessionsCount} }, (_, i) => ({
      id: '${prefix}-row-' + i, title: 'Workspace thread ' + i, ended_at: null,
      input_tokens: 1400, output_tokens: 900, is_active: false,
      last_active: Date.now() - i * 60000, message_count: 24,
      model: 'hermes-4', preview: 'seeded thread row', cwd: '/home/perf/proj-' + (i % 7)
    }))
    hook.seedSessions([...existing, ...extra])
  }

  const perZone = Math.ceil(${count} / ${zones})
  const leaders = []
  const ids = []
  const streaming = []
  for (let n = 1; n <= ${count}; n++) {
    const sid = '${prefix}-' + n
    const rid = '${prefix}-rt-' + n
    ids.push({ sid, rid })
    const zone = ${zones} > 1 ? Math.floor((n - 1) / perZone) : 0
    const posInZone = ${zones} > 1 ? (n - 1) % perZone : n - 1
    const rank = posInZone * ${zones} + zone
    const isStreaming = rank < ${streamingCount}
    if (isStreaming) streaming.push(rid)
    const leader = leaders[zone]
    if (leader) {
      hook.open(sid, 'center', 'session-tile:' + leader)
    } else if (${zones} === 1) {
      hook.open(sid, 'center')
    } else {
      leaders[zone] = sid
      if (zone === 0) hook.open(sid, 'right')
      else if (zone === 1) hook.open(sid, 'bottom', 'session-tile:' + leaders[0])
      else hook.open(sid, 'right', 'session-tile:' + leaders[zone - 2])
    }
    hook.patch(sid, { runtimeId: rid })
    const messages = []
    for (let i = 0; i < ${turns}; i++) messages.push(...turn(sid, i))
    if (isStreaming) {
      messages.push({
        id: rid + '-stream', role: 'assistant', timestamp: Date.now(), pending: true,
        parts: [{ type: 'text', text: 'Working on ' + sid + ':\\n\\n' }]
      })
    }
    hook.update(rid, () => ({
      storedSessionId: sid, messages, branch: '', cwd: '', model: '', provider: '',
      reasoningEffort: '', serviceTier: '', fast: false, yolo: false, personality: '',
      busy: isStreaming, awaitingResponse: false, streamId: isStreaming ? rid + '-stream' : null,
      sawAssistantPayload: true, pendingBranchGroup: null, interrupted: false,
      interimBoundaryPending: false, needsInput: false, turnStartedAt: isStreaming ? Date.now() : null, usage: null
    }))
  }
  window.__CS_TILES__ = { ids, leaders, streaming, timer: null, pushed: 0 }
  return JSON.stringify({ ids, leaders, streaming })
})()`

const START_WORK_DRIVER = (intervalMs, maxTicks, withSidebarPulse) => `(() => {
  const hook = window.__HERMES_SESSION_TILES__
  const chunk = 'Checking **state transitions**, updating \`queue.ts\`, and verifying bounds.\\n\\n'
  let pushed = 0
  const tick = () => {
    if (!window.__CS_TILES__ || window.__CS_TILES__.stopWork) return
    for (const rid of window.__CS_TILES__.streaming) {
      hook.update(rid, prev => {
        if (!prev.streamId) return prev
        const messages = prev.messages.map(m => {
          if (m.id !== prev.streamId) return m
          const parts = m.parts.slice()
          if (pushed % 12 === 0) {
            const args = { command: 'pnpm test -- suite-' + pushed, background: false }
            parts.push({ type: 'tool-call', toolCallId: rid + '-live-' + pushed, toolName: 'terminal', args, argsText: JSON.stringify(args) })
          } else if (pushed % 12 === 6) {
            for (let p = parts.length - 1; p >= 0; p--) {
              const part = parts[p]
              if (part.type === 'tool-call' && part.result === undefined) {
                parts[p] = { ...part, result: JSON.stringify({ success: true, output: ('suite-' + pushed + ': 120 passed\\n').repeat(10) }) }
                break
              }
            }
            parts.push({ type: 'text', text: '' })
          } else {
            const last = parts[parts.length - 1]
            if (last && last.type === 'text') parts[parts.length - 1] = { type: 'text', text: last.text + chunk }
            else parts.push({ type: 'text', text: chunk })
          }
          return { ...m, parts }
        })
        return { ...prev, messages }
      })
    }
    if (${withSidebarPulse} && pushed > 0 && pushed % 30 === 0) {
      const cur = hook.sessions()
      if (cur.length > 0) {
        const next = cur.slice()
        next[0] = { ...next[0], last_active: Date.now() }
        hook.seedSessions(next)
      }
    }
    pushed += 1
    window.__CS_TILES__.pushed = pushed
    if (pushed < ${maxTicks}) {
      window.__CS_TILES__.timer = setTimeout(tick, ${intervalMs})
    } else {
      window.__CS_TILES__.done = true
    }
  }
  window.__CS_TILES__.stopWork = false
  window.__CS_TILES__.done = false
  window.__CS_TILES__.timer = setTimeout(tick, ${intervalMs})
  return 'started'
})()`

const CLEANUP_TILES = `(() => {
  const hook = window.__HERMES_SESSION_TILES__
  if (window.__CS_TILES__) {
    window.__CS_TILES__.stopWork = true
    clearTimeout(window.__CS_TILES__.timer)
    for (const { sid, rid } of window.__CS_TILES__.ids) {
      hook.update(rid, prev => ({ ...prev, busy: false, streamId: null }))
      hook.close(sid)
    }
    window.__CS_TILES__ = null
  }
  if (window.__CS_SAVED_SESSIONS__) {
    hook.seedSessions(window.__CS_SAVED_SESSIONS__)
    window.__CS_SAVED_SESSIONS__ = null
  }
  window.__HERMES_LAYOUT_TREE__?.reveal?.('workspace')
  return 'cleaned'
})()`

// Helper: find the currently visible thread viewport matching a text marker (or any visible viewport)
// and verify its owning `[data-chat-surface]` is neither switching-masked nor opacity-0.
const FIND_VISIBLE_VIEWPORT_FN = `function findVisibleViewport(marker) {
  const vps = Array.from(document.querySelectorAll('[data-slot="aui_thread-viewport"]'))
  for (const vp of vps) {
    if (vp.closest('[aria-hidden="true"], [data-pane-hidden]')) continue
    if (!marker || (vp.textContent && vp.textContent.includes(marker))) return vp
  }
  return null
}
function isViewportMaskedOrInvisible(vp) {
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

// Helper: Reveal a session tile and measure BOTH rAF paint time AND time until
// its viewport is effectively visible (no data-session-switching on its owning
// chat surface and non-zero computed opacity) and contains its marker.
async function measureTileReveal(cdp, sid, expectedMarker) {
  const expr = `new Promise(resolve => {
    ${FIND_VISIBLE_VIEWPORT_FN}
    const t0 = performance.now()
    window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify(`session-tile:${sid}`)})
    let paintMs = null
    let polls = 0
    const check = () => {
      const now = performance.now()
      const viewport = findVisibleViewport(${JSON.stringify(expectedMarker)})
      const masked = isViewportMaskedOrInvisible(viewport)
      const textOk = Boolean(viewport)
      if (textOk && paintMs === null) {
        paintMs = now - t0
      }
      const timedOut = polls++ > 180
      if ((textOk && !masked) || timedOut) {
        resolve({ paintMs: paintMs ?? (now - t0), visibleMs: now - t0, masked, textOk, timedOut })
        return
      }
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })`
  const res = await cdp.eval(expr)
  if (res.timedOut || res.masked || !res.textOk) {
    throw new Error(`measureTileReveal(${sid}) did not become visible: ${JSON.stringify(res)}`)
  }
  return res
}

// =========================================================================
// Workload 1: sidebar_switch (real sidebar clicks -> real gateway + REST)
// =========================================================================
async function runSidebarSwitch(cdp, chatIds, { warmup = false } = {}) {
  // Ensure sidebar rows for our bench chats are visible (wait up to 15s on first run)
  const deadline = Date.now() + 15000
  let rowCount = 0
  while (Date.now() < deadline) {
    rowCount = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('[data-slot="row-button"]'))
      return btns.filter(b => b.textContent && b.textContent.includes('Bench Chat ')).length
    })()`)
    if (rowCount >= Math.min(4, chatIds.length)) break
    await sleep(300)
  }

  const clickChatAndMeasure = async idx => {
    const label = `Bench Chat ${idx}: Pipeline Review`
    const marker = `BENCH_MARKER_${idx}_T24`
    const res = await cdp.eval(`new Promise(resolve => {
      ${FIND_VISIBLE_VIEWPORT_FN}
      const btns = Array.from(document.querySelectorAll('[data-slot="row-button"]'))
      const btn = btns.find(b => b.textContent && b.textContent.includes(${JSON.stringify(label)}))
      const t0 = performance.now()
      if (btn) {
        btn.click()
      } else {
        location.hash = '#/bench-chat-' + ${idx}
      }
      let paintMs = null
      let polls = 0
      const check = () => {
        const now = performance.now()
        const workspace = document.querySelector('[data-session-anchor="workspace"]') || document
        const viewport = Array.from(workspace.querySelectorAll('[data-slot="aui_thread-viewport"]'))
          .find(vp => !vp.closest('[aria-hidden="true"], [data-pane-hidden]')) || null
        const masked = isViewportMaskedOrInvisible(viewport)
        const textOk = Boolean(viewport && viewport.textContent && viewport.textContent.includes(${JSON.stringify(marker)}))
        if (textOk && paintMs === null) paintMs = now - t0
        const timedOut = polls++ > 300
        if ((textOk && !masked) || timedOut) {
          resolve({ paintMs: paintMs ?? (now - t0), visibleMs: now - t0, masked, textOk, timedOut, clickedRow: Boolean(btn) })
          return
        }
        requestAnimationFrame(check)
      }
      requestAnimationFrame(check)
    })`)
    if (res.timedOut || res.masked || !res.textOk) {
      throw new Error(`clickChatAndMeasure(${idx}) did not become visible: ${JSON.stringify(res)}`)
    }
    return res
  }

  // First pass: cold visit of chats 1..6 (only recorded as cold_first_visit; if warmup=true, populates warm cache)
  const coldVisible = []
  if (warmup) {
    for (let idx = 1; idx <= chatIds.length; idx++) {
      const r = await clickChatAndMeasure(idx)
      coldVisible.push(r.visibleMs)
      await sleep(250)
    }
    return { coldVisible }
  }

  const before = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(ARM_RECORDERS)

  const paintMs = []
  const visibleMs = []
  let clickedRows = 0
  let missingMarkers = 0

  for (let roundIdx = 0; roundIdx < 2; roundIdx++) {
    for (let idx = 1; idx <= chatIds.length; idx++) {
      const r = await clickChatAndMeasure(idx)
      paintMs.push(r.paintMs)
      visibleMs.push(r.visibleMs)
      if (r.clickedRow) clickedRows += 1
      if (!r.textOk) missingMarkers += 1
      await sleep(160)
    }
  }

  const rec = JSON.parse(await cdp.eval(COLLECT_RECORDERS))
  const after = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  const p = stats(paintMs)
  const v = stats(visibleMs)
  const f = summarizeFrames(rec, 0)
  return {
    rows_found: rowCount,
    clicked_rows: clickedRows,
    missing_markers: missingMarkers,
    switch_paint_p50_ms: p.p50,
    switch_paint_p95_ms: p.p95,
    switch_paint_max_ms: p.max,
    switch_visible_p50_ms: v.p50,
    switch_visible_p95_ms: v.p95,
    switch_visible_max_ms: v.max,
    ...f,
    ...diffMetrics(before, after)
  }
}

// =========================================================================
// Workload 2: tile_switch_idle (6 populated tabs, 30 turns, 300 sidebar rows)
// =========================================================================
async function runTileSwitchIdle(cdp) {
  const prefix = `cs-idle-${Date.now()}`
  await cdp.eval(SEED_TILES(prefix, 6, 30, 1, 0, 300))
  await sleep(300)

  const before = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(ARM_RECORDERS)

  // Phase A: First reveal of all 6 tabs
  const firstPaint = []
  const firstVisible = []
  for (let n = 1; n <= 6; n++) {
    const sid = `${prefix}-${n}`
    const r = await measureTileReveal(cdp, sid, `TILE_MARK_${sid}_T29`)
    firstPaint.push(r.paintMs)
    firstVisible.push(r.visibleMs)
    await sleep(200)
  }

  // Phase B: Rapid cycle across all 6 tabs (3 rounds = 18 switches; exercises hot-hidden AND parked remounts)
  const all6Paint = []
  const all6Visible = []
  for (let roundIdx = 0; roundIdx < 3; roundIdx++) {
    for (let n = 1; n <= 6; n++) {
      const sid = `${prefix}-${n}`
      const r = await measureTileReveal(cdp, sid, `TILE_MARK_${sid}_T29`)
      all6Paint.push(r.paintMs)
      all6Visible.push(r.visibleMs)
      await sleep(120)
    }
  }

  // Phase C: Rapid flip among the 3 most recent hot tabs (tabs 4, 5, 6)
  const hotPaint = []
  const hotVisible = []
  const hotOrder = [4, 5, 6, 4, 6, 5, 4, 5, 6, 5, 4, 6]
  for (const n of hotOrder) {
    const sid = `${prefix}-${n}`
    const r = await measureTileReveal(cdp, sid, `TILE_MARK_${sid}_T29`)
    hotPaint.push(r.paintMs)
    hotVisible.push(r.visibleMs)
    await sleep(90)
  }

  const rec = JSON.parse(await cdp.eval(COLLECT_RECORDERS))
  const after = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(CLEANUP_TILES)
  await sleep(300)

  const fp = stats(firstVisible)
  const a6p = stats(all6Paint)
  const a6v = stats(all6Visible)
  const hp = stats(hotPaint)
  const hv = stats(hotVisible)
  const f = summarizeFrames(rec, 0)
  return {
    first_reveal_p50_ms: fp.p50,
    first_reveal_p95_ms: fp.p95,
    first_reveal_max_ms: fp.max,
    switch_all6_paint_p50_ms: a6p.p50,
    switch_all6_paint_p95_ms: a6p.p95,
    switch_all6_paint_max_ms: a6p.max,
    switch_all6_visible_p50_ms: a6v.p50,
    switch_all6_visible_p95_ms: a6v.p95,
    switch_all6_visible_max_ms: a6v.max,
    switch_hot_paint_p50_ms: hp.p50,
    switch_hot_paint_p95_ms: hp.p95,
    switch_hot_visible_p95_ms: hv.p95,
    switch_hot_visible_max_ms: hv.max,
    ...f,
    ...diffMetrics(before, after)
  }
}

// =========================================================================
// Workload 3: switch_under_work (6 tabs, 5 actively streaming + tool calls)
// =========================================================================
async function runSwitchUnderWork(cdp) {
  const prefix = `cs-work-${Date.now()}`
  await cdp.eval(SEED_TILES(prefix, 6, 20, 1, 5, 300))
  for (let n = 1; n <= 6; n++) {
    await cdp.eval(`window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify(`session-tile:${prefix}-${n}`)})`)
    await sleep(160)
  }
  await sleep(400)

  const before = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(ARM_RECORDERS)
  await cdp.eval(START_WORK_DRIVER(33, 260, true))
  await sleep(250)

  const switchPaint = []
  const switchVisible = []
  for (let roundIdx = 0; roundIdx < 3; roundIdx++) {
    for (let n = 1; n <= 6; n++) {
      const sid = `${prefix}-${n}`
      const r = await measureTileReveal(cdp, sid, `TILE_MARK_${sid}_T19`)
      switchPaint.push(r.paintMs)
      switchVisible.push(r.visibleMs)
      await sleep(160)
    }
  }

  const rec = JSON.parse(await cdp.eval(COLLECT_RECORDERS))
  const after = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(CLEANUP_TILES)
  await sleep(300)

  const sp = stats(switchPaint)
  const sv = stats(switchVisible)
  const f = summarizeFrames(rec, 300)
  return {
    switch_paint_p50_ms: sp.p50,
    switch_paint_p95_ms: sp.p95,
    switch_paint_max_ms: sp.max,
    switch_visible_p50_ms: sv.p50,
    switch_visible_p95_ms: sv.p95,
    switch_visible_max_ms: sv.max,
    ...f,
    ...diffMetrics(before, after)
  }
}

// =========================================================================
// Workload 4: active_work_smooth (2 visible split panes + 4 hidden, all 6 working,
//             simultaneous typing + scrolling)
// =========================================================================
async function runActiveWorkSmooth(cdp) {
  const prefix = `cs-mz-${Date.now()}`
  await cdp.eval(SEED_TILES(prefix, 6, 20, 2, 6, 300))
  for (let n = 1; n <= 6; n++) {
    await cdp.eval(`window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify(`session-tile:${prefix}-${n}`)})`)
    await sleep(140)
  }
  const leaders = JSON.parse(await cdp.eval(`JSON.stringify(window.__CS_TILES__.leaders)`))
  for (const sid of leaders) {
    await cdp.eval(`window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify(`session-tile:${sid}`)})`)
    await sleep(120)
  }
  await sleep(400)

  // Focus composer in first visible split pane
  await cdp.eval(`(() => {
    const inputs = Array.from(document.querySelectorAll('[data-slot="composer-rich-input"]'))
    const el = inputs.find(n => !n.closest('[aria-hidden="true"], [data-pane-hidden]')) || inputs[0]
    if (!el) return false
    el.focus()
    return true
  })()`)

  const before = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(ARM_RECORDERS)
  await cdp.eval(START_WORK_DRIVER(33, 180, true))
  await sleep(400)

  // Interleave real typing + wheel scrolling while all 6 chats stream + run tools
  const text = 'Checking smoothness while 6 agents stream and run tools.'
  const keyLatencies = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const t0 = performance.now()
    await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch, unmodifiedText: ch })
    await cdp.eval(`new Promise(r => requestAnimationFrame(() => r(true)))`)
    keyLatencies.push(performance.now() - t0)
    if (i % 10 === 5) {
      await cdp.eval(`(() => {
        const vps = Array.from(document.querySelectorAll('[data-slot="aui_thread-viewport"]'))
        const vp = vps.find(n => !n.closest('[aria-hidden="true"], [data-pane-hidden]'))
        if (vp) vp.scrollTop = Math.max(0, vp.scrollTop - 180)
      })()`)
    }
    await sleep(45)
  }

  // Let streaming finish a bit longer to gather steady-state frames
  await sleep(1500)

  const rec = JSON.parse(await cdp.eval(COLLECT_RECORDERS))
  const after = perfMetricsMap(await cdp.send('Performance.getMetrics'))
  await cdp.eval(CLEANUP_TILES)
  await sleep(300)

  const kl = stats(keyLatencies)
  const f = summarizeFrames(rec, 300)
  return {
    typing_p50_ms: kl.p50,
    typing_p95_ms: kl.p95,
    typing_max_ms: kl.max,
    ...f,
    ...diffMetrics(before, after)
  }
}

function summarizeCpuProfile(profile, limit = 15) {
  const topSelf = cpuProfileTopSelf(profile, limit)
  // Also compute total (inclusive) time per node via parent pointers
  const nodes = new Map()
  const parent = new Map()
  for (const n of profile.nodes || []) {
    nodes.set(n.id, n)
    for (const c of n.children || []) parent.set(c, n.id)
  }
  const samples = profile.samples || []
  const deltas = profile.timeDeltas || []
  const totalByFn = new Map()
  let totalUs = 0
  for (let i = 0; i < samples.length; i++) {
    const dt = deltas[i] ?? 0
    totalUs += dt
    const seen = new Set()
    let cur = samples[i]
    while (cur != null) {
      const n = nodes.get(cur)
      if (!n) break
      const cf = n.callFrame || {}
      const fn = cf.functionName || '(anonymous)'
      const url = (cf.url || '').split('/').pop() || ''
      const key = `${fn} @ ${url}:${(cf.lineNumber ?? 0) + 1}`
      if (!seen.has(key)) {
        seen.add(key)
        totalByFn.set(key, (totalByFn.get(key) || 0) + dt)
      }
      cur = parent.get(cur)
    }
  }
  const topTotal = [...totalByFn.entries()]
    .filter(([k]) => !k.startsWith('(root)') && !k.startsWith('(idle)') && !k.startsWith('(program)'))
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, us]) => ({ fn: key, total_ms: round(us / 1000, 1), pct: round(totalUs > 0 ? (us / totalUs) * 100 : 0, 1) }))
  return { topSelf, topTotal }
}

function csvEscape(v) {
  const s = String(v ?? '')
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function appendCsv(path, rows) {
  const header = 'timestamp,label,status,workload,metric,runs,p50,p95,p99,mean,stdev,cv_pct,min,max'
  if (!existsSync(path)) {
    writeFileSync(path, `${header}\n`)
  }
  const lines = rows.map(r =>
    [r.ts, r.label, r.status, r.workload, r.metric, r.runs, r.p50, r.p95, r.p99, r.mean, r.stdev, r.cv_pct, r.min, r.max]
      .map(csvEscape)
      .join(',')
  )
  appendFileSync(path, `${lines.join('\n')}\n`)
}

const TRACKED_METRICS = {
  sidebar_switch: [
    'switch_paint_p50_ms', 'switch_paint_p95_ms', 'switch_paint_max_ms',
    'switch_visible_p50_ms', 'switch_visible_p95_ms', 'switch_visible_max_ms',
    'longtasks_n', 'longtask_max_ms', 'script_ms', 'recalc_style_ms', 'layout_ms', 'recalc_style_count', 'js_heap_mb'
  ],
  tile_switch_idle: [
    'first_reveal_p50_ms', 'first_reveal_p95_ms', 'first_reveal_max_ms',
    'switch_all6_paint_p50_ms', 'switch_all6_paint_p95_ms', 'switch_all6_paint_max_ms',
    'switch_all6_visible_p50_ms', 'switch_all6_visible_p95_ms', 'switch_all6_visible_max_ms',
    'switch_hot_paint_p50_ms', 'switch_hot_paint_p95_ms', 'switch_hot_visible_p95_ms', 'switch_hot_visible_max_ms',
    'longtasks_n', 'longtask_max_ms', 'script_ms', 'recalc_style_ms', 'layout_ms', 'recalc_style_count', 'js_heap_mb'
  ],
  switch_under_work: [
    'switch_paint_p50_ms', 'switch_paint_p95_ms', 'switch_paint_max_ms',
    'switch_visible_p50_ms', 'switch_visible_p95_ms', 'switch_visible_max_ms',
    'avg_fps', 'worst_1s_fps', 'frame_p95_ms', 'frame_max_ms', 'slow_frames_gt33', 'stalls_gt50',
    'longtasks_n', 'longtask_max_ms', 'script_ms', 'recalc_style_ms', 'layout_ms', 'recalc_style_count'
  ],
  active_work_smooth: [
    'avg_fps', 'worst_1s_fps', 'frame_p50_ms', 'frame_p95_ms', 'frame_p99_ms', 'frame_max_ms',
    'slow_frames_gt33', 'stalls_gt50', 'longtasks_n', 'longtask_max_ms',
    'typing_p50_ms', 'typing_p95_ms', 'typing_max_ms',
    'script_ms', 'recalc_style_ms', 'layout_ms', 'recalc_style_count', 'layout_count', 'js_heap_mb'
  ]
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const isBaseline = Boolean(flags.baseline)
  const label = String(flags.label || (isBaseline ? 'baseline' : 'candidate'))
  const status = String(flags.status || (isBaseline ? 'baseline' : 'candidate'))
  const runs = Number(flags.runs || 5)
  const port = Number(flags.port || 9236)
  const wantProfile = Boolean(flags.profile)
  const only = flags.only
    ? new Set(String(flags.only).split(',').map(s => s.trim()).filter(Boolean))
    : new Set(['sidebar_switch', 'tile_switch_idle', 'switch_under_work', 'active_work_smooth'])

  if (!existsSync(join(DESKTOP_DIR, 'build/install-stamp.json'))) {
    console.log('[bench] writing build/install-stamp.json...')
    const stamped = spawnSync(process.execPath, [join(DESKTOP_DIR, 'scripts/write-build-stamp.mjs')], {
      cwd: DESKTOP_DIR,
      stdio: 'inherit'
    })
    if (stamped.status !== 0) {
      throw new Error(`write-build-stamp.mjs exited ${stamped.status}`)
    }
  }

  if (!flags['skip-build']) {
    console.log('[bench] building prod renderer (VITE_PERF_PROBE=1) + electron main...')
    await buildProdRenderer()
  }

  const seeded = createSeededTempHome()
  let instance = null
  const perWorkloadRuns = Object.fromEntries([...only].map(w => [w, []]))
  const profilesSummary = {}

  try {
    console.log(`[bench] starting isolated Electron (port=${port}, seedConfig=false, seededHome=${seeded.dir})...`)
    instance = await startIsolatedInstance({
      port,
      prod: true,
      seedConfig: false,
      hermesHome: seeded.dir,
      settleMs: 3000
    })
    const { cdp } = instance
    await cdp.send('Runtime.enable')
    await cdp.send('Performance.enable')
    await waitOverlayGone(cdp)
    await sleep(1000)

    if (only.has('sidebar_switch')) {
      console.log('[bench] warming sidebar chats (first cold visit of 6 rich chats)...')
      const warm = await runSidebarSwitch(cdp, seeded.meta.chats, { warmup: true })
      console.log(`[bench] cold first visits (visible ms): ${warm.coldVisible.map(v => round(v, 1)).join(', ')}`)
    }

    for (let r = 1; r <= runs; r++) {
      console.log(`\n[bench] === Run ${r}/${runs} ===`)

      if (only.has('sidebar_switch')) {
        const exec = () => runSidebarSwitch(cdp, seeded.meta.chats)
        let res
        if (wantProfile && r === 1) {
          const p = await withCpuProfile(cdp, exec)
          res = p.result
          mkdirSync(PROFILE_DIR, { recursive: true })
          writeFileSync(join(PROFILE_DIR, `${label}-sidebar_switch.cpuprofile`), JSON.stringify(p.profile))
          profilesSummary.sidebar_switch = summarizeCpuProfile(p.profile)
        } else {
          res = await exec()
        }
        perWorkloadRuns.sidebar_switch.push(res)
        console.log(`[sidebar_switch #${r}] paint p50=${res.switch_paint_p50_ms}ms p95=${res.switch_paint_p95_ms}ms | visible p50=${res.switch_visible_p50_ms}ms p95=${res.switch_visible_p95_ms}ms max=${res.switch_visible_max_ms}ms | lt=${res.longtasks_n} (max ${res.longtask_max_ms}ms) | script=${res.script_ms}ms style=${res.recalc_style_ms}ms layout=${res.layout_ms}ms | rows=${res.rows_found} clicked=${res.clicked_rows} miss=${res.missing_markers}`)
      }

      if (only.has('tile_switch_idle')) {
        const exec = () => runTileSwitchIdle(cdp)
        let res
        if (wantProfile && r === 1) {
          const p = await withCpuProfile(cdp, exec)
          res = p.result
          mkdirSync(PROFILE_DIR, { recursive: true })
          writeFileSync(join(PROFILE_DIR, `${label}-tile_switch_idle.cpuprofile`), JSON.stringify(p.profile))
          profilesSummary.tile_switch_idle = summarizeCpuProfile(p.profile)
        } else {
          res = await exec()
        }
        perWorkloadRuns.tile_switch_idle.push(res)
        console.log(`[tile_switch_idle #${r}] first p95=${res.first_reveal_p95_ms}ms | all6 paint p50=${res.switch_all6_paint_p50_ms}ms p95=${res.switch_all6_paint_p95_ms}ms visible p95=${res.switch_all6_visible_p95_ms}ms max=${res.switch_all6_visible_max_ms}ms | hot p95=${res.switch_hot_visible_p95_ms}ms | lt=${res.longtasks_n} (max ${res.longtask_max_ms}ms) | script=${res.script_ms}ms style=${res.recalc_style_ms}ms layout=${res.layout_ms}ms`)
      }

      if (only.has('switch_under_work')) {
        const exec = () => runSwitchUnderWork(cdp)
        let res
        if (wantProfile && r === 1) {
          const p = await withCpuProfile(cdp, exec)
          res = p.result
          mkdirSync(PROFILE_DIR, { recursive: true })
          writeFileSync(join(PROFILE_DIR, `${label}-switch_under_work.cpuprofile`), JSON.stringify(p.profile))
          profilesSummary.switch_under_work = summarizeCpuProfile(p.profile)
        } else {
          res = await exec()
        }
        perWorkloadRuns.switch_under_work.push(res)
        console.log(`[switch_under_work #${r}] paint p50=${res.switch_paint_p50_ms}ms p95=${res.switch_paint_p95_ms_ms ?? res.switch_paint_p95_ms}ms | visible p50=${res.switch_visible_p50_ms}ms p95=${res.switch_visible_p95_ms}ms max=${res.switch_visible_max_ms}ms | fps=${res.avg_fps} worst1s=${res.worst_1s_fps} slow>33=${res.slow_frames_gt33} stalls>50=${res.stalls_gt50} lt=${res.longtasks_n} (max ${res.longtask_max_ms}ms) | script=${res.script_ms}ms style=${res.recalc_style_ms}ms layout=${res.layout_ms}ms`)
      }

      if (only.has('active_work_smooth')) {
        const exec = () => runActiveWorkSmooth(cdp)
        let res
        if (wantProfile && r === 1) {
          const p = await withCpuProfile(cdp, exec)
          res = p.result
          mkdirSync(PROFILE_DIR, { recursive: true })
          writeFileSync(join(PROFILE_DIR, `${label}-active_work_smooth.cpuprofile`), JSON.stringify(p.profile))
          profilesSummary.active_work_smooth = summarizeCpuProfile(p.profile)
        } else {
          res = await exec()
        }
        perWorkloadRuns.active_work_smooth.push(res)
        console.log(`[active_work_smooth #${r}] fps=${res.avg_fps} worst1s=${res.worst_1s_fps} | frame p50=${res.frame_p50_ms}ms p95=${res.frame_p95_ms}ms p99=${res.frame_p99_ms}ms max=${res.frame_max_ms}ms | slow>33=${res.slow_frames_gt33} stalls>50=${res.stalls_gt50} lt=${res.longtasks_n} (max ${res.longtask_max_ms}ms) | typing p95=${res.typing_p95_ms}ms max=${res.typing_max_ms}ms | script=${res.script_ms}ms style=${res.recalc_style_ms}ms layout=${res.layout_ms}ms`)
      }
    }
  } finally {
    if (instance) {
      try {
        instance.teardown()
      } catch {
        // best-effort
      }
    }
    stopCustomTempGateway(seeded.dir)
    rmSync(seeded.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }

  const ts = new Date().toISOString()
  const csvRows = []
  console.log(`\n========== SUMMARY (${label}, runs=${runs}) ==========`)
  for (const [workload, list] of Object.entries(perWorkloadRuns)) {
    if (!list.length) continue
    console.log(`\n--- ${workload} ---`)
    for (const metric of TRACKED_METRICS[workload] || []) {
      const vals = list.map(row => row[metric]).filter(v => typeof v === 'number' && Number.isFinite(v))
      if (!vals.length) continue
      const s = stats(vals)
      csvRows.push({ ts, label, status, workload, metric, runs: vals.length, ...s })
      console.log(`  ${metric.padEnd(28)} p50=${String(s.p50).padStart(7)}  mean=${String(s.mean).padStart(7)}  stdev=${String(s.stdev).padStart(6)}  cv=${String(s.cv_pct).padStart(5)}%  [min=${s.min}, max=${s.max}]`)
    }
  }

  if (wantProfile) {
    mkdirSync(PROFILE_DIR, { recursive: true })
    writeFileSync(join(PROFILE_DIR, `${label}-profile-summary.json`), JSON.stringify(profilesSummary, null, 2))
    console.log(`\n[bench] CPU profiles & summary saved to ${PROFILE_DIR}/${label}-*.cpuprofile`)
  }

  if (isBaseline) {
    if (existsSync(BASELINE_CSV)) rmSync(BASELINE_CSV)
    appendCsv(BASELINE_CSV, csvRows)
  }
  appendCsv(RESULTS_CSV, csvRows)
  console.log(`[bench] wrote ${csvRows.length} rows to ${RESULTS_CSV}${isBaseline ? ` and ${BASELINE_CSV}` : ''}`)
}

main().catch(err => {
  console.error('[bench] FAILED:', err)
  process.exit(1)
})
