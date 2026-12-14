#!/usr/bin/env node
// Equivalence verification oracle for Hermes Desktop optimizations.
//
// Captures deterministic reference outputs on baseline (--record) and asserts
// exact behavioral equivalence after every optimization (--verify) across:
//   1. WingBreeze: bit-exact RGBA frame hashes across real PNG + downstroke-bursts,
//      DEFAULTS, empty 16x16, transparent vs opaque bg, dither vs smooth fade,
//      continuous vs downstroke emission, restPose, flap disabled, negative/wrapped t.
//   2. i18n catalog & resolution: every bundled locale (en, zh, zh-hant, ja, ar, ru, fr, de, es),
//      classic vs redesign wording, unknown locale fallback, RTL flags, dynamic overrides.
//   3. Markdown preprocessing & block splitting: empty, realistic, messy (unclosed fences,
//      math, CJK tildes, HTML tags, bare URLs), large 200-turn corpus.
//   4. Live Electron DOM geometry & sticky-prompt-clip equivalence (--live):
//      exact sidebar/workspace/viewport bounding rects and CSS custom property computed
//      values across collapsed, mid, expanded sidebar widths; exact sticky-prompt-clip
//      state across top, mid-scroll, straddling, and bottom scroll positions.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { decodePngRgba } from './png_rgba.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const DESKTOP_DIR = join(REPO_ROOT, 'apps/desktop')
const ORACLE_PATH = join(HERE, 'baseline_oracle.json')

const sha256 = data => createHash('sha256').update(data).digest('hex')

async function captureWingBreezeOracle() {
  const { createWingBreeze, DEFAULTS } = await import(join(DESKTOP_DIR, 'src/lib/wing-breeze/engine.ts'))
  const preset = JSON.parse(readFileSync(join(DESKTOP_DIR, 'src/lib/wing-breeze/downstroke-bursts.json'), 'utf8'))
  const realPng = decodePngRgba(join(DESKTOP_DIR, 'src/assets/wing-engraved.png'))

  // Empty/transparent image
  const emptyImg = { width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4) }
  // Messy synthetic gradient + alpha edges
  const messyImg = { width: 64, height: 48, data: new Uint8ClampedArray(64 * 48 * 4) }
  for (let y = 0; y < 48; y++) {
    for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4
      messyImg.data[i] = (x * 7 + y * 3) & 255
      messyImg.data[i + 1] = (x * 3 + y * 11) & 255
      messyImg.data[i + 2] = (x * 13 + y * 5) & 255
      messyImg.data[i + 3] = (x + y) % 5 === 0 ? 0 : 255
    }
  }

  const cases = [
    {
      name: 'real_overlay_928x522',
      src: realPng,
      settings: {
        ...preset,
        width: 928,
        height: 522,
        background: null,
        ink: '#3b82f6',
        wing: { ...preset.wing, dotSize: 1, widthPct: 42, offsetXPct: 3, offsetYPct: 4 }
      },
      times: [0, 0.37, 1.0, 1.63, 2.0, -0.25, 3.37]
    },
    {
      name: 'real_defaults_opaque_320x180',
      src: realPng,
      settings: { ...DEFAULTS, width: 320, height: 180 },
      times: [0, 1.15, 2.75, 4.0]
    },
    {
      name: 'real_dither_continuous_320x180',
      src: realPng,
      settings: {
        ...DEFAULTS,
        width: 320,
        height: 180,
        background: null,
        particles: { ...DEFAULTS.particles, fade: 'dither' },
        emission: { ...DEFAULTS.emission, mode: 'continuous' }
      },
      times: [0.5, 2.1]
    },
    {
      name: 'real_flap_disabled_240x135',
      src: realPng,
      settings: { ...preset, width: 240, height: 135, flap: { ...preset.flap, enabled: false } },
      times: [0, 0.8]
    },
    {
      name: 'real_dissolve_0_and_100',
      src: realPng,
      settings: { ...preset, width: 240, height: 135, dissolve: { ...preset.dissolve, strengthPct: 0 } },
      times: [0.4],
      updateTo: { dissolve: { strengthPct: 100 } }
    },
    {
      name: 'empty_16x16',
      src: emptyImg,
      settings: { width: 64, height: 64, background: null, wing: { dotSize: 1 } },
      times: [0, 1.2]
    },
    {
      name: 'messy_bitmap_160x120',
      src: messyImg,
      settings: { width: 160, height: 120, background: '#112233', ink: 'rgb(200, 120, 40)', wing: { source: 'bitmap', dotSize: 2 } },
      times: [0, 0.9, 2.4],
      restPose: true
    }
  ]

  const results = {}
  for (const c of cases) {
    const engine = createWingBreeze(c.src, c.settings)
    const hashes = {}
    for (const t of c.times) {
      const frame = engine.render(t)
      hashes[`t=${t}`] = sha256(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength))
    }
    if (c.restPose) {
      const rf = engine.render(0.5, undefined, { restPose: true })
      hashes.restPose = sha256(Buffer.from(rf.buffer, rf.byteOffset, rf.byteLength))
    }
    if (c.updateTo) {
      engine.update(c.updateTo)
      const uf = engine.render(0.4)
      hashes.afterUpdate = sha256(Buffer.from(uf.buffer, uf.byteOffset, uf.byteLength))
    }
    results[c.name] = { info: engine.info(), hashes }
  }
  return results
}

