import assert from 'node:assert/strict'
import { test } from 'node:test'
import { patchFallbackGuard, REQUEST_SCOPED_STATUSES } from './fallbackGuard.js'

// Shape 9router 0.5.91 ships, verbatim from a server chunk.
const guard = name => `return ${name}>=400&&${name}<500&&401!==${name}&&402!==${name}&&403!==${name}&&429!==${name}?{shouldFallback:!1,cooldownMs:0}:{shouldFallback:!0,cooldownMs:d.wf}`

// 0.5.112 added `requestScoped:!0` to the same branch; see chunks/7187.js.
const requestScopedGuard = name => guard(name).replace(',cooldownMs:0}', ',cooldownMs:0,requestScoped:!0}')

const allowlist = statuses => `[${statuses.join(',')}].includes(a)?{shouldFallback:!1,cooldownMs:0}`

test('rewrites the gate to the request-scoped allowlist', () => {
  const { source, changed, count } = patchFallbackGuard(guard('a'))

  assert.equal(changed, true)
  assert.equal(count, 1)
  assert.equal(source, `return ${allowlist(REQUEST_SCOPED_STATUSES)}:{shouldFallback:!0,cooldownMs:d.wf}`)
})

// The shape 0.5.112 ships: without this the patch silently matched nothing and postinstall
// reported "0 guard(s)" while `--check` still exited 0.
test('rewrites the 0.5.112 gate, keeping requestScoped for the combo runner', () => {
  const { source, changed, count, applied, unknown } = patchFallbackGuard(requestScopedGuard('a'))

  assert.deepEqual({ changed, count, applied, unknown }, { changed: true, count: 1, applied: 1, unknown: 0 })
  assert.equal(source, `return [${REQUEST_SCOPED_STATUSES.join(',')}].includes(a)?{shouldFallback:!1,cooldownMs:0,requestScoped:!0}:{shouldFallback:!0,cooldownMs:d.wf}`)
})

test('keeps whatever name the minifier chose', () => {
  for (const name of ['$x', '_e2', 'e$t']) {
    for (const build of [guard, requestScopedGuard]) {
      const { source, changed } = patchFallbackGuard(build(name))

      assert.equal(changed, true, name)
      assert.ok(source.includes(`.includes(${name})`), name)
    }
  }
})

test('rewrites every copy in a file', () => {
  const { count } = patchFallbackGuard(`${guard('a')}\n${requestScopedGuard('b')}`)

  assert.equal(count, 2)
})

test('leaves an already-patched or reshaped gate alone', () => {
  for (const source of [patchFallbackGuard(guard('a')).source, patchFallbackGuard(requestScopedGuard('a')).source]) {
    const { changed, count, applied, unknown } = patchFallbackGuard(source)

    assert.deepEqual({ changed, count, applied, unknown }, { changed: false, count: 0, applied: 1, unknown: 0 }, source)
  }

  for (const source of ['return a>=400?a:1', 'const shouldFallback = true;'])
    assert.deepEqual(patchFallbackGuard(source), { source, changed: false, count: 0, applied: 0, unknown: 0 })
})

// An already-request-scoped allowlist gate is the fixed state — including upstream's own form, a
// status set read through `has` — so the patch must be a no-op there, not a second rewrite.
test('leaves a request-scoped allowlist gate alone', () => {
  const statuses = REQUEST_SCOPED_STATUSES.join(',')
  const upstream = `return new Set([${statuses}]).has(a)?{shouldFallback:!1,cooldownMs:0}:{shouldFallback:!0,cooldownMs:d.wf}`

  for (const source of [
    `return [${statuses}].includes(a)?{shouldFallback:!1,cooldownMs:0,requestScoped:!0}:{shouldFallback:!0,cooldownMs:d.wf}`,
    upstream,
  ]) {
    const result = patchFallbackGuard(source)
    assert.deepEqual({ source: result.source, changed: result.changed, count: result.count, applied: result.applied }, { source, changed: false, count: 0, applied: 1 })
  }
})

// The false green that hid the 0.5.112 regression: a decision object in a shape the matcher cannot
// read must be reported, so `--check` can fail instead of calling it fixed.
test('reports a gate it cannot read instead of calling it fixed', () => {
  const reshaped = `return ${'a'}>=400&&a<500?{shouldFallback:!1,cooldownMs:0,someNewFlag:!0}:{shouldFallback:!0,cooldownMs:d.wf}`

  assert.deepEqual(patchFallbackGuard(reshaped), { source: reshaped, changed: false, count: 0, applied: 0, unknown: 1 })
})

// chunks/5330.js polls a UC-WEB result with `f>=400&&f<500`; it is not the fallback gate.
test('does not touch the unrelated UC-WEB poll', () => {
  const poll = 'f>=400&&f<500&&429!==f&&c?.warn?.("UC-WEB",`result poll got HTTP ${f} — continuing until timeout`)'

  assert.deepEqual(patchFallbackGuard(poll), { source: poll, changed: false, count: 0, applied: 0, unknown: 0 })
})

// The rewrite has to behave, not just look right: 412 (Fireworks "account is suspended") must reach
// the next connection, while a request-scoped 400 is still handed back to the caller.
test('the rewritten gate rotates accounts for account-scoped 4xx only', () => {
  for (const build of [guard, requestScopedGuard]) {
    const { source } = patchFallbackGuard(build('a'))
    const decide = new Function('a', 'd', source)
    const d = { wf: 30_000 }

    assert.equal(decide(412, d).shouldFallback, true)
    assert.equal(decide(409, d).shouldFallback, true)
    assert.equal(decide(503, d).shouldFallback, true)
    for (const status of REQUEST_SCOPED_STATUSES)
      assert.equal(decide(status, d).shouldFallback, false, `${status}`)
  }
})

// 238.js reads `newBackoffLevel` off the gate's result for the cooldown write-back, so the rotation
// branch must keep returning the same three fields the combo runner expects.
test('the rewritten 0.5.112 gate still carries requestScoped for chunks/5308', () => {
  const { source } = patchFallbackGuard(requestScopedGuard('a'))
  const decide = new Function('a', 'd', source)
  const d = { wf: 30_000 }

  assert.deepEqual(decide(412, d), { shouldFallback: true, cooldownMs: 30_000 })
  assert.deepEqual(decide(400, d), { shouldFallback: false, cooldownMs: 0, requestScoped: true })
})
