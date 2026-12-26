#!/usr/bin/env node
import fs from 'node:fs'
/**
 * Patches the installed `9router` package.
 *
 * 1. Capability aliases: model ids that only differ from a known one still inherit its
 *    capabilities (`deepseek-v4p1-flash` ← `deepseek-v4.1-flash`, which upstream declares with
 *    `vision: true`). Only objects carrying `vision:` are cloned, so pricing tables and provider
 *    model lists are untouched.
 *
 * 2. Vision for the deepseek ids (`GENERIC_CAPS_PATTERN`): a model with no exact capability entry
 *    is resolved through an ordered glob pattern list, and the `*deepseek-v4*` entry declares
 *    `reasoning` without `vision` — so `deepseek-v4.1-flash` and its `deepseek-v4p1-flash` alias
 *    both report `vision: false` and refuse image input. This inserts a vision-carrying pattern for
 *    each id ahead of the generic one. A release whose generic pattern already has `vision:` needs
 *    nothing, and the patch then leaves the list alone. 0.5.104 ships a `*deepseek-v4.*` pattern
 *    that carries `vision`, so the dotted id resolves through it; the alias still needs its own.
 *
 * 3. Account-scoped 4xx: 0.5.81's `checkFallbackError` hands any 4xx that matched no rule straight
 *    back to the client, so a provider holding several keys stops falling back the moment one key
 *    answers a 412 (Fireworks: "account is suspended"). The gate ships minified; it is rewritten to
 *    the request-scoped allowlist (400/405/406/413/414/415/422) that upstream's fix uses. 0.5.112
 *    added `requestScoped:!0` to the gate's decision object — the combo runner reads it as "try the
 *    next model in the combo", so the rewrite keeps it; account rotation only reads `shouldFallback`.
 *    A gate already in the allowlist form matches nothing and is left alone; one that matches
 *    neither shape is reported, never counted as fixed.
 *
 * 4. Batch delete (`scripts/patches/batchDelete.js`): the dashboard's "Delete Selected" awaited one
 *    `DELETE /api/providers/:id` per key, and each one is a round trip plus a pool renumber inside
 *    its own transaction — O(n) network and O(n²) row writes. The providers route gains a
 *    `DELETE` taking `{ ids }` that deletes the set in one transaction and renumbers each touched
 *    provider once, and the button posts that instead.
 *
 *    The handler needs the store's own DB handle, so the injected `require` has to name the module
 *    the bundle defines. That id is **derived** (`resolveDbModuleId`), never pinned: pinning it to
 *    the `36366` of 0.5.104 made every release from 0.5.112 onward require a module that does not
 *    exist, which took the *whole* route module down — `GET /api/providers` answered 500, not just
 *    the new `DELETE`. A require whose id is missing resolves to `undefined` and throws on load.
 *
 * 5. Process safety (`scripts/patches/processScan.cjs`): the CLI kills processes it should not.
 *    Its stale-process sweep takes a pid from the second whitespace token of a matched `ps` line,
 *    and `killProcessOnPort()` runs `lsof -ti:<port>` — which lists *clients* as well as
 *    listeners — then kills the first pid. A supervisor that health-checks that port is such a
 *    client, so starting the router can kill the panel that started it. Reported upstream
 *    (decolua/9router#4295, proposed in #4294 but still unmerged); this keeps the fix in place.
 *
 * Re-running is a no-op. Every file is replaced through a temp file + rename: pnpm hardlinks
 * package files from its content-addressed store, and editing in place would corrupt it.
 */
// @ts-check
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { patchFallbackGuard } from './patches/fallbackGuard.js'
import { declaresModule, patchBatchDelete, patchProviderRoute, resolveDbModuleId } from './patches/batchDelete.js'
import { balancedEnd, patchProviderPage } from './patches/providerPage.js'
import { hasReasoningTarget, patchReasoningInject, reasoningDroppers } from './patches/reasoningInject.js'
import { DROPPED_REQUEST_FIELDS, hasRequestFieldTarget, patchRequestFieldDrops } from './patches/requestFieldDrops.js'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))

