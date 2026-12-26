/**
 * Batch delete for 9router's provider connections — step 4 of `scripts/patch-9router.js`.
 *
 * The dashboard's "Delete Selected" walks the selection one id at a time and `await`s each
 * `DELETE /api/providers/:id`. Every one of those is a separate HTTP round trip *and* a separate
 * `deleteProviderConnection`, which renumbers the provider's whole pool inside its own transaction —
 * so the work is O(n) network plus O(n²) row updates, and a 57-key pool took ~390 ms locally to
 * grow to seconds on a slower disk.
 *
 * Two rewrites, both idempotent:
 *
 * 1. **Server**: `DELETE /api/providers` with `{ ids }` deletes the set in one transaction and
 *    renumbers each touched provider once, returning `{ deletedIds, deleted, missing, total }`.
 *    Contiguity is not required by anything that reads `priority` — every consumer sorts by the
 *    number — so one renumber per touched provider is enough to keep the UI's `#n` labels tidy.
 *
 * 2. **Client**: the confirmation handler posts that one request instead of the serial loop, and
 *    filters the pool by the ids the server reports as deleted rather than everything it tried.
 *
 * Anchors are shape-based for the same reason as the provider page: a release re-minifies and
 * renames. A release that moves them reports the anchor and is left alone.
 */

/** Exports table of the providers route module (`app/api/providers/route.js`). */
const ROUTE_EXPORTS_RE = /(c\.d\(b,\{GET:\(\)=>\w+,POST:\(\)=>\w+)(,dynamic:\(\)=>\w+\}\))/
/**
 * The DB adapter module (`getDb()`, exported as `c`), **derived** rather than pinned.
 *
 * It was pinned to `36366`, which is what 0.5.104 happened to number it. 0.5.112 renumbered the
 * store chunk and made it `5684` — so every release since has shipped a route requiring a module
 * id that does not exist. Webpack's `c(36366)` then resolves to `undefined` and the *whole* route
 * module throws on load: `GET /api/providers` answered `500`, not just the new `DELETE`. A pinned
 * number cannot survive a re-minification, so the id is read out of the bundle instead.
 *
 * The anchor is the accessor's own body: a module that exports `c` and memoises a SQLite adapter on
 * `global._dbAdapter`. Everything the injected handler uses (`transaction`, `get`, `run`, `all`) is
 * the shape the store's own `deleteProviderConnection` calls, so this is the same handle it uses.
 */
const DB_MODULE_MARKER = 'global._dbAdapter'
const DB_MODULE_EXPORTS_RE = /c:\(\)=>\w+/
/** Requires the store module itself uses, which is how the marker is reached from a route. */
const STORE_EXPORTS_RE = /deleteProviderConnection:\(\)=>\w+/
const ROUTE_REQUIRE_RE = /var ([\w$]+)=c\(\d+\)/
const NEXT_RESPONSE_RE = /([\w$]+)\.NextResponse\.json/
/** Everything the injected code is appended after. */
const DYNAMIC_ANCHOR_RE = /let (\w+)="force-dynamic";/

/**
 * Reads a module definition's body out of a webpack bundle, starting at its `id:(a,b,c)=>{`.
 *
 * Brackets are counted so a `}` inside a string cannot end the module early; the bundles are
 * minified but not obfuscated, so quotes are the only thing that can hide a bracket.
 */
function moduleBody(source, index) {
  const open = source.indexOf('{', index)
  if (open < 0)
    return null
  let depth = 0
  for (let i = open; i < source.length; i += 1) {
    const char = source[i]
    if (char === '"' || char === '\'' || char === '`') {
      for (i += 1; i < source.length; i += 1) {
        if (source[i] === '\\') {
          i += 1
          continue
        }
        if (source[i] === char)
          break
      }
      continue
    }
    if (char === '{') {
      depth += 1
      continue
    }
    if (char === '}') {
      depth -= 1
      if (depth === 0)
        return source.slice(open, i + 1)
    }
  }
  return null
}

