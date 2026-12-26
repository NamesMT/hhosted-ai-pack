import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DROPPED_REQUEST_FIELDS, patchRequestFieldDrops } from './requestFieldDrops.js'

// The chunk carrying the OpenAI transport transform. It is the same chunk as the reasoning injector
// (86724 and the transport class share 5330), so the fixture captured for that patch is reused here
// instead of committing 473 KB twice.
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const original = fs.readFileSync(path.join(FIXTURES, 'reasoningInject-0.6.2.js'), 'utf8')

const patched = patchRequestFieldDrops(original)

/** The five fields, from the table the patch builds its snippet out of. */
const FIELDS = DROPPED_REQUEST_FIELDS.mistral

/**
 * Runs the inserted expression the way the transport would, with `this` bound to a provider.
 *
 * The snippet is written to sit *before* the next element of the dispatch, so it carries a trailing
 * comma; standalone evaluation drops it.
 */
function run(patch, provider, body) {
  const callable = new Function('e', 'b', `return (${patch.snippet.replace(/,$/, '')}, e)`)
  return callable.call({ provider }, body, body)
}

test('adds the field drops to the transport', () => {
  assert.deepEqual(patched.missing, [])
  assert.equal(patched.changed, true)
  // The identifiers are read out of the transform, never assumed: 0.6.2 minifies them to `e`/`b`,
  // and a release that renames them must still produce a working snippet.
  assert.equal(patched.bodyVar, 'e')
  assert.equal(patched.sourceVar, 'b')
  assert.ok(patched.source.includes('"mistral"===this.provider'))
  // The drops sit on the transport, after the quirk it already had.
  const at = patched.source.indexOf('delete e.client_metadata')
  assert.ok(patched.source.slice(at, at + 260).includes('"mistral"===this.provider'))
})

test('the patched chunk still parses', () => {
  assert.doesNotThrow(() => new Function(patched.source))
})

test('re-running is a no-op', () => {
  const twice = patchRequestFieldDrops(patched.source)

  assert.equal(twice.changed, false)
  assert.equal(twice.applied, true)
  assert.equal(twice.source, patched.source)
})

test('reports a moved transform rather than half-patching it', () => {
  const moved = original.replace('this.config.quirks?.dropClientMetadata&&delete e.client_metadata,', 'x')
  const result = patchRequestFieldDrops(moved)

  assert.equal(result.changed, false)
  assert.deepEqual(result.missing, ['the OpenAI transport transform'])
})

test('refuses to build an empty snippet', () => {
  const result = patchRequestFieldDrops(original, {})

  assert.equal(result.changed, false)
  assert.deepEqual(result.missing, ['no provider declares a dropped request field'])
})

// The regression: Mistral answers `422 … store: Extra inputs are not permitted` for any field its
// schema does not carry, so the request never reaches the model. Each of the five was checked
// against the live API, one at a time.
test('drops every field Mistral refuses, and only for Mistral', () => {
  const body = {
    model: 'deepseek-v4-1-flash-1017',
    messages: [{ role: 'user', content: 'Hi' }],
    store: false,
    verbosity: 'low',
    user: 'u1',
    safety_identifier: 's1',
    reasoning_effort: 'low',
    thinking: { type: 'enabled' },
    seed: 1,
    web_search_options: {},
    temperature: 0.2,
    metadata: { a: 'b' },
    max_tokens: 8,
    // Mistral's own spelling for a reproducible request: it has to survive the drops.
    random_seed: 7,
  }

  const forMistral = run(patched, 'mistral', { ...body })
  for (const field of FIELDS)
    assert.equal(Object.hasOwn(forMistral, field), false, `${field} survives`)
  // Fields Mistral does accept stay: dropping those would change behaviour for no reason.
  for (const field of ['model', 'messages', 'temperature', 'metadata', 'max_tokens', 'random_seed'])
    assert.deepEqual(forMistral[field], body[field], `${field} was dropped`)

  // Another provider speaks the same protocol and keeps the fields: this is keyed on the provider.
  const forGroq = run(patched, 'groq', { ...body })
  for (const field of FIELDS)
    assert.deepEqual(forGroq[field], body[field], `${field} dropped for groq`)
})

test('copies the body before deleting, so the caller keeps its fields', () => {
  const body = { store: false, model: 'm', messages: [] }
  const out = run(patched, 'mistral', body)

  assert.equal(Object.hasOwn(out, 'store'), false)
  assert.equal(body.store, false, 'the request body was mutated in place')
  assert.notEqual(out, body)
})

test('the fixture is the build 9router 0.6.2 ships', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'node_modules', '9router', 'package.json'), 'utf8'),
  )

  if (pkg.version !== '0.6.2')
    return // the installed router has moved on; `check:patch` is the gate there

  // Pristine: the transport deletes client_metadata and nothing else.
  assert.ok(original.includes('this.config.quirks?.dropClientMetadata&&delete e.client_metadata,'))
  assert.ok(!original.includes('"mistral"===this.provider'))
  assert.ok(original.includes('exports.id=5330'), 'the fixture is the 0.6.2 chunk that carries it')
})

test('patches every legacy transform in concatenated pristine fixtures', () => {
  const combined = original + '\n' + original
  const result = patchRequestFieldDrops(combined)
  assert.deepEqual(result.missing, [])
  assert.equal(result.found, 2)
  assert.equal(result.appliedCount, 0)
  assert.equal(result.changedCount, 2)
  assert.equal(result.changed, true)
  assert.equal(result.applied, false)
  assert.doesNotThrow(() => new Function(result.source))

  const twice = patchRequestFieldDrops(result.source)
  assert.equal(twice.found, 2)
  assert.equal(twice.appliedCount, 2)
  assert.equal(twice.changedCount, 0)
  assert.equal(twice.applied, true)
  assert.equal(twice.source, result.source)
})

test('identical-binding mixed legacy transforms are counted per target', () => {
  const matrices = [
    [[false, true], original + '\n' + patched.source],
    [[true, false], patched.source + '\n' + original],
  ]
  for (const [expected, combined] of matrices) {
    const result = patchRequestFieldDrops(combined)
    assert.deepEqual(result.missing, [])
    assert.equal(result.found, 2)
    assert.equal(result.appliedCount, 1)
    assert.equal(result.changedCount, 1)
    assert.equal(result.applied, false)
    assert.deepEqual(result.targets.map(target => target.alreadyApplied), expected)
    assert.doesNotThrow(() => new Function(result.source))

    const twice = patchRequestFieldDrops(result.source)
    assert.equal(twice.appliedCount, 2)
    assert.equal(twice.changedCount, 0)
    assert.equal(twice.applied, true)
    assert.equal(twice.source, result.source)
  }
})
