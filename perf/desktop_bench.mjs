#!/usr/bin/env node
// Repeatable Hermes Desktop production performance benchmark suite.
//
// Measures real production minified Desktop builds (VITE_PERF_PROBE=1) running
// in an isolated Electron 44 instance on real Wayland/GPU, across >= 5 runs:
//   1. resize_drag       (PRIMARY) 60-frame sidebar drag with 5 populated tabs
//   2. typing_under_load Composer keystroke->paint latency with 5 busy tabs
//   3. multitab_stream   6 populated tabs (code+tables+tools) + 300 sessions
//                        tab reveal latency + concurrent streaming frame pacing
//   4. wing_breeze_60f   60-frame boot-overlay WingBreeze render on real PNG
//   5. cold_start        Fresh warm-cache Electron launch + boot bundle sizes
//
// Usage:
//   node perf/desktop_bench.mjs --baseline [--runs 5]
//   node perf/desktop_bench.mjs --label <name> [--status kept|reverted|candidate] [--runs 5]
//   node perf/desktop_bench.mjs --label <name> --only resize_drag,typing_under_load --runs 5 --skip-build

import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

import { decodePngRgba } from './png_rgba.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const DESKTOP_DIR = join(REPO_ROOT, 'apps/desktop')
const BASELINE_CSV = join(HERE, 'baseline.csv')
const RESULTS_CSV = join(HERE, 'results.csv')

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