const ALIASES = [
  { from: 'deepseek-v4.1-flash', to: 'deepseek-v4p1-flash' },
]

/**
 * The caps-pattern list is matched in order and the first hit wins, so the two deepseek ids
 * need their own entries *before* the generic one they fall through to. The
 * `*deepseek-v4*` entry carries `reasoning` but no `vision`, which is the capability both ids lose.
 */
const GENERIC_CAPS_PATTERN = '*deepseek-v4*'
const VISION_CAPS_PATTERNS = ['*deepseek-v4.1-flash*', '*deepseek-v4p1-flash*']

const BUNDLE_DIR = ['app', '.next-cli-build']
const VENDOR_MODULE = ['patches', 'processScan.cjs']
const MODULE_TARGET = ['src', 'lib', 'processScan.js']
const CLI_TARGET = 'cli.js'
const PROVIDERS_ROUTE = ['app', '.next-cli-build', 'server', 'app', 'api', 'providers', 'route.js']

const argv = new Set(process.argv.slice(2))
const checkOnly = argv.has('--check')
const optional = argv.has('--optional')

// Escape hatch for installs that did not ask for the 9router integration.
if (process.env.HOME_HOSTED_SKIP_9ROUTER_PATCH === '1')
  process.exit(0)

const require = createRequire(import.meta.url)

function resolveRouterDir() {
  try {
    return path.dirname(require.resolve('9router/package.json'))
  }
  catch {
    const fallback = path.join(process.cwd(), 'node_modules', '9router')
    return fs.existsSync(fallback) ? fallback : null
  }
}

function walkJs(dir) {
  if (!fs.existsSync(dir))
    return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory())
      out.push(...walkJs(full))
    else if (entry.isFile() && entry.name.endsWith('.js'))
      out.push(full)
  }
  return out
}