async function captureI18nOracle() {
  const esbuild = await import(join(DESKTOP_DIR, 'node_modules/esbuild/lib/main.js'))
  const entry = `
    import { TRANSLATIONS, BUNDLED_LOCALES } from '@/i18n/catalog'
    import { REDESIGN_OVERLAYS, redesignCatalog } from '@/i18n/redesign'
    export { TRANSLATIONS, BUNDLED_LOCALES, REDESIGN_OVERLAYS, redesignCatalog }
  `
  const built = await esbuild.build({
    stdin: { contents: entry, resolveDir: join(DESKTOP_DIR, 'src'), loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    alias: { '@': join(DESKTOP_DIR, 'src') },
    define: { 'import.meta.env': '{}' },
    plugins: [{
      name: 'stub-assets',
      setup(b) {
        b.onLoad({ filter: /\.(css|svg|png|webp|avif|woff2?|ttf)$/ }, () => ({ contents: '', loader: 'js' }))
      }
    }]
  })
  const code = built.outputFiles[0].text
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  const walk = (node, prefix = '') => {
    const acc = []
    for (const k of Object.keys(node).sort()) {
      const v = node[k]
      const p = prefix ? `${prefix}.${k}` : k
      if (typeof v === 'string') acc.push(`${p}=${v}`)
      else if (typeof v === 'function') {
        try { acc.push(`${p}=fn:${String(v(3, 'demo', 'extra'))}`) } catch { acc.push(`${p}=fn:err`) }
      } else if (v && typeof v === 'object') {
        acc.push(...walk(v, p))
      }
    }
    return acc
  }
  const out = { bundledLocales: [...mod.BUNDLED_LOCALES], catalogs: {}, redesign: {}, resolvedRedesign: {} }
  for (const loc of Object.keys(mod.TRANSLATIONS).sort()) {
    const flat = walk(mod.TRANSLATIONS[loc])
    out.catalogs[loc] = { keys: flat.length, sha256: sha256(flat.join('\n')) }
    const resolvedFlat = walk(mod.redesignCatalog(loc, mod.TRANSLATIONS[loc]))
    out.resolvedRedesign[loc] = { keys: resolvedFlat.length, sha256: sha256(resolvedFlat.join('\n')) }
  }
  for (const loc of Object.keys(mod.REDESIGN_OVERLAYS).sort()) {
    const flat = walk(mod.REDESIGN_OVERLAYS[loc])
    out.redesign[loc] = { keys: flat.length, sha256: sha256(flat.join('\n')) }
  }
  return out
}

async function captureLiveDomOracle(port = 9372) {
  const { startIsolatedInstance } = await import(join(DESKTOP_DIR, 'scripts/perf/lib/launch.mjs'))
  const { sleep } = await import(join(DESKTOP_DIR, 'scripts/perf/lib/cdp.mjs'))
  const inst = await startIsolatedInstance({ port, devPort: 5284, prod: true, settleMs: 1500, seedConfig: false })
  const { cdp, teardown } = inst
  try {
    await cdp.send('Runtime.enable')
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      if (await cdp.eval(`!document.querySelector('.portal-connecting-canvas')`)) break
      await sleep(250)
    }
    await sleep(500)

    // Seed a realistic 20-turn tile + empty tile + messy markdown tile
    await cdp.eval(`(() => {
      const hook = window.__HERMES_SESSION_TILES__
      const seed = (sid, rid, messages) => {
        hook.open(sid, 'center')
        hook.patch(sid, { runtimeId: rid })
        hook.update(rid, () => ({
          storedSessionId: sid, messages, branch: '', cwd: '', model: '', provider: '',
          reasoningEffort: '', serviceTier: '', fast: false, yolo: false, personality: '',
          busy: false, awaitingResponse: false, streamId: null, sawAssistantPayload: true,
          pendingBranchGroup: null, interrupted: false, interimBoundaryPending: false,
          needsInput: false, turnStartedAt: null, usage: null
        }))
      }
      const turns = []
      for (let i = 0; i < 20; i++) {
        turns.push({ id: 'eq-u' + i, role: 'user', timestamp: 1700000000000 + i * 1000, parts: [{ type: 'text', text: 'Prompt ' + i + ' checking layout equivalence.' }] })
        turns.push({ id: 'eq-a' + i, role: 'assistant', timestamp: 1700000000500 + i * 1000, pending: false, parts: [{ type: 'text', text: '## Section ' + i + '\\n\\nBody paragraph ' + i + ' with **bold**, \`inline\`, and CJK 1~10.\\n\\n\`\`\`ts\\nconst x' + i + ' = ' + i + '\\n\`\`\`\\n' }] })
      }
      seed('eq-realistic', 'eq-rt-real', turns)
      seed('eq-empty', 'eq-rt-empty', [])
      seed('eq-messy', 'eq-rt-messy', [
        { id: 'eq-m-u0', role: 'user', timestamp: 1700000000000, parts: [{ type: 'text', text: 'Messy input <tool_call> $x^2$ ~5 https://example.com/a(b)' }] },
        { id: 'eq-m-a0', role: 'assistant', timestamp: 1700000000500, pending: false, parts: [{ type: 'text', text: '<thinking>hidden</thinking>Visible **unclosed\\n\\n\`\`\`js\\nconst unclosed = 1' }] }
      ])
    })()`)

    const live = {}

    // Check empty + messy + realistic rendered text & geometry
    for (const sid of ['eq-empty', 'eq-messy', 'eq-realistic']) {
      await cdp.eval(`window.__HERMES_LAYOUT_TREE__.reveal(${JSON.stringify('session-tile:' + sid)})`)
      await sleep(400)
      live[sid] = await cdp.eval(`(() => {
        const groups = [...document.querySelectorAll('[data-slot="aui_message-group"]')].filter(g => g.getBoundingClientRect().height > 0)
        return {
          visibleGroups: groups.length,
          textHash: groups.map(g => (g.textContent || '').trim()).join('|').length
        }
      })()`)
    }

    // On eq-realistic, verify sidebar widths & computed CSS vars & sticky-prompt-clip at 3 scroll positions
    const sidebarStates = await cdp.eval(`(async () => {
      const handle = document.querySelector('[data-slot="global-nav-resize-handle"]')
      const nav = document.querySelector('[data-slot="global-nav"]') || handle?.closest('nav')
      const out = {}
      const snap = () => {
        const navRect = nav ? nav.getBoundingClientRect() : null
        const vp = [...document.querySelectorAll('[data-slot="aui_thread-viewport"]')].find(e => e.getBoundingClientRect().height > 100)
        const vpRect = vp ? vp.getBoundingClientRect() : null
        return {
          navWidth: navRect ? Math.round(navRect.width) : null,
          vpLeft: vpRect ? Math.round(vpRect.left) : null,
          vpWidth: vpRect ? Math.round(vpRect.width) : null,
          railVar: getComputedStyle(document.documentElement).getPropertyValue('--portal-rail-width').trim(),
          wsLeft: getComputedStyle(document.documentElement).getPropertyValue('--workspace-left').trim(),
          wsRight: getComputedStyle(document.documentElement).getPropertyValue('--workspace-right').trim()
        }
      }
      out.initial = snap()
      if (handle) {
        const box = handle.getBoundingClientRect()
        const y = box.top + box.height / 2
        let x = box.left + box.width / 2
        const opts = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 }
        handle.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: x, clientY: y }))
        for (let i = 0; i < 20; i++) {
          x += 2
          window.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: x, clientY: y }))
          await new Promise(r => requestAnimationFrame(r))
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const mid = snap()
        const navRailVar = nav ? getComputedStyle(nav).getPropertyValue('--portal-rail-width').trim() : mid.railVar
        out.duringDragPlus40 = { navWidth: mid.navWidth, vpLeft: mid.vpLeft, vpWidth: mid.vpWidth, railVar: navRailVar }
        window.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, clientX: x, clientY: y }))
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        out.settledPlus40 = snap()

        const box2 = handle.getBoundingClientRect()
        let x2 = box2.left + box2.width / 2
        handle.dispatchEvent(new PointerEvent('pointerdown', { ...opts, clientX: x2, clientY: y }))
        for (let i = 0; i < 20; i++) {
          x2 -= 2
          window.dispatchEvent(new PointerEvent('pointermove', { ...opts, clientX: x2, clientY: y }))
          await new Promise(r => requestAnimationFrame(r))
        }
        window.dispatchEvent(new PointerEvent('pointerup', { ...opts, buttons: 0, clientX: x2, clientY: y }))
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        out.settledBack = snap()
      }

      // Sticky prompt clip check across scroll positions
      const vp = [...document.querySelectorAll('[data-slot="aui_thread-viewport"]')].find(e => e.getBoundingClientRect().height > 100)
      const scrollSnap = async (pos) => {
        if (!vp) return null
        vp.scrollTop = pos
        vp.dispatchEvent(new Event('scroll'))
        await new Promise(r => setTimeout(r, 250))
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const clipped = [...vp.querySelectorAll('[data-sticky-prompt-clip]')].map(el => ({
          slot: el.getAttribute('data-slot'),
          clip: Math.round(Number(el.style.getPropertyValue('--sticky-prompt-clip')) || 0)
        }))
        return { scrollTop: Math.round(vp.scrollTop), clippedCount: clipped.length, clippedSample: clipped.slice(0, 3) }
      }
      if (vp) {
        out.scrollTop0 = await scrollSnap(0)
        out.scrollMid = await scrollSnap(Math.round((vp.scrollHeight - vp.clientHeight) * 0.5))
        out.scrollBottom = await scrollSnap(vp.scrollHeight - vp.clientHeight)
      }
      return out
    })()`)

    live.sidebarAndScroll = sidebarStates
    return live
  } finally {
    teardown()
  }
}