function computeBundleMetrics() {
  const manifestPath = join(DESKTOP_DIR, 'dist/renderer-manifest.json')
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const walk = (roots) => {
    const seen = new Set()
    const visit = key => {
      if (seen.has(key) || !m[key]) return
      seen.add(key)
      for (const imp of m[key].imports || []) visit(imp)
    }
    for (const r of roots) visit(r)
    let bytes = 0
    for (const k of seen) {
      const p = join(DESKTOP_DIR, 'dist', m[k].file)
      if (existsSync(p)) bytes += statSync(p).size
    }
    return { bytes, chunks: seen.size }
  }
  const eager = walk(['index.html'])
  const boot = walk(['index.html', ...(m['index.html']?.dynamicImports || [])])
  return {
    eager_js_kb: round(eager.bytes / 1024, 1),
    eager_chunks: eager.chunks,
    total_boot_js_kb: round(boot.bytes / 1024, 1),
    total_boot_chunks: boot.chunks
  }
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

const SEED_WORKSPACE_TILES = (prefix, count, turns, busy, withTools, seedSessions) => `(() => {
  const hook = window.__HERMES_SESSION_TILES__
  if (!hook || !hook.update) throw new Error('missing __HERMES_SESSION_TILES__')
  const toolPart = (sid, i, k) => {
    const args = { command: 'rg -n "handler" src/mod-' + i + ' | head -40', background: false }
    return {
      type: 'tool-call', toolCallId: sid + '-t' + i + '-' + k, toolName: k % 2 ? 'read_file' : 'terminal',
      args, argsText: JSON.stringify(args),
      result: JSON.stringify({ success: true, output: Array.from({ length: 12 }, (_, l) => 'src/mod-' + i + '.ts:' + (l * 7 + 3) + ':  const handler = wrap(ctx, retry)').join('\\n') })
    }
  }
  const turn = (sid, i) => {
    const rows = [{
      id: sid + '-u' + i, role: 'user', timestamp: 1700000000000 + i * 1000,
      parts: [{ type: 'text', text: 'Question ' + i + ': does module ' + i + ' handle backpressure and cancellation cleanly?' }]
    }]
    if (${withTools}) {
      rows.push({
        id: sid + '-w' + i, role: 'assistant', timestamp: 1700000000200 + i * 1000, pending: false,
        parts: [{ type: 'text', text: 'Inspecting module ' + i + '.' }, toolPart(sid, i, 0), toolPart(sid, i, 1)]
      })
    }
    rows.push({
      id: sid + '-a' + i, role: 'assistant', timestamp: 1700000000500 + i * 1000, pending: false,
      parts: [{ type: 'text', text: [
        '## Finding ' + i, '',
        'The handler buffers writes and applies a bounded queue for hunk \`' + i + '\`:', '',
        '- It coalesces bursts into a single flush.',
        '- Retries are bounded — see [design note](https://example.com/design).', '',
        '\`\`\`ts',
        'async function retry' + i + '(fn: () => Promise<void>) {',
        '  for (let n = 0; n < 3; n++) { try { return await fn() } catch {} }',
        '}',
        '\`\`\`', '',
        '| stage | cost |', '|---|---|', '| enqueue | O(1) |', '| flush | O(n) |', ''
      ].join('\\n') }]
    })
    return rows
  }
  if (${seedSessions} > 0) {
    window.__BENCH_SAVED_SESSIONS__ = hook.sessions()
    const rows = []
    for (let i = 0; i < ${seedSessions}; i++) {
      rows.push({
        id: 'bench-sess-' + i, title: 'Seeded session ' + i, ended_at: null,
        input_tokens: 1200, output_tokens: 800, is_active: false,
        last_active: 1700000000000 - i * 60000, message_count: 14,
        model: 'hermes-4', preview: 'seeded preview row ' + i, cwd: '/home/perf/proj-' + (i % 7)
      })
    }
    hook.seedSessions(rows)
  }
  window.__BENCH_TILES__ = []
  for (let n = 1; n <= ${count}; n++) {
    const sid = ${JSON.stringify(prefix)} + '-tile-' + n
    const rid = ${JSON.stringify(prefix)} + '-rt-' + n
    const messages = []
    for (let i = 0; i < ${turns}; i++) messages.push(...turn(sid, i))
    if (${busy}) {
      messages.push({ id: sid + '-stream', role: 'assistant', timestamp: 1700001000000, pending: true, parts: [{ type: 'text', text: 'Working on it.\\n\\n' }] })
    }
    window.__BENCH_TILES__.push({ sid, rid })
    hook.open(sid, 'center')
    hook.patch(sid, { runtimeId: rid })
    hook.update(rid, () => ({
      storedSessionId: sid, messages, branch: '', cwd: '', model: '', provider: '',
      reasoningEffort: '', serviceTier: '', fast: false, yolo: false, personality: '',
      busy: ${busy}, awaitingResponse: false, streamId: ${busy} ? sid + '-stream' : null,
      sawAssistantPayload: true, pendingBranchGroup: null, interrupted: false,
      interimBoundaryPending: false, needsInput: false, turnStartedAt: ${busy} ? Date.now() : null, usage: null
    }))
  }
  return 'ok'
})()`

const CLEANUP_TILES = `(() => {
  const hook = window.__HERMES_SESSION_TILES__
  if (window.__BENCH_TIMER__) { clearTimeout(window.__BENCH_TIMER__); window.__BENCH_TIMER__ = null }
  if (window.__BENCH_TILES__) {
    for (const { sid, rid } of window.__BENCH_TILES__) {
      try { hook.update(rid, prev => ({ ...prev, busy: false, streamId: null })) } catch {}
      try { hook.close(sid) } catch {}
    }
    window.__BENCH_TILES__ = null
  }
  if (window.__BENCH_SAVED_SESSIONS__) {
    try { hook.seedSessions(window.__BENCH_SAVED_SESSIONS__) } catch {}
    window.__BENCH_SAVED_SESSIONS__ = null
  }
  return 'ok'
})()`

async function revealTilesTimed(cdp) {
  const ids = await cdp.eval(`window.__BENCH_TILES__.map(t => t.sid)`)
  const revealMs = []
  for (const sid of ids) {
    const ms = await cdp.eval(`new Promise(resolve => {
      const t0 = performance.now()
      window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify('session-tile:' + sid)})
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(performance.now() - t0)))
    })`)
    revealMs.push(ms)
    await sleep(250)
  }
  await sleep(600)
  return revealMs
}

// 1. PRIMARY: Sidebar resize drag with 5 populated tabs open
async function benchResizeDrag(cdp, runs, profileDir) {
  await cdp.eval(SEED_WORKSPACE_TILES('drag', 5, 20, true, false, 0))
  await revealTilesTimed(cdp)

  const runResults = []
  try {
    const runOne = async () => {
      const before = perfMetricsMap(await cdp.send('Performance.getMetrics'))
      const res = await cdp.eval(`(async () => {
        const handle = document.querySelector('[data-slot="global-nav-resize-handle"]') || document.querySelector('[role="separator"]')
        if (!handle) throw new Error('no resize handle found')
        const box = handle.getBoundingClientRect()
        const y = box.top + box.height / 2
        let x = box.left + box.width / 2
        const x0 = x
        const opts = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 }
        const frames = []
        handle.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: x, clientY: y }))
        await new Promise(r => requestAnimationFrame(r))
        const tStart = performance.now()
        let last = tStart
        for (let i = 0; i < 30; i++) {
          x += 2
          window.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: x, clientY: y }))
          await new Promise(r => requestAnimationFrame(r))
          const now = performance.now()
          frames.push(now - last)
          last = now
        }
        const peakMoved = Math.round(x - x0)
        for (let i = 0; i < 30; i++) {
          x -= 2
          window.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: x, clientY: y }))
          await new Promise(r => requestAnimationFrame(r))
          const now = performance.now()
          frames.push(now - last)
          last = now
        }
        const wallMs = performance.now() - tStart
        window.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, clientX: x, clientY: y }))
        await new Promise(r => requestAnimationFrame(r))
        return { frames, wallMs, peakMoved, slot: handle.getAttribute('data-slot') }
      })()`)
      const after = perfMetricsMap(await cdp.send('Performance.getMetrics'))
      const d = diffMetrics(before, after)
      const s = stats(res.frames)
      return {
        wall_ms: round(res.wallMs),
        p50_ms: s.p50,
        p95_ms: s.p95,
        p99_ms: s.p99,
        fps: round((res.frames.length / res.wallMs) * 1000),
        slow_frames_33: res.frames.filter(f => f > 33).length,
        ...d
      }
    }

    // 1 warmup pass (not recorded) to stabilize JIT/fonts
    await runOne()
    await sleep(300)

    for (let i = 0; i < runs; i++) {
      runResults.push(await runOne())
      await sleep(250)
    }

    if (profileDir) {
      const { profile } = await withCpuProfile(cdp, runOne)
      const out = join(profileDir, `resize_drag-${Date.now()}.cpuprofile`)
      writeFileSync(out, JSON.stringify(profile))
      console.log(`[profile] resize_drag top self-time -> ${out}`)
      for (const r of cpuProfileTopSelf(profile, 10)) {
        console.log(`   ${r.ms.toFixed(1).padStart(7)}ms  ${r.name.padEnd(32)} ${r.url}:${r.line}`)
      }
    }
  } finally {
    await cdp.eval(CLEANUP_TILES)
    await sleep(250)
  }
  return runResults
}

// 2. Typing into live composer with 5 busy populated tabs open
async function benchTypingUnderLoad(cdp, runs, profileDir) {
  await cdp.eval(SEED_WORKSPACE_TILES('type', 5, 20, true, false, 0))
  await revealTilesTimed(cdp)

  const runResults = []
  try {
    const runOne = async () => {
      const before = perfMetricsMap(await cdp.send('Performance.getMetrics'))
      const res = await cdp.eval(`(async () => {
        // Find the visible active composer (in the currently revealed session tile)
        const candidates = [...document.querySelectorAll('[data-slot="composer-rich-input"]')]
        const el = candidates.find(c => { const r = c.getBoundingClientRect(); return r.width > 50 && r.height > 10 })
        if (!el) throw new Error('no visible composer found (' + candidates.length + ' total)')
        el.focus()
        const text = 'The quick brown fox jumps over the lazy dog while coding fast!'
        const frames = []
        const tStart = performance.now()
        for (let i = 0; i < text.length; i++) {
          const ch = text[i]
          const t0 = performance.now()
          el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: ch }))
          el.textContent += ch
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: ch, inputType: 'insertText' }))
          el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ch }))
          await new Promise(r => requestAnimationFrame(r))
          frames.push(performance.now() - t0)
        }
        const wallMs = performance.now() - tStart
        el.textContent = ''
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        await new Promise(r => requestAnimationFrame(r))
        return { frames, wallMs, n: frames.length }
      })()`)
      const after = perfMetricsMap(await cdp.send('Performance.getMetrics'))
      const d = diffMetrics(before, after)
      const s = stats(res.frames)
      return {
        wall_ms: round(res.wallMs),
        p50_ms: s.p50,
        p95_ms: s.p95,
        p99_ms: s.p99,
        fps: round((res.frames.length / res.wallMs) * 1000),
        slow_frames_16: res.frames.filter(f => f > 16.7).length,
        ...d
      }
    }

    await runOne()
    await sleep(250)

    for (let i = 0; i < runs; i++) {
      runResults.push(await runOne())
      await sleep(250)
    }

    if (profileDir) {
      const { profile } = await withCpuProfile(cdp, runOne)
      const out = join(profileDir, `typing_under_load-${Date.now()}.cpuprofile`)
      writeFileSync(out, JSON.stringify(profile))
      console.log(`[profile] typing_under_load top self-time -> ${out}`)
      for (const r of cpuProfileTopSelf(profile, 10)) {
        console.log(`   ${r.ms.toFixed(1).padStart(7)}ms  ${r.name.padEnd(32)} ${r.url}:${r.line}`)
      }
    }
  } finally {
    await cdp.eval(CLEANUP_TILES)
    await sleep(250)
  }
  return runResults
}

// 3. Multi-tab concurrent streaming + tab reveal with 6 populated agent tabs + 300 sidebar sessions
async function benchMultitabStream(cdp, runs, profileDir) {
  const runOne = async () => {
    const beforeAll = perfMetricsMap(await cdp.send('Performance.getMetrics'))
    await cdp.eval(SEED_WORKSPACE_TILES('mt', 6, 20, true, true, 300))
    const revealMs = await revealTilesTimed(cdp)

    const beforeStream = perfMetricsMap(await cdp.send('Performance.getMetrics'))
    const streamRes = await cdp.eval(`(async () => {
      const hook = window.__HERMES_SESSION_TILES__
      const frames = []
      const longtasks = []
      let stop = false
      let last = performance.now()
      const tickFrame = () => {
        if (stop) return
        const now = performance.now()
        frames.push(now - last)
        last = now
        requestAnimationFrame(tickFrame)
      }
      requestAnimationFrame(tickFrame)
      let po = null
      try {
        po = new PerformanceObserver(l => { for (const e of l.getEntries()) longtasks.push(e.duration) })
        po.observe({ entryTypes: ['longtask'] })
      } catch {}

      const chunk = 'A streamed review sentence with **bold**, \`code\`, and prose.\\n\\n'
      const totalTicks = 100
      const tStart = performance.now()
      await new Promise(resolve => {
        let pushed = 0
        const step = () => {
          for (const { rid } of window.__BENCH_TILES__) {
            hook.update(rid, prev => {
              if (!prev.streamId) return prev
              const messages = prev.messages.map(m => {
                if (m.id !== prev.streamId) return m
                const parts = m.parts.slice()
                const lastPart = parts[parts.length - 1]
                if (lastPart && lastPart.type === 'text') {
                  parts[parts.length - 1] = { type: 'text', text: lastPart.text + chunk }
                } else {
                  parts.push({ type: 'text', text: chunk })
                }
                return { ...m, parts }
              })
              return { ...prev, messages }
            })
          }
          pushed += 1
          if (pushed < totalTicks) window.__BENCH_TIMER__ = setTimeout(step, 33)
          else window.__BENCH_TIMER__ = setTimeout(resolve, 400)
        }
        window.__BENCH_TIMER__ = setTimeout(step, 33)
      })
      const wallMs = performance.now() - tStart
      stop = true
      try { po && po.disconnect() } catch {}
      return { frames, longtasks, wallMs }
    })()`)
    const afterStream = perfMetricsMap(await cdp.send('Performance.getMetrics'))
    await cdp.eval(CLEANUP_TILES)
    await sleep(300)

    const d = diffMetrics(beforeStream, afterStream)
    const dAll = diffMetrics(beforeAll, afterStream)
    const fs = stats(streamRes.frames)
    const rs = stats(revealMs)
    return {
      wall_ms: round(streamRes.wallMs),
      p50_ms: fs.p50,
      p95_ms: fs.p95,
      p99_ms: fs.p99,
      fps: round((streamRes.frames.length / streamRes.wallMs) * 1000),
      slow_frames_33: streamRes.frames.filter(f => f > 33).length,
      longtasks_n: streamRes.longtasks.length,
      longtask_max_ms: round(streamRes.longtasks.length ? Math.max(...streamRes.longtasks) : 0),
      reveal_p95_ms: rs.p95,
      reveal_max_ms: rs.max,
      total_script_ms: dAll.script_ms,
      ...d
    }
  }

  // 1 warmup
  await runOne()

  const runResults = []
  for (let i = 0; i < runs; i++) {
    runResults.push(await runOne())
  }
  if (profileDir) {
    const { profile } = await withCpuProfile(cdp, runOne)
    const out = join(profileDir, `multitab_stream-${Date.now()}.cpuprofile`)
    writeFileSync(out, JSON.stringify(profile))
    console.log(`[profile] multitab_stream top self-time -> ${out}`)
    for (const r of cpuProfileTopSelf(profile, 10)) {
      console.log(`   ${r.ms.toFixed(1).padStart(7)}ms  ${r.name.padEnd(32)} ${r.url}:${r.line}`)
    }
  }
  return runResults
}

// 4. WingBreeze 60-frame boot-overlay engine benchmark on the real PNG + shipped preset
async function benchWingBreeze(runs) {
  const { createWingBreeze } = await import(join(DESKTOP_DIR, 'src/lib/wing-breeze/engine.ts'))
  const preset = JSON.parse(readFileSync(join(DESKTOP_DIR, 'src/lib/wing-breeze/downstroke-bursts.json'), 'utf8'))
  const source = decodePngRgba(join(DESKTOP_DIR, 'src/assets/wing-engraved.png'))
  // Exact settings from gateway-connecting-overlay.tsx at real 928x522 canvas size
  const settings = {
    ...preset,
    width: 928,
    height: 522,
    background: null,
    ink: '#3b82f6',
    wing: { ...preset.wing, dotSize: 1, widthPct: 42, offsetXPct: 3, offsetYPct: 4 }
  }
  const framesPerRun = 60
  const runOne = () => {
    const engine = createWingBreeze(source, settings)
    const out = new Uint32Array(settings.width * settings.height)
    const dur = engine.duration
    const frameTimes = []
    const cpuBefore = process.cpuUsage()
    const t0 = performance.now()
    for (let f = 0; f < framesPerRun; f++) {
      const f0 = performance.now()
      engine.render((f / framesPerRun) * dur, out)
      frameTimes.push(performance.now() - f0)
    }
    const wallMs = performance.now() - t0
    const cpu = process.cpuUsage(cpuBefore)
    const s = stats(frameTimes)
    const hash = createHash('sha256').update(Buffer.from(out.buffer)).digest('hex').slice(0, 16)
    return {
      wall_ms: round(wallMs),
      p50_ms: s.p50,
      p95_ms: s.p95,
      p99_ms: s.p99,
      fps: round((framesPerRun / wallMs) * 1000),
      script_ms: round((cpu.user + cpu.system) / 1000),
      recalc_style_ms: 0,
      layout_ms: 0,
      js_heap_mb: round(process.memoryUsage().rss / (1024 * 1024)),
      last_frame_hash: hash
    }
  }
  // 1 warmup
  runOne()
  const runResults = []
  for (let i = 0; i < runs; i++) runResults.push(runOne())
  return runResults
}

// 5. Cold start (warm V8 code cache, fresh empty HERMES_HOME per run, zero ~/.hermes reads) + boot bundle size
async function benchColdStart(runs, portBase) {
  const bundle = computeBundleMetrics()
  const pickNumeric = timings => Object.fromEntries(Object.entries(timings).filter(([, v]) => typeof v === 'number'))
  const userDataDir = mkdtempSync(join(tmpdir(), 'hermes-perf-cold-ud-'))
  const samples = []
  try {
    for (let i = 0; i <= runs; i++) {
      const inst = await startIsolatedInstance({
        port: portBase + i,
        devPort: 5274 + i,
        prod: true,
        coldStart: true,
        userDataDir,
        seedConfig: false
      })
      if (i > 0) samples.push(pickNumeric(inst.timings))
      inst.teardown()
      await sleep(2500)
    }
  } finally {
    try {
      rmSync(userDataDir, { recursive: true, force: true })
    } catch {
      // best-effort
    }
  }
  return samples.map(s => ({
    wall_ms: s.spawn_to_driver_ms ?? 0,
    p50_ms: s.nav_to_read_ms ?? 0,
    p95_ms: s.dom_content_loaded_ms ?? 0,
    p99_ms: s.spawn_to_cdp_ms ?? 0,
    fps: 0,
    script_ms: s.nav_to_read_ms ?? 0,
    recalc_style_ms: 0,
    layout_ms: 0,
    js_heap_mb: 0,
    ...bundle
  }))
}

function summarizeRuns(name, runResults) {
  const col = k => runResults.map(r => r[k]).filter(v => typeof v === 'number')
  const wallS = stats(col('wall_ms'))
  const p50S = stats(col('p50_ms'))
  const p95S = stats(col('p95_ms'))
  const p99S = stats(col('p99_ms'))
  const fpsS = stats(col('fps'))
  const scriptS = stats(col('script_ms'))
  const recalcS = stats(col('recalc_style_ms'))
  const layoutS = stats(col('layout_ms'))
  const heapS = stats(col('js_heap_mb'))

  // Primary summary metric per workload
  const extra = {}
  for (const k of ['slow_frames_33', 'slow_frames_16', 'longtasks_n', 'longtask_max_ms', 'reveal_p95_ms', 'reveal_max_ms', 'recalc_style_count', 'layout_count', 'nodes', 'eager_js_kb', 'total_boot_js_kb', 'total_script_ms']) {
    const vals = col(k)
    if (vals.length) extra[k] = stats(vals).p50
  }
  const hash = runResults[0]?.last_frame_hash
  if (hash) extra.last_frame_hash = hash

  return {
    workload: name,
    runs: runResults.length,
    wall_p50_ms: wallS.p50,
    wall_cv_pct: wallS.cv_pct,
    p50_ms: p50S.p50,
    p95_ms: p95S.p50,
    p95_stdev_ms: p95S.stdev,
    p95_cv_pct: p95S.cv_pct,
    p99_ms: p99S.p50,
    throughput_fps: fpsS.p50,
    cpu_script_ms: scriptS.p50,
    recalc_style_ms: recalcS.p50,
    layout_ms: layoutS.p50,
    peak_mem_mb: heapS.max,
    extra: JSON.stringify(extra)
  }
}

const CSV_HEADER = [
  'timestamp', 'label', 'status', 'workload', 'runs',
  'wall_p50_ms', 'wall_cv_pct', 'p50_ms', 'p95_ms', 'p95_stdev_ms', 'p95_cv_pct', 'p99_ms',
  'throughput_fps', 'cpu_script_ms', 'recalc_style_ms', 'layout_ms', 'peak_mem_mb', 'extra'
].join(',')

function toCsvRow(ts, label, status, row) {
  const esc = v => {
    const s = String(v ?? '')
    return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s
  }
  return [
    ts, label, status, row.workload, row.runs,
    row.wall_p50_ms, row.wall_cv_pct, row.p50_ms, row.p95_ms, row.p95_stdev_ms, row.p95_cv_pct, row.p99_ms,
    row.throughput_fps, row.cpu_script_ms, row.recalc_style_ms, row.layout_ms, row.peak_mem_mb, row.extra
  ].map(esc).join(',')
}

async function main() {
  const flags = parseArgs(process.argv.slice(2))
  const runs = Number(flags.runs ?? 5)
  const isBaseline = Boolean(flags.baseline)
  const label = String(flags.label ?? (isBaseline ? 'baseline' : 'run'))
  const status = String(flags.status ?? (isBaseline ? 'baseline' : 'candidate'))
  const port = Number(flags.port ?? 9362)
  const profileDir = typeof flags['profile-dir'] === 'string' ? resolve(flags['profile-dir']) : null
  if (profileDir) mkdirSync(profileDir, { recursive: true })

  const allWorkloads = ['resize_drag', 'typing_under_load', 'multitab_stream', 'wing_breeze_60f', 'cold_start']
  const selected = flags.only ? String(flags.only).split(',').map(s => s.trim()).filter(Boolean) : allWorkloads

  if (!flags['skip-build']) {
    console.log('[bench] building production Desktop renderer + main (VITE_PERF_PROBE=1)...')
    await buildProdRenderer()
  }

  const summaries = []

  // Run pure-V8 wing_breeze first (fast, no Electron needed)
  if (selected.includes('wing_breeze_60f')) {
    console.log(`\n[bench] running wing_breeze_60f (${runs} runs)...`)
    const res = await benchWingBreeze(runs)
    summaries.push(summarizeRuns('wing_breeze_60f', res))
  }

  // Run steady-state Electron interactive workloads inside one connected prod instance
  const liveSelected = selected.filter(w => ['resize_drag', 'typing_under_load', 'multitab_stream'].includes(w))
  if (liveSelected.length) {
    console.log(`\n[bench] launching isolated connected production Electron for: ${liveSelected.join(', ')}...`)
    const inst = await startIsolatedInstance({ port, devPort: 5274, prod: true, settleMs: 1500, seedConfig: false })
    const { cdp, teardown } = inst
    try {
      await cdp.send('Runtime.enable')
      await cdp.send('Performance.enable')
      const gone = await waitOverlayGone(cdp, 45000)
      console.log(`[bench] gateway connected=${inst.connected}, overlayGone=${gone}`)
      if (!gone) throw new Error('GatewayConnectingOverlay did not dismiss within 45s — aborting live bench')
      await sleep(800)

      if (liveSelected.includes('resize_drag')) {
        console.log(`[bench] running resize_drag (${runs} runs)...`)
        summaries.push(summarizeRuns('resize_drag', await benchResizeDrag(cdp, runs, profileDir)))
      }
      if (liveSelected.includes('typing_under_load')) {
        console.log(`[bench] running typing_under_load (${runs} runs)...`)
        summaries.push(summarizeRuns('typing_under_load', await benchTypingUnderLoad(cdp, runs, profileDir)))
      }
      if (liveSelected.includes('multitab_stream')) {
        console.log(`[bench] running multitab_stream (${runs} runs)...`)
        summaries.push(summarizeRuns('multitab_stream', await benchMultitabStream(cdp, runs, profileDir)))
      }
    } finally {
      teardown()
      await sleep(1000)
    }
  }

  // Run cold_start (fresh warm-cache launches)
  if (selected.includes('cold_start')) {
    console.log(`\n[bench] running cold_start (${runs} warm-cache fresh launches)...`)
    summaries.push(summarizeRuns('cold_start', await benchColdStart(runs, port + 10)))
  }

  const ts = new Date().toISOString()
  console.log('\n================ BENCHMARK SUMMARY ================')
  for (const row of summaries) {
    console.log(
      `${row.workload.padEnd(18)} wall=${String(row.wall_p50_ms).padStart(7)}ms (CV ${String(row.wall_cv_pct).padStart(4)}%) ` +
      `p50=${String(row.p50_ms).padStart(6)}ms p95=${String(row.p95_ms).padStart(6)}ms (CV ${String(row.p95_cv_pct).padStart(4)}%) ` +
      `p99=${String(row.p99_ms).padStart(6)}ms fps=${String(row.throughput_fps).padStart(5)} ` +
      `recalc=${String(row.recalc_style_ms).padStart(6)}ms layout=${String(row.layout_ms).padStart(5)}ms ` +
      `script=${String(row.cpu_script_ms).padStart(6)}ms mem=${String(row.peak_mem_mb).padStart(5)}MB  ${row.extra}`
    )
  }

  if (isBaseline) {
    const lines = [CSV_HEADER, ...summaries.map(r => toCsvRow(ts, 'baseline', 'baseline', r))]
    writeFileSync(BASELINE_CSV, lines.join('\n') + '\n')
    console.log(`\n[bench] saved baseline to ${BASELINE_CSV}`)
  }

  if (!existsSync(RESULTS_CSV)) {
    writeFileSync(RESULTS_CSV, CSV_HEADER + '\n')
  }
  const rows = summaries.map(r => toCsvRow(ts, label, status, r)).join('\n') + '\n'
  appendFileSync(RESULTS_CSV, rows)
  console.log(`[bench] appended results (${label}/${status}) to ${RESULTS_CSV}`)

  process.exit(0)
}

main().catch(err => {
  console.error('[bench] FAILED:', err.stack ?? err.message)
  process.exit(1)
})