// Replaces the inode instead of editing in place: pnpm hardlinks package files
// from its content-addressed store, and in-place writes would corrupt the store.
function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.hh-patch-${process.pid}`
  fs.writeFileSync(tmp, content)
  fs.renameSync(tmp, file)
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Clones the capability object under the alias, unless already cloned. */
function patchSource(source) {
  let patched = 0
  let skipped = 0
  for (const { from, to } of ALIASES) {
    const re = new RegExp(`"${escapeRegExp(from)}":(\\{[^{}]*\\})`, 'g')
    source = source.replace(re, (match, body, offset, whole) => {
      if (!body.includes('vision:'))
        return match
      if (whole.slice(0, offset).endsWith(`"${to}":${body},`)) {
        skipped++
        return match
      }
      patched++
      return `"${to}":${body},${match}`
    })
  }
  return { source, patched, skipped }
}

function capabilityBody(source, id) {
  const re = new RegExp(`"${escapeRegExp(id)}":(\\{[^{}]*\\})`, 'g')
  for (const match of source.matchAll(re)) {
    if (match[1].includes('vision:'))
      return match[1]
  }
  return null
}

/**
 * Adds a vision-carrying pattern for each deepseek id ahead of the generic one.
 *
 * The lookup walks the list in order and returns on the first hit, so position is the whole
 * point: the specific entries have to sit before `*deepseek-v4*` to ever be reached. Idempotent,
 * and a no-op on a release whose generic pattern already declares `vision:`.
 */
function patchCapPatterns(source) {
  const generic = new RegExp(`\\{pattern:"${escapeRegExp(GENERIC_CAPS_PATTERN)}",caps:(\\{[^{}]*\\})\\}`)
  const match = generic.exec(source)
  if (match === null)
    return { source, changed: false }

  // Already inserted by a previous run, or upstream grew the capability itself.
  if (source.includes(`{pattern:"${VISION_CAPS_PATTERNS[0]}"`) || match[1].includes('vision:'))
    return { source, changed: false }

  const caps = `{vision:!0,${match[1].slice(1)}`
  const inserted = VISION_CAPS_PATTERNS
    .map(pattern => `{pattern:"${pattern}",caps:${caps}},`)
    .join('')
  return { source: source.replace(match[0], `${inserted}${match[0]}`), changed: true }
}

const REQUIRE_ANCHOR = 'const { ensureTrayRuntime } = require("./hooks/trayRuntime");'
const SWEEP_ANCHOR = '      const platform = process.platform;\n      let pids = [];'
const SWEEP_KILL = '      // Kill all found processes\n      if (pids.length > 0) {'
const SWEEP_LOOP = `        pids.forEach(pid => {
          try {
            if (platform === "win32") {
              execSync(\`taskkill /F /PID \${pid} 2>nul\`, { stdio: 'ignore', shell: true, windowsHide: true, timeout: 3000 });
            } else {
              execSync(\`kill -9 \${pid} 2>/dev/null\`, { stdio: 'ignore', timeout: 3000 });
            }
          } catch (err) {
            // Process already dead or can't kill - continue
          }
        });`
const PORT_OLD = `          const pidOutput = execSync(\`lsof -ti:\${port}\`, {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'ignore']
          }).trim();
          if (pidOutput) {
            pid = pidOutput.split('\\n')[0];
            execSync(\`kill -9 \${pid} 2>/dev/null\`, { stdio: 'ignore', timeout: 3000 });
          }`
/**
 * Where the port-release wait starts, per release.
 *
 * 0.5.112 waited a flat 500 ms after killing whatever `lsof` returned. 0.5.119 replaced that with a
 * bounded poll and made the wait conditional on something having been killed:
 *
 * ```js
 * // Wait for the port only when something was killed; return once it is free.
 * if (pid) waitForPortFree(port, { timeoutMs: PORT_RELEASE_WAIT_MS }).then(() => resolve());
 * else resolve();
 * ```
 *
 * The occupant check has to run *before* either, because it is what decides whether a kill happens
 * at all. Both shapes are accepted; neither matching is reported, not guessed.
 */
const PORT_WAITS = [
  '      // Wait for port to be released\n      setTimeout(() => resolve(), 500);',
  '      // Wait for the port only when something was killed; return once it is free.',
]

/** Rewrites the CLI's two kill paths. Returns `{ source, changed, problems }`. */
function patchCli(source) {
  if (source.includes('processScan'))
    return { source, changed: false, problems: [] }

  const portWait = PORT_WAITS.find(anchor => source.includes(anchor))
  const problems = []
  for (const [anchor, label] of [
    [REQUIRE_ANCHOR, 'the trayRuntime require line'],
    [SWEEP_ANCHOR, 'the stale-process sweep'],
    [SWEEP_KILL, 'the sweep kill loop'],
    [SWEEP_LOOP, 'the sweep kill statement'],
    [PORT_OLD, 'the port-holder kill'],
  ]) {
    if (!source.includes(anchor))
      problems.push(`${label} moved`)
  }
  if (portWait === undefined)
    problems.push('the port wait moved')
  if (problems.length > 0)
    return { source, changed: false, problems }

  let out = source
  out = out.replace(
    REQUIRE_ANCHOR,
    `${REQUIRE_ANCHOR}\nconst { collectAppPids, killAppPids, portOccupantToKill } = require("./src/lib/processScan");`,
  )

  const sweepStart = out.indexOf(SWEEP_ANCHOR)
  const sweepEnd = out.indexOf(SWEEP_KILL, sweepStart)
  out = out.slice(0, sweepStart) + `      let pids = [];
      try {
        pids = collectAppPids();
      } catch {
        /* no processes */
      }

` + out.slice(sweepEnd)
  out = out.replace(SWEEP_KILL, '      if (pids.length > 0) {')
  out = out.replace(SWEEP_LOOP, '        killAppPids(pids);')

  out = out.replace(PORT_OLD, `          const pidOutput = execSync(\`lsof -ti tcp:\${port} -sTCP:LISTEN\`, {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'ignore']
          }).trim();
          if (pidOutput) pid = Number(pidOutput.split('\\n')[0]);`)
  // The occupant check runs *before* the wait, and it owns `pid` from here on: 0.5.119 only waits
  // when something was killed, so a process we refused to touch has to leave `pid` falsy or the
  // panel pays a needless port-release poll on every start.
  out = out.replace(portWait, `      const occupant = portOccupantToKill(pid);
      pid = occupant.pid;
      if (occupant.reason === "own-process-tree") {
        console.warn(\`[port \${port}] is held by pid \${pid}, part of our own process tree — leaving it alone\`);
      } else if (occupant.pid !== null && platform === "win32") {
        execSync(\`taskkill /F /PID \${occupant.pid} 2>nul\`, { stdio: 'ignore', shell: true, windowsHide: true, timeout: 3000 });
      } else if (occupant.pid !== null) {
        execSync(\`kill -9 \${occupant.pid} 2>/dev/null\`, { stdio: 'ignore', timeout: 3000 });
      }

${portWait}`)

  if (!out.includes('killAppPids(pids)') || !out.includes('portOccupantToKill(pid)'))
    return { source, changed: false, problems: ['the rewrite did not apply cleanly'] }

  return { source: out, changed: true, problems: [] }
}

const routerDir = resolveRouterDir()
if (!routerDir) {
  if (optional)
    process.exit(0)
  console.error('[patch:9router] 9router is not installed. Run `pnpm install` first.')
  process.exit(1)
}

// ---- 1. capability aliases -------------------------------------------------
const bundleRoot = path.join(routerDir, ...BUNDLE_DIR)
const files = walkJs(bundleRoot)

if (files.length === 0) {
  console.error(`[patch:9router] no bundle found under ${bundleRoot} — 9router layout changed.`)
  process.exit(optional ? 0 : 1)
}

const { from, to } = ALIASES[0]
const pending = []
const aliasFiles = []
const patternFiles = []
const guardFiles = []
const guardUnknown = []
const unpatched = []
const providerPageFiles = []
const providerPageProblems = []
const batchDeleteFiles = []
const batchDeleteProblems = []
const batchRouteFiles = []
const reasoningProblems = []
let reasoningApplied = 0
let reasoningFound = 0
let reasoningChanged = 0
const requestFieldProblems = []
let requestFieldApplied = 0
let requestFieldFound = 0
let requestFieldChanged = 0
let providerPagePatched = 0

// The dropper set is read from the whole bundle *before* anything is rewritten: the injector and the
// drop table it must respect need not live in the same chunk, so one pass cannot supply both.
const allSources = files.map(file => fs.readFileSync(file, 'utf8'))
const reasoningDropperIds = [...new Set(allSources.flatMap(source => reasoningDroppers(source)))]
let capabilityFiles = 0
let patternTables = 0
let fallbackModuleFiles = 0
let guardOccurrences = 0
let guardApplied = 0
let occurrences = 0

for (const file of files) {
  const original = fs.readFileSync(file, 'utf8')
  let source = original

  // The caps pattern list is what resolves a model that has no exact capability entry.
  if (original.includes(`pattern:"${GENERIC_CAPS_PATTERN}"`)) {
    patternTables++
    const patterns = patchCapPatterns(source)
    if (patterns.changed) {
      source = patterns.source
      patternFiles.push(path.relative(routerDir, file))
    }
  }

  if (original.includes(`"${from}"`)) {
    const originalBody = capabilityBody(original, from)
    if (originalBody !== null) {
      capabilityFiles++
      const aliased = patchSource(source)
      if (aliased.patched > 0) {
        occurrences += aliased.patched
        source = aliased.source
        aliasFiles.push(path.relative(routerDir, file))
      }
      if (aliased.skipped > 0 && capabilityBody(original, to) !== originalBody)
        unpatched.push(path.relative(routerDir, file))
    }
  }

  // Account fallback for account-scoped 4xx.
  if (original.includes('shouldFallback:!1')) {
    fallbackModuleFiles++
    const guard = patchFallbackGuard(source)
    guardApplied += guard.applied
    if (guard.changed) {
      guardOccurrences += guard.count
      source = guard.source
      guardFiles.push(path.relative(routerDir, file))
    }
    // The gate is present in a shape the matcher cannot read. Silence is what let 0.5.112 ship an
    // unpatched gate behind a green `--check`, so an unreadable copy is named rather than counted out.
    if (guard.unknown > 0)
      guardUnknown.push(`${path.relative(routerDir, file)} (${guard.unknown} gate(s))`)
  }

  // Provider detail page: new keys land last, Select Errors, and the async test run.
  if (original.includes('Test One-by-One')) {
    if (original.includes('Test Connections Async'))
      providerPagePatched++
    const page = patchProviderPage(source)
    if (page.changed) {
      source = page.source
      providerPageFiles.push(path.relative(routerDir, file))
    }
    else if (page.missing.length > 0) {
      // The server-rendered twin is minified with a different naming scheme, so the anchors only
      // match the client chunk. It is reported, not failed on: the client chunk is what hydrates.
      providerPageProblems.push(`${path.relative(routerDir, file)} (${page.missing.length} anchor(s) not in this copy)`)
    }
  }

  // Batch delete: one request for the whole selection instead of a serial loop. The matcher decides
  // whether a chunk carries that handler at all, so a page with a different bulk action is left alone.
  if (original.includes('Delete Selected')) {
    const batch = patchBatchDelete(source, balancedEnd)
    if (batch.changed) {
      source = batch.source
      batchDeleteFiles.push(path.relative(routerDir, file))
    }
    else if (batch.missing.length === 0) {
      // Already rewired on an earlier run; `--check` reads this as satisfied.
      batchDeleteFiles.push(path.relative(routerDir, file))
    }
    // Only the provider detail page carries the connection loop; `Delete Selected` also labels the
    // combos bulk action, which this matcher leaves alone. A miss on the detail page itself is a
    // silent regression (0.5.112 hit one), so it is recorded rather than swallowed.
    else if (original.includes('Test One-by-One')) {
      batchDeleteProblems.push(`${path.relative(routerDir, file)} (${batch.missing.join(', ')})`)
    }
  }

  // Reasoning injection: a provider that drops `reasoning_content` on its own rule must not have it
  // put back. This is the one that answers Mistral's 422 on the second turn of a tool-free chat.
  if (hasReasoningTarget(original)) {
    const reasoning = patchReasoningInject(source, reasoningDropperIds)
    reasoningFound += reasoning.found
    if (reasoning.missing.length > 0) {
      reasoningProblems.push(`${path.relative(routerDir, file)} (${reasoning.missing.join(', ')})`)
    } else {
      reasoningApplied += reasoning.appliedCount + (checkOnly ? 0 : reasoning.changedCount)
      reasoningChanged += reasoning.changedCount
      if (reasoning.changed) source = reasoning.source
    }
  }

  // Top-level fields a provider's schema refuses: Mistral answers `422 … Extra inputs are not
  // permitted` for an OpenAI field it does not know, which fails the whole request.
  if (hasRequestFieldTarget(original)) {
    const drops = patchRequestFieldDrops(source)
    requestFieldFound += drops.found
    if (drops.missing.length > 0) {
      requestFieldProblems.push(`${path.relative(routerDir, file)} (${drops.missing.join(', ')})`)
    } else {
      requestFieldApplied += drops.appliedCount + (checkOnly ? 0 : drops.changedCount)
      requestFieldChanged += drops.changedCount
      if (drops.changed) source = drops.source
    }
  }

  if (source !== original)
    pending.push({ file, content: source })
}

if (capabilityFiles === 0 && patternTables === 0) {
  console.error(`[patch:9router] found neither a "${from}" capability table nor the caps pattern list — 9router layout changed.`)
  process.exit(optional ? 0 : 1)
}

// ---- 2. batch delete, server side ------------------------------------------
const routeFile = path.join(routerDir, ...PROVIDERS_ROUTE)
const batchRoute = { problems: [], write: null, repaired: [] }

/**
 * The chunk files a route module pulls in, from its own `b.X(0,[ids],…)` registration.
 *
 * The DB accessor lives in one of these; the route file itself never defines it. Reading the whole
 * bundle instead would be hundreds of megabytes for a list of ids that is written down in the file.
 */
function routeChunks(source) {
  const group = /b\.X\(0,\[([^\]]+)\]/.exec(source)
  if (group === null)
    return []
  return group[1]
    .split(',')
    .map(id => path.join(routerDir, 'app', '.next-cli-build', 'server', 'chunks', `${id.trim()}.js`))
    .filter(file => fs.existsSync(file))
    .map(file => fs.readFileSync(file, 'utf8'))
}

/** The db module id a patched route already requires, or null. */
const PATCHED_DB_RE = /var hhDb=c\((\d+)\)/

if (!fs.existsSync(routeFile))
  batchRoute.problems.push(`${PROVIDERS_ROUTE.join('/')} not found — 9router layout changed`)
else {
  const routeSource = fs.readFileSync(routeFile, 'utf8')
  const chunks = routeChunks(routeSource)
  const chunkDeclares = id => chunks.some(chunk => declaresModule(chunk, id))

  // A patched route carries an id already, and whether *that* id exists is a separate question from
  // whether one can be derived now — so it is asked unconditionally. This is the check whose absence
  // let a stale `36366` ship: the route resolved fine, `--check` saw a complete patch, and the
  // installed bundle had no such module, so the whole route module threw on load and even `GET`
  // answered 500. `patchProviderRoute` re-points it when one can be derived; only an unrepaired
  // stale id is a problem.
  const carried = PATCHED_DB_RE.exec(routeSource)
  const staleId = carried !== null && !chunkDeclares(carried[1]) ? carried[1] : null

  const resolved = resolveDbModuleId(routeSource, chunks)

  if (resolved.id === undefined) {
    if (staleId !== null)
      batchRoute.problems.push(`the providers route requires module ${staleId}, which this bundle does not define — and no replacement could be derived`)
    else if (carried === null)
      batchRoute.problems.push(`the providers route: ${resolved.reason}`)
  }
  else {
    // `patchProviderRoute` also repairs a patched route whose carried id no longer exists, so the
    // derived id is handed over in both cases.
    const patched = patchProviderRoute(routeSource, { dbModuleId: resolved.id })
    batchRoute.problems.push(...patched.missing.map(missing => `the providers route: ${missing}`))
    if (patched.changed) {
      batchRoute.write = { file: routeFile, content: patched.source, dbModuleId: resolved.id }
      if (patched.repairedFrom !== undefined)
        batchRoute.repaired.push({ from: patched.repairedFrom, to: resolved.id })
    }
    else if (patched.missing.length === 0)
      batchRouteFiles.push(`${path.relative(routerDir, routeFile)} (DB accessor module ${resolved.id})`)
  }
}

// ---- 3. process safety ----------------------------------------------------
const vendorFile = path.join(SCRIPT_DIR, ...VENDOR_MODULE)
const moduleTarget = path.join(routerDir, ...MODULE_TARGET)
const cliFile = path.join(routerDir, CLI_TARGET)
const safety = { problems: [], writes: [] }

if (!fs.existsSync(vendorFile))
  safety.problems.push(`vendored module missing: ${path.relative(SCRIPT_DIR, vendorFile)}`)
else if (!fs.existsSync(cliFile))
  safety.problems.push(`${CLI_TARGET} not found — 9router layout changed`)
else {
  const moduleSource = fs.readFileSync(vendorFile, 'utf8')
  if (!fs.existsSync(moduleTarget) || fs.readFileSync(moduleTarget, 'utf8') !== moduleSource)
    safety.writes.push({ file: moduleTarget, content: moduleSource })

  const patched = patchCli(fs.readFileSync(cliFile, 'utf8'))
  safety.problems.push(...patched.problems)
  if (patched.changed)
    safety.writes.push({ file: cliFile, content: patched.source })
}

if (checkOnly) {
  let failed = false
  if (aliasFiles.length > 0) {
    failed = true
    console.error(`[patch:9router] alias "${to}" missing in ${aliasFiles.length} file(s):`)
    for (const file of aliasFiles) console.error(`  - ${file}`)
  }
  if (patternFiles.length > 0) {
    failed = true
    console.error(`[patch:9router] vision missing from the caps pattern list in: ${patternFiles.join(', ')}`)
  }
  if (unpatched.length > 0) {
    failed = true
    console.error(`[patch:9router] alias present but with different capabilities in: ${unpatched.join(', ')}`)
  }
  if (guardFiles.length > 0) {
    failed = true
    console.error(`[patch:9router] account-scoped 4xx still breaks the fallback in ${guardFiles.length} file(s):`)
    for (const file of guardFiles) console.error(`  - ${file}`)
  }
  // A green `--check` has to mean the gate was *read as fixed*, not merely "nothing matched": the
  // 0.5.112 shape defeated the old matcher and still printed ok, which is how it shipped unpatched.
  if (guardUnknown.length > 0) {
    failed = true
    console.error(`[patch:9router] account fallback: cannot tell whether the gate is fixed — unreadable in ${guardUnknown.length} file(s):`)
    for (const file of guardUnknown) console.error(`  - ${file}`)
  }
  if (guardApplied === 0) {
    failed = true
    console.error('[patch:9router] account fallback: no gate was rewritten and none reads as the request-scoped allowlist — 9router layout changed.')
  }
  if (providerPagePatched === 0) {
    failed = true
    console.error('[patch:9router] provider page not patched — 9router layout changed.')
    for (const file of providerPageProblems) console.error(`  - ${file}`)
  }
  if (fallbackModuleFiles === 0) {
    failed = true
    console.error('[patch:9router] no account-fallback module in the bundle — 9router layout changed.')
  }
  if (batchDeleteFiles.length === 0 || batchDeleteProblems.length > 0) {
    failed = true
    console.error('[patch:9router] batch delete still walks the selection one key at a time.')
    for (const file of batchDeleteProblems) console.error(`  - ${file}`)
  }
  if (batchRoute.write !== null || batchRoute.problems.length > 0) {
    failed = true
    console.error(`[patch:9router] batch delete route: ${batchRoute.problems.length > 0 ? batchRoute.problems.join('; ') : 'the DELETE export is missing'}`)
  }
  if (safety.problems.length > 0) {
    failed = true
    console.error(`[patch:9router] process safety: ${safety.problems.join('; ')}`)
  }
  if (safety.writes.length > 0) {
    failed = true
    console.error(`[patch:9router] process safety missing in: ${safety.writes.map(entry => path.relative(routerDir, entry.file)).join(', ')}`)
  }
  // A release that moves the injector, or the drop table it must respect, silently restores the
  // Mistral 422. Both counts are reported so a miss is a failure rather than a quiet no-op.
  if (reasoningProblems.length > 0) {
    failed = true
    console.error('[patch:9router] reasoning inject: ')
    for (const problem of reasoningProblems) console.error(`  - ${problem}`)
  }
  if (reasoningDropperIds.length === 0) {
    failed = true
    console.error('[patch:9router] reasoning inject: no provider declares a reasoning_content drop rule — 9router reshaped the drop table.')
  }
  if (reasoningFound === 0) {
    failed = true
    console.error('[patch:9router] reasoning inject: no injector found — 9router layout changed.')
  }
  if (reasoningApplied !== reasoningFound) {
    failed = true
    console.error(`[patch:9router] reasoning inject: guarded in ${reasoningApplied} of ${reasoningFound} injector copies`)
  }
  // Same bargain for the top-level drops: a transform this cannot read is reported, and a run that
  // applied none of them is a failure, not a quiet skip.
  if (requestFieldProblems.length > 0) {
    failed = true
    console.error('[patch:9router] request fields: ')
    for (const problem of requestFieldProblems) console.error(`  - ${problem}`)
  }
  if (requestFieldFound === 0 || requestFieldApplied !== requestFieldFound) {
    failed = true
    console.error(`[patch:9router] request fields: dropped in ${requestFieldApplied} of ${requestFieldFound} transport copies`)
  }
  if (failed) {
    console.error('[patch:9router] run `pnpm run postinstall` to apply')
    process.exit(1)
  }
  const fallback = `account fallback allowlist in ${guardApplied} gate(s) across ${fallbackModuleFiles} file(s)`
  console.log(`[patch:9router] ok — ${capabilityFiles} capability file(s), the vision caps pattern list, ${fallback}, the provider page (keys last, Select Errors, async test), batch delete, the reasoning-inject guard (${reasoningDropperIds.join(', ')}), the request-field drops (${Object.entries(DROPPED_REQUEST_FIELDS).map(([provider, fields]) => `${provider}: ${fields.join(', ')}`).join('; ')}) and the process-safety patch are in place`)
  process.exit(0)
}

for (const { file, content } of pending)
  atomicWrite(file, content)
for (const { file, content } of safety.writes)
  atomicWrite(file, content)
if (batchRoute.write !== null)
  atomicWrite(batchRoute.write.file, batchRoute.write.content)

if (safety.problems.length > 0)
  console.error(`[patch:9router] process safety: ${safety.problems.join('; ')}`)
if (batchRoute.problems.length > 0)
  console.error(`[patch:9router] batch delete route: ${batchRoute.problems.join('; ')}`)
// A repair is worth saying out loud even though it succeeded: it means the route a previous run
// wrote pointed at a module this build does not define, and nothing would have worked.
for (const repaired of batchRoute.repaired)
  console.log(`[patch:9router] the providers route required module ${repaired.from}, which this bundle does not define — re-pointed at ${repaired.to}`)
if (batchDeleteProblems.length > 0)
  console.error(`[patch:9router] batch delete not rewired in: ${batchDeleteProblems.join(', ')}`)
if (guardUnknown.length > 0)
  console.error(`[patch:9router] account fallback: gate not readable in ${guardUnknown.join(', ')} — inspect by hand`)
if (reasoningProblems.length > 0)
  console.error(`[patch:9router] reasoning inject not applied in: ${reasoningProblems.join(', ')}`)
if (requestFieldProblems.length > 0)
  console.error(`[patch:9router] request fields not dropped in: ${requestFieldProblems.join(', ')}`)

console.log(
  `[patch:9router] ${occurrences} alias occurrence(s) in ${aliasFiles.length} file(s); `
  + `${capabilityFiles} capability file(s) verified ("${from}" -> "${to}"); `
  + `vision caps pattern added in ${patternFiles.length} file(s); `
  + `account fallback: ${guardOccurrences} guard(s) rewritten in ${guardFiles.length} file(s), `
  + `${guardApplied} allowlist gate(s) now in place of ${fallbackModuleFiles} carrying the module; `
  + `provider page: ${providerPageFiles.length} file(s) written `
  + `(${providerPageProblems.length} copy/copies skipped); `
  + `batch delete: ${batchDeleteFiles.length} chunk(s) rewired, `
  + `${batchRoute.write !== null ? 'the DELETE route written' : batchRoute.problems.length > 0 ? 'the DELETE route not written' : 'the DELETE route already present'}; `
  + `reasoning inject: ${reasoningChanged} copies guarded against ${reasoningDropperIds.length} drop rule(s) (${reasoningDropperIds.join(', ')}); `
  + `request fields: ${requestFieldChanged} transport copies dropping ${Object.keys(DROPPED_REQUEST_FIELDS).join(', ')} fields; `
  + `process safety: ${safety.writes.length} file(s) written`,
)
