import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { balancedEnd } from './providerPage.js'
import { DROPPED_REQUEST_FIELDS, hasRequestFieldTarget, patchRequestFieldDrops } from './requestFieldDrops.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const CASES = ['5330', '6492'].map(id => ({
  id,
  source: fs.readFileSync(path.join(FIXTURES, `transport${id}-0.6.5.js`), 'utf8'),
}))

function modernMethods(source) {
  const matches = [...source.matchAll(/transformRequest\([\w$]+,[\w$]+,[\w$]+,[\w$]+\)\{let [\w$]+=this\.applyJsonSchemaFallback/g)]
  assert.ok(matches.length > 0, 'the base transform is present')
  return matches.map(match => {
    const open = source.indexOf('{', match.index)
    const end = balancedEnd(source, open)
    assert.ok(end > open, 'the base transform balances')
    return source.slice(match.index, end)
  })
}

function modernMethod(source) {
  return modernMethods(source)[0]
}

/** Execute the real minified method with only its three bundle dependencies stubbed. */
function mountTransform(method) {
  const strip = /\(0,([\w$]+)\.([\w$]+)\)\(this\.provider,/.exec(method)
  const inject = /\(0,([\w$]+)\.([\w$]+)\)\(\{provider:this\.provider,model:/.exec(method)
  const finalize = /return\(0,([\w$]+)\.([\w$]+)\)\(\(0,/.exec(method)
  assert.ok(strip && inject && finalize, 'all transport dependencies are identified')
  const names = [strip[1], inject[1], finalize[1]]
  assert.equal(new Set(names).size, 3, 'the dependency identifiers are distinct')
  const stripCalls = []
  const values = [
    { [strip[2]]: (provider, model, body) => { stripCalls.push({ provider, model, body }); return body } },
    { [inject[2]]: value => value.body },
    { [finalize[2]]: value => value },
  ]
  const factory = new Function(...names, `return ({${method}})`)
  const object = factory(...values)
  return { transform: object.transformRequest, stripCalls }
}

function requestBody() {
  return {
    model: 'deepseek-v4.1-flash',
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
    random_seed: 7,
  }
}

for (const { id, source } of CASES) {
  test(`0.6.5 transport ${id} drops Mistral fields in the real method without mutating the caller`, () => {
    const patched = patchRequestFieldDrops(source)
    assert.deepEqual(patched.missing, [])
    assert.equal(patched.changed, true)
    assert.ok(patched.statement, 'the modern statement anchor was used')
    assert.doesNotThrow(() => new Function(patched.source))

    const { transform, stripCalls } = mountTransform(modernMethod(patched.source))
    const context = {
      provider: 'mistral',
      config: { format: 'openai', quirks: {} },
      applyJsonSchemaFallback: body => body,
      applyNousAttribution: (model, body) => body,
    }
    const body = requestBody()
    const snapshot = structuredClone(body)
    const output = transform.call(context, body.model, body, false, null)

    assert.notEqual(output, body, 'the Mistral body is copied before deletion')
    assert.deepEqual(body, snapshot, 'the caller body is unchanged')
    for (const field of DROPPED_REQUEST_FIELDS.mistral)
      assert.equal(Object.hasOwn(output, field), false, `${field} survives`)
    for (const field of ['model', 'messages', 'temperature', 'metadata', 'random_seed'])
      assert.deepEqual(output[field], snapshot[field], `${field} was dropped`)
    assert.equal(stripCalls.length, 1, 'the upstream strip pass still runs')
    assert.equal(stripCalls[0].body, output, 'the strip pass receives the patched body')

    context.provider = 'groq'
    const other = requestBody()
    const otherOutput = transform.call(context, other.model, other, false, null)
    assert.equal(otherOutput, other)
    for (const field of DROPPED_REQUEST_FIELDS.mistral)
      assert.deepEqual(otherOutput[field], other[field], `${field} was dropped for groq`)
    assert.equal(stripCalls.length, 2)

    const twice = patchRequestFieldDrops(patched.source)
    assert.equal(twice.changed, false)
    assert.equal(twice.applied, true)
    assert.equal(twice.source, patched.source)
  })
}

function assertEveryTransportDrops(source) {
  const methods = modernMethods(source)
  assert.equal(methods.length, 2)
  for (const method of methods) {
    const { transform, stripCalls } = mountTransform(method)
    const context = {
      provider: 'mistral',
      config: { format: 'openai', quirks: {} },
      applyJsonSchemaFallback: body => body,
      applyNousAttribution: (model, body) => body,
    }
    const body = requestBody()
    const snapshot = structuredClone(body)
    const output = transform.call(context, body.model, body, false, null)
    assert.notEqual(output, body)
    assert.deepEqual(body, snapshot, 'every caller body remains unchanged')
    for (const field of DROPPED_REQUEST_FIELDS.mistral)
      assert.equal(Object.hasOwn(output, field), false, field)
    assert.equal(output.temperature, snapshot.temperature)
    assert.equal(stripCalls.length, 1, 'each method reaches its own strip call')
    assert.equal(stripCalls[0].body, output)
  }
}

test('patches every modern transport in concatenated pristine fixtures', () => {
  const combined = CASES.map(entry => entry.source).join('\n')
  const patched = patchRequestFieldDrops(combined)
  assert.deepEqual(patched.missing, [])
  assert.equal(patched.found, 2)
  assert.equal(patched.appliedCount, 0)
  assert.equal(patched.changedCount, 2)
  assert.equal(patched.changed, true)
  assert.equal(patched.applied, false)
  assertEveryTransportDrops(patched.source)

  const twice = patchRequestFieldDrops(patched.source)
  assert.equal(twice.found, 2)
  assert.equal(twice.appliedCount, 2)
  assert.equal(twice.changedCount, 0)
  assert.equal(twice.changed, false)
  assert.equal(twice.applied, true)
  assert.equal(twice.source, patched.source)
})

test('identical-binding mixed transports never read as fully applied', () => {
  const [first, second] = CASES
  const firstPatched = patchRequestFieldDrops(first.source).source
  const secondPatched = patchRequestFieldDrops(second.source).source
  const matrices = [
    ['patched first', firstPatched + '\n' + second.source],
    ['patched second', first.source + '\n' + secondPatched],
  ]
  for (const [label, combined] of matrices) {
    const patched = patchRequestFieldDrops(combined)
    assert.deepEqual(patched.missing, [], label)
    assert.equal(patched.found, 2, label)
    assert.equal(patched.appliedCount, 1, label)
    assert.equal(patched.changedCount, 1, label)
    assert.equal(patched.changed, true, label)
    assert.equal(patched.applied, false, label)
    assertEveryTransportDrops(patched.source)

    const twice = patchRequestFieldDrops(patched.source)
    assert.equal(twice.appliedCount, 2, label)
    assert.equal(twice.changedCount, 0, label)
    assert.equal(twice.applied, true, label)
    assert.equal(twice.source, patched.source, label)
  }
})

test('modern body count rejects a moved signature beside a recognized transport', () => {
  const [first, second] = CASES
  const moved = second.source.replace(
    'transformRequest(a,b,c,d){let e=this.applyJsonSchemaFallback',
    'transformRequest(a,b,c,d,extra){let e=this.applyJsonSchemaFallback',
  )
  assert.notEqual(moved, second.source)
  const combined = first.source + '\n' + moved
  const result = patchRequestFieldDrops(combined)
  assert.equal(result.found, 2)
  assert.equal(result.appliedCount, 0)
  assert.equal(result.changedCount, 0)
  assert.equal(result.changed, false)
  assert.equal(result.applied, false)
  assert.ok(result.missing.includes('the OpenAI transport transform'))
  assert.equal(result.source, combined, 'an unreadable target makes the file atomic')
})

test('modern body keeps a moved-quirk transport visible to the driver', () => {
  const moved = CASES[0].source.replaceAll('dropClientMetadata', 'clientMetadataPolicy')
  assert.notEqual(moved, CASES[0].source)
  assert.equal(hasRequestFieldTarget(moved), true)

  const result = patchRequestFieldDrops(moved)
  assert.equal(result.found, 1)
  assert.deepEqual(result.missing, [])
})
