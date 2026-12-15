import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { declaresModule, patchBatchDelete, patchProviderRoute, resolveDbModuleId } from './batchDelete.js'
import { balancedEnd } from './providerPage.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const routeOriginal = fs.readFileSync(path.join(FIXTURES, 'providersRoute-0.6.2.js'), 'utf8')
const pageOriginal = fs.readFileSync(path.join(FIXTURES, 'providerPage-0.6.2.js'), 'utf8')
// The chunk the route pulls in, which is where the DB accessor lives. The id is not written down
// anywhere on purpose: it is renumbered by every release, which is what broke this patch before.
const chunk9100 = fs.readFileSync(path.join(FIXTURES, 'chunks9100-0.6.2.js'), 'utf8')

const db = resolveDbModuleId(routeOriginal, [chunk9100])
const routePatched = patchProviderRoute(routeOriginal, { dbModuleId: db.id })
const pagePatched = patchBatchDelete(pageOriginal, balancedEnd)

test('exports a DELETE handler on the providers route', () => {
  assert.deepEqual(routePatched.missing, [])
  assert.equal(routePatched.changed, true)
  assert.ok(routePatched.source.includes('DELETE:()=>hhDeleteMany'))
  // GET and POST keep their own exports, so a single delete still resolves.
  assert.ok(/c\.d\(b,\{GET:\(\)=>\w+,POST:\(\)=>\w+,DELETE:\(\)=>hhDeleteMany,dynamic:/.test(routePatched.source))
  // The DB adapter is pulled from the module the store itself uses — derived, never pinned.
  assert.ok(routePatched.source.includes(`var hhDb=c(${db.id})`))
})

test('the DELETE handler deletes in one transaction and renumbers once per provider', () => {
  const { source } = routePatched

  // One transaction, not one per id: that is the whole point of the rewrite.
  assert.equal(source.match(/\.transaction\(/g).length, 1)
  // `id` is the per-request id; the handler's own parameter must not collide with a loop variable,
  // which is what made `a.run` undefined when this was first written.
  assert.ok(source.includes('async function hhDeleteMany(req)'))
  assert.ok(source.includes('for(let id of ids)'))
  // A provider whose rows were touched is renumbered exactly once, after the deletes.
  assert.ok(source.includes('for(let provider of providers)hhRenumber(db,provider)'))
  assert.ok(source.includes('UPDATE providerConnections SET priority = ? WHERE id = ?'))
})

test('the rewritten route still parses and is a no-op on a second run', () => {
  assert.doesNotThrow(() => new Function(routePatched.source))
  const twice = patchProviderRoute(routePatched.source, { dbModuleId: db.id })

  assert.equal(twice.changed, false)
  assert.equal(twice.source, routePatched.source)
})

// A patched route that points at a module the bundle does not define is worse than an unpatched one:
// `c(<missing>)` is `undefined`, so the whole module throws on load and even `GET` answers 500. That
// is exactly what the pinned `36366` did from 0.5.112 on, so re-running the patch has to heal it.
test('re-points a patched route whose DB module no longer exists', () => {
  const stale = routePatched.source.replace(`var hhDb=c(${db.id})`, 'var hhDb=c(36366)')
  const healed = patchProviderRoute(stale, { dbModuleId: db.id })

  assert.equal(healed.changed, true)
  assert.equal(healed.repairedFrom, '36366')
  assert.ok(healed.source.includes(`var hhDb=c(${db.id})`))
  assert.ok(!healed.source.includes('c(36366)'))
  // Repairing the id must not disturb the handler around it: only the number differs.
  assert.equal(
    healed.source.length - stale.length,
    String(db.id).length - '36366'.length,
  )
  // And it settles: a further run is a no-op.
  assert.equal(patchProviderRoute(healed.source, { dbModuleId: db.id }).changed, false)
})

test('reports a moved anchor on the route instead of half-patching', () => {
  for (const anchor of ['c.d(b,{GET:()=>l,POST:()=>m,dynamic:()=>j})', 'var d=c(23211)', 'let j="force-dynamic";']) {
    assert.ok(routeOriginal.includes(anchor), `fixture must carry ${anchor}`)
    const result = patchProviderRoute(routeOriginal.replace(anchor, 'x'))

    assert.equal(result.changed, false, anchor)
    assert.ok(result.missing.length > 0, anchor)
  }
})

test('rewires the dashboard batch delete to one request', () => {
  assert.deepEqual(pagePatched.missing, [])
  assert.equal(pagePatched.changed, true)
  const { source } = pagePatched

  assert.ok(source.includes('fetch("/api/providers",{method:"DELETE"'))
  assert.ok(source.includes('body:JSON.stringify({ids:e})'))
  // Only what the server confirmed is removed from the list, so a refused id stays visible.
  assert.ok(source.includes('d=Array.isArray(s?.deletedIds)?s.deletedIds:[]'))
  assert.ok(source.includes('e=>e.filter(e=>!d.includes(e.id))'))
  // The serial loop is gone.
  assert.ok(!source.includes('for(let s of t)try'))
})

test('the rewired page still parses and is a no-op on a second run', () => {
  assert.doesNotThrow(() => new Function(pagePatched.source))
  const twice = patchBatchDelete(pagePatched.source, balancedEnd)

  assert.equal(twice.changed, false)
  assert.equal(twice.source, pagePatched.source)
})

test('the serial loop is what identifies the handler, not a bare onConfirm', () => {
  // The page has several `onConfirm:async()=>{` handlers; only the delete one loops per id.
  const moved = pageOriginal.replace(
    /for\(let \w+ of \w+\)try\{\(await fetch\(`\/api\/providers\/\$\{\w+\}`,/,
    'for(let x of y)try{(await fetch(`/api/other/${x}`,',
  )
  const result = patchBatchDelete(moved, balancedEnd)

  assert.equal(result.changed, false)
  assert.deepEqual(result.missing, ['the serial batch delete loop'])
})

// The minifier emits `$`-suffixed locals. A `\w`-only pattern skipped such a handler and reported
// nothing, so the client chunk kept the serial loop while the server twin was patched — the
// regression this pins. The identifier is read out of the fixture rather than written down, because
// the name changes at every re-minification.
test('rewires a handler whose identifiers end in $', () => {
  // The names are single letters after minification, so a whole-file rename would rewrite unrelated
  // locals. Only the handler's own body is rewritten, where the rename is consistent by definition.
  // The list the handler spreads into its working copy is the identifier 0.5.112 happened to name
  // `e$` — exactly what a `\w`-only pattern could not read.
  const loop = /let \w+=0,\w+=\[\.\.\.(\w+)\];for\(let \w+ of/.exec(pageOriginal)
  const selection = loop[1]
  const handlerStart = pageOriginal.lastIndexOf('onConfirm:async()=>{', loop.index)
  const handlerEnd = balancedEnd(pageOriginal, handlerStart + 'onConfirm:async()=>'.length)
  const body = pageOriginal.slice(handlerStart, handlerEnd)
  const renamed = body.replaceAll(new RegExp(`(?<![\\w$])${selection}(?![\\w$])`, 'g'), 'e$')
  assert.notEqual(renamed, body, 'the selection identifier has to appear in the handler')
  const minified = pageOriginal.slice(0, handlerStart) + renamed + pageOriginal.slice(handlerEnd)
  const result = patchBatchDelete(minified, balancedEnd)

  assert.deepEqual(result.missing, [])
  assert.equal(result.changed, true)
  assert.ok(result.source.includes('let e=[...e$]'))
  assert.ok(result.source.includes('body:JSON.stringify({ids:e})'))
})

// The DB accessor's module id is derived, because a pinned one is a bug waiting for a renumber.
//
// This is the regression that shipped: the id was pinned to `36366`, which is what 0.5.104 numbered
// the store. 0.5.112 moved it to `5684`, and every release after that required a module the bundle
// does not define. Webpack resolved it to `undefined`, so the *whole* route module threw on load —
// `GET /api/providers` answered 500, far beyond the batch delete the patch was for.
test('derives the DB accessor id from the bundle instead of pinning it', () => {
  // The real id for this build, found by shape: the module that memoises on global._dbAdapter and
  // exports it as `c`.
  assert.equal(db.id, '5684', 'the 0.6.2 DB accessor module')
  assert.equal(db.reason, undefined)

  // It is reachable from the chunk the route itself registers, not guessed from the whole bundle.
  assert.ok(/b\.X\(0,\[2970,1813,9100,8045,6118,1329\]/.test(routeOriginal), 'the route fixture is the 0.6.2 chunk set')
  assert.ok(chunk9100.includes(`${db.id}:(a,b,c)=>{`), 'the accessor module is defined in chunk 9100')
  assert.ok(chunk9100.includes('global._dbAdapter'), 'the accessor is identified by what it memoises')

  // The store module the handler reuses is in there too, and reaches the accessor by that same id.
  assert.ok(chunk9100.includes('deleteProviderConnection:()=>'), 'the store module is in the chunk')
})

test('refuses to patch when the DB accessor cannot be resolved', () => {
  // A bundle whose accessor no longer memoises is unreadable, and guessing is how the pinned id
  // broke GET. The patcher has to say so instead.
  const stripped = chunk9100.replaceAll('global._dbAdapter', 'global._somethingElse')
  const unresolved = resolveDbModuleId(routeOriginal, [stripped])

  assert.equal(unresolved.id, undefined)
  assert.match(unresolved.reason, /no module memoising global\._dbAdapter/)

  const result = patchProviderRoute(routeOriginal, { dbModuleId: unresolved.id })

  assert.equal(result.changed, false)
  assert.deepEqual(result.missing, ['the DB accessor module id'])
})

test('the module the patched route requires is one the bundle defines', () => {
  // The specific failure: `var hhDb=c(36366)` resolved to undefined and took the whole module down,
  // so `GET` answered 500 too. Modules live across the route's own chunk group, so the check is the
  // accessor's chunk — the one `routeChunks` reads — not every require in the file.
  const required = [...routePatched.source.matchAll(/=c\((\d+)\)/g)].map(m => m[1])
  assert.ok(required.includes(db.id), 'the accessor is actually required')
  assert.ok(
    declaresModule(chunk9100, db.id),
    `module ${db.id} is required by the patched route but not defined in its chunk`,
  )
})

// The installed router is patched in place by this very script, so the fixtures carry the builds
// the version claims; `check:patch` is the gate once the install moves on.
test('the fixtures are the builds 9router 0.6.2 ships', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'node_modules', '9router', 'package.json'), 'utf8'),
  )

  if (pkg.version !== '0.6.2')
    return

  // 0.6.2 reshuffled this route's chunk group: 866, 6070 and 869 gave way to 8045, 6118 and 1329.
  // Without a version-specific fact the guard cannot tell the builds apart and passes on a stale
  // fixture — 2970, 1813 and 9100 are unchanged, so the set is the only thing that separates them.
  assert.ok(routeOriginal.includes('b.X(0,[2970,1813,9100,8045,6118,1329]'), 'the route fixture is the 0.6.2 chunk set')
  // Pristine: the exports table has no DELETE, and the page still has the serial loop.
  assert.ok(routeOriginal.includes('c.d(b,{GET:()=>l,POST:()=>m,dynamic:()=>j})'))
  assert.ok(!routeOriginal.includes('hhDeleteMany'))
  assert.ok(pageOriginal.includes('for(let s of t)try'))
  assert.ok(!pageOriginal.includes('deletedIds'))
})