/**
 * Module ids in `source` whose body matches `test`, as `[{ id, body }]`.
 *
 * A bundle is a flat `{1:(a,b,c)=>{…},2:a=>{…}}` map, so each definition is found by its `id:` key
 * and then read to its balanced end. **Any** arity is accepted — webpack emits `()`, `a`, `a=>`,
 * `(a)`, `(a,b)` and `(a,b,c)` — because a matcher tuned to one shape silently stops seeing a
 * module the moment a release gives it another, and "not found" reads exactly like "not there".
 */
function modulesMatching(source, test) {
  const found = []
  for (const match of source.matchAll(/(?:^|[,{])(\d{2,7}):(?:\([\w$]*(?:,[\w$]*)*\)|[\w$]+)=>\{/g)) {
    const body = moduleBody(source, match.index + match[0].length - 1)
    if (body !== null && test(body))
      found.push({ id: match[1], body })
  }
  return found
}

/**
 * Whether `source` defines module `id` at all — at any arity, because webpack picks one per module.
 *
 * A caller uses this to check that a require it is about to write (or finds already written) can
 * actually resolve. `false` on a shape this does not know is the safe direction: the patch is
 * reported instead of applied.
 */
export function declaresModule(source, id) {
  return new RegExp(`(?:^|[,{])${id}:(?:\\([\\w$]*(?:,[\\w$]*)*\\)|[\\w$]+)=>\\{`).test(source)
}

/**
 * The module id a route has to require to reach the DB handle.
 *
 * `routeSource` is the route module; `chunkSources` are the sources it reaches. The store module
 * (`deleteProviderConnection`) is found first and its own `=c(<id>)` requires are followed, which
 * lands on the accessor module — the one that memoises on `global._dbAdapter` and exports `c`.
 *
 * Returns `{ id }` or `{ reason }`; a caller that cannot resolve it must not guess.
 */
export function resolveDbModuleId(routeSource, chunkSources) {
  const all = [routeSource, ...chunkSources]

  // 1. A module that both carries the marker and exports it as `c`.
  for (const source of all) {
    const hits = modulesMatching(source, body => body.includes(DB_MODULE_MARKER) && DB_MODULE_EXPORTS_RE.test(body))
    if (hits.length === 1)
      return { id: hits[0].id }
    if (hits.length > 1)
      return { reason: `${hits.length} modules memoise a DB adapter — cannot tell which is the accessor` }
  }

  // 2. Otherwise follow the store module's requires. The store is identified by the operation the
  //    handler has to match, not by its number.
  for (const source of all) {
    const stores = modulesMatching(source, body => STORE_EXPORTS_RE.test(body))
    for (const store of stores) {
      for (const require of store.body.matchAll(/=c\((\d+)\)/g)) {
        const hit = all
          .flatMap(inner => modulesMatching(inner, body => body.includes(DB_MODULE_MARKER) && DB_MODULE_EXPORTS_RE.test(body)))
          .find(candidate => candidate.id === require[1])
        if (hit !== undefined)
          return { id: hit.id }
      }
    }
  }

  return { reason: `no module memoising ${DB_MODULE_MARKER} and exporting \`c\` — 9router reshaped the store` }
}

const HANDLERS = `async function hhDeleteMany(req){try{let payload=await req.json(),ids=Array.isArray(payload?.ids)?[...new Set(payload.ids.filter(k=>"string"==typeof k&&k.length>0))]:[];if(0===ids.length)return hhNext.NextResponse.json({error:"ids is required"},{status:400});let db=await (0,hhDb.c)(),deleted=[],missing=[],providers=new Set;db.transaction(()=>{for(let id of ids){let row=db.get("SELECT provider FROM providerConnections WHERE id = ?",[id]);if(!row){missing.push(id);continue}db.run("DELETE FROM providerConnections WHERE id = ?",[id]),deleted.push(id),row.provider&&providers.add(row.provider)}for(let provider of providers)hhRenumber(db,provider)});return hhNext.NextResponse.json({deletedIds:deleted,deleted:deleted.length,missing:missing.length,total:ids.length})}catch(err){return console.log("Error deleting connections:",err),hhNext.NextResponse.json({error:"Failed to delete connections"},{status:500})}}function hhRenumber(db,provider){let rows=db.all("SELECT id, priority, updatedAt FROM providerConnections WHERE provider = ?",[provider]);rows.sort((a,b)=>{let c=(a.priority||0)-(b.priority||0);return 0!==c?c:new Date(b.updatedAt||0)-new Date(a.updatedAt||0)}),rows.forEach((row,i)=>{let next=i+1;(row.priority||0)!==next&&db.run("UPDATE providerConnections SET priority = ? WHERE id = ?",[next,row.id])})}`

/**
 * Rewrites the providers route module to export `DELETE`.
 *
 * `options.dbModuleId` is the id `resolveDbModuleId` derived for this build — the route cannot be
 * patched without it, because a require of a module id the bundle does not define makes the whole
 * route throw on load (which is how a pinned `36366` broke `GET` as well as `DELETE`).
 *
 * Returns `{ source, changed, missing }`; `missing` names the anchor that moved.
 */
export function patchProviderRoute(source, options = {}) {
  const ready = source.includes('hhDeleteMany')
  if (ready) {
    // An already-patched route still has to point at a module this build defines. A stale id is not
    // a cosmetic difference: `c(<missing>)` is `undefined`, so the route module throws on load and
    // every endpoint it serves — `GET` included — answers 500. Repairing it is why `changed` is not
    // simply false here.
    const dbModuleId = options.dbModuleId
    const carried = /var hhDb=c\((\d+)\)/.exec(source)
    if (dbModuleId !== undefined && carried !== null && carried[1] !== String(dbModuleId)) {
      const repaired = source.replace(carried[0], `var hhDb=c(${dbModuleId})`)
      if (!repaired.includes(`var hhDb=c(${dbModuleId})`))
        return { source, changed: false, missing: ['the DB accessor require did not repair cleanly'] }
      return { source: repaired, changed: true, missing: [], dbModuleId, repairedFrom: carried[1] }
    }
    return { source, changed: false, missing: [] }
  }

  const dbModuleId = options.dbModuleId
  const exportsMatch = ROUTE_EXPORTS_RE.exec(source)
  const routeStart = exportsMatch?.index ?? 0
  const routeSource = source.slice(routeStart)
  const varsMatch = ROUTE_REQUIRE_RE.exec(routeSource)
  const nextResponse = NEXT_RESPONSE_RE.exec(routeSource)
  const next = nextResponse?.[1]
  const nextRequire = next === undefined
    ? undefined
    : [...routeSource.matchAll(/([\w$]+)=c\(\d+\)/g)].find(match => match[1] === next)
  const dynamicMatch = DYNAMIC_ANCHOR_RE.exec(source)
  const missing = []
  if (dbModuleId === undefined)
    missing.push('the DB accessor module id')
  if (exportsMatch === null)
    missing.push('the route module exports table')
  if (varsMatch === null || nextRequire === undefined)
    missing.push('the route module requires')
  if (dynamicMatch === null)
    missing.push('the route module force-dynamic marker')
  if (missing.length > 0)
    return { source, changed: false, missing }

  const handlers = HANDLERS.replaceAll('hhNext', next)
  const requireIndex = routeStart + varsMatch.index

  let out = source
  out = out.slice(0, requireIndex) + `var hhDb=c(${dbModuleId}),${varsMatch[0].slice(4)}` + out.slice(requireIndex + varsMatch[0].length)
  out = out.replace(exportsMatch[0], `${exportsMatch[1]},DELETE:()=>hhDeleteMany${exportsMatch[2]}`)
  out = out.replace(dynamicMatch[0], `${dynamicMatch[0]}${handlers}`)

  if (!out.includes('DELETE:()=>hhDeleteMany') || !out.includes(`var hhDb=c(${dbModuleId})`) || !out.includes(`${next}.NextResponse.json`))
    return { source, changed: false, missing: ['the route rewrite did not apply cleanly'] }

  return { source: out, changed: true, missing: [], dbModuleId }
}

/**
 * A minified identifier. `\w` is not enough: the minifier emits `$`-suffixed names (`e$`), which is
 * exactly what 0.5.112 bound the selection to — and skipping it left the client chunk on the serial
 * loop while the server twin was patched. `\b`-style matches elsewhere keep it simple.
 */
const NAME = '[\\w$]+'

/**
 * The batch-delete handler, identified by the loop it runs rather than by `onConfirm`, which the
 * page uses for several unrelated confirmations.
 */
const CLIENT_LOOP_RE = new RegExp(`onConfirm:async\\(\\)=>\\{([^{}]*?)for\\(let (${NAME}) of (${NAME})\\)try\\{\\(await fetch\\(\`\\/api\\/providers\\/\\$\\{\\2\\}\`,`)

/** Reads the identifiers the handler body binds, so the rewrite keeps them. */
function clientIdentifiers(body) {
  const clear = new RegExp(`^(${NAME})\\(null\\)`).exec(body)
  const loop = new RegExp(`let (${NAME})=0,(${NAME})=\\[\\.\\.\\.(${NAME})\\];for\\(let ${NAME} of \\2\\)`).exec(body)
  const filter = new RegExp(`(${NAME})\\(${NAME}=>${NAME}\\.filter\\(${NAME}=>!${NAME}\\.includes\\(${NAME}\\.id\\)\\)\\)`).exec(body)
  const clearSelection = new RegExp(`,(${NAME})\\(\\[\\]\\),`).exec(body)
  if (clear === null || loop === null || filter === null || clearSelection === null)
    return null
  return { clear: clear[1], ids: loop[2], selected: loop[3], setConnections: filter[1], setSelected: clearSelection[1] }
}

/**
 * Rewrites the dashboard's batch-delete handler to one request.
 *
 * Returns `{ source, changed, missing }`; `missing` names what no longer matches.
 */
export function patchBatchDelete(source, endOf) {
  // Already rewired: the handler reads the ids the endpoint reports back.
  if (source.includes('deletedIds'))
    return { source, changed: false, missing: [] }

  const match = CLIENT_LOOP_RE.exec(source)
  if (match === null)
    return { source, changed: false, missing: ['the serial batch delete loop'] }

  const bodyStart = match.index + 'onConfirm:async()=>{'.length
  const open = bodyStart - 1
  const close = endOf(source, open)
  if (close < 0)
    return { source, changed: false, missing: ['the batch delete handler that does not balance'] }

  const body = source.slice(bodyStart, close)
  const ids = clientIdentifiers(body)
  if (ids === null)
    return { source, changed: false, missing: ['the batch delete handler identifiers'] }

  const replacement = `{${ids.clear}(null);let e=[...${ids.selected}],d=[];try{let r=await fetch("/api/providers",{method:"DELETE",headers:{"Content-Type":"application/json"},body:JSON.stringify({ids:e})}),s=await r.json().catch(()=>({}));if(!r.ok)throw Error(s?.error||"Batch delete failed");d=Array.isArray(s?.deletedIds)?s.deletedIds:[]}catch(r){console.log("Error deleting connections:",r)}${ids.setConnections}(e=>e.filter(e=>!d.includes(e.id))),${ids.setSelected}([]),d.length<e.length&&alert(\`Deleted \${d.length} connection(s), \${e.length-d.length} failed.\`)}`

  const out = source.slice(0, open) + replacement + source.slice(close)
  if (!out.includes('deletedIds'))
    return { source, changed: false, missing: ['the batch delete rewrite did not apply cleanly'] }

  return { source: out, changed: true, missing: [] }
}