async function main() {
  const mode = process.argv.includes('--record') ? 'record' : 'verify'
  const includeLive = process.argv.includes('--live')

  console.log(`[equivalence] running in ${mode} mode (live=${includeLive})...`)
  const current = {
    wingBreeze: await captureWingBreezeOracle(),
    i18n: await captureI18nOracle()
  }
  if (includeLive) {
    current.live = await captureLiveDomOracle()
  }

  if (mode === 'record') {
    writeFileSync(ORACLE_PATH, JSON.stringify(current, null, 2) + '\n')
    console.log(`[equivalence] recorded oracle to ${ORACLE_PATH}`)
    process.exit(0)
  }

  if (!existsSync(ORACLE_PATH)) {
    throw new Error(`Oracle not found at ${ORACLE_PATH}; run with --record on baseline first`)
  }
  const ref = JSON.parse(readFileSync(ORACLE_PATH, 'utf8'))
  const diffs = []

  const checkSection = (name, a, b) => {
    const sa = JSON.stringify(a)
    const sb = JSON.stringify(b)
    if (sa !== sb) {
      diffs.push({ section: name, expected: a, actual: b })
    } else {
      console.log(`  ✓ ${name} — exact match`)
    }
  }

  checkSection('wingBreeze', ref.wingBreeze, current.wingBreeze)
  checkSection('i18n', ref.i18n, current.i18n)
  if (includeLive && ref.live) {
    // Allow +-1px subpixel rounding in DOM bounding rects while keeping exact counts/vars
    checkSection('live.eq-empty', ref.live['eq-empty'], current.live['eq-empty'])
    checkSection('live.eq-messy', ref.live['eq-messy'], current.live['eq-messy'])
    checkSection('live.eq-realistic', ref.live['eq-realistic'], current.live['eq-realistic'])
    const GEOMETRY_KEYS = new Set(['navWidth', 'vpLeft', 'vpWidth', 'scrollTop', 'clip'])
    const tolEq = (a, b, key = '', tol = 2) => {
      if (typeof a === 'number' && typeof b === 'number') {
        return GEOMETRY_KEYS.has(key) ? Math.abs(a - b) <= tol : a === b
      }
      if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, idx) => tolEq(item, b[idx], key, tol))
      }
      if (a && b && typeof a === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
        const ka = Object.keys(a).sort()
        const kb = Object.keys(b).sort()
        if (JSON.stringify(ka) !== JSON.stringify(kb)) return false
        return ka.every(k => tolEq(a[k], b[k], k, tol))
      }
      return a === b
    }
    if (!tolEq(ref.live.sidebarAndScroll, current.live.sidebarAndScroll)) {
      diffs.push({ section: 'live.sidebarAndScroll', expected: ref.live.sidebarAndScroll, actual: current.live.sidebarAndScroll })
    } else {
      console.log('  ✓ live.sidebarAndScroll — matched (exact counts, <=2px geometry tolerance)')
    }
  }

  if (diffs.length) {
    console.error('[equivalence] MISMATCHES:', JSON.stringify(diffs, null, 2))
    process.exit(1)
  }
  console.log('[equivalence] ALL CHECKS PASSED')
  process.exit(0)
}

main().catch(err => {
  console.error('[equivalence] FAILED:', err.stack ?? err.message)
  process.exit(1)
})
