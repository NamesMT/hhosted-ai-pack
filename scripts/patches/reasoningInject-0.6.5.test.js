import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { balancedEnd } from './providerPage.js'
import { hasReasoningTarget, patchReasoningInject, reasoningDroppers } from './reasoningInject.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const CASES = [
  { transport: '5330', moduleId: '86724', providerModuleId: 35024 },
  { transport: '6492', moduleId: '80015', providerModuleId: 30395 },
].map(entry => ({
  ...entry,
  source: fs.readFileSync(path.join(FIXTURES, `transport${entry.transport}-0.6.5.js`), 'utf8'),
}))

function mountInjector(source, { moduleId, providerModuleId }) {
  const start = source.indexOf(`${moduleId}:(a,b,c)=>{`)
  assert.notEqual(start, -1, `module ${moduleId} is present`)
  const open = source.indexOf('{', start)
  const end = balancedEnd(source, open)
  assert.ok(end > open, `module ${moduleId} balances`)
  const body = source.slice(open, end)
  const providerTable = {
    xq: {
      mistral: { quirks: { dropClientMetadata: true } },
      groq: {},
      cerebras: {},
      deepseek: { reasoningInject: { scope: 'all' } },
    },
  }
  const exported = {}
  const requires = id => {
    if (Number(id) === providerModuleId) return providerTable
    throw new Error(`unexpected module ${id}`)
  }
  requires.d = (object, definitions) => {
    for (const [key, get] of Object.entries(definitions)) object[key] = get()
  }
  requires.r = () => {}
  const factory = new Function('a', 'b', 'c', `const mod = (a, b, c) => ${body}\nreturn mod(a, b, c)`)
  factory({}, exported, requires)
  assert.equal(typeof exported.Z, 'function')
  return exported.Z
}

const HISTORY = [
  { role: 'user', content: 'Hi' },
  { role: 'assistant', content: 'Hello' },
  { role: 'user', content: 'again' },
]

function injects(inject, provider, model) {
  const output = inject({ provider, model, body: { model, messages: structuredClone(HISTORY) } })
  return output.messages.some(message => message.role === 'assistant' && Object.hasOwn(message, 'reasoning_content'))
}

for (const entry of CASES) {
  test(`0.6.5 reasoning injector ${entry.moduleId} in transport ${entry.transport} respects every dropper`, () => {
    const droppers = reasoningDroppers(entry.source)
    assert.deepEqual(droppers, ['groq', 'mistral', 'cerebras'])
    const patched = patchReasoningInject(entry.source, droppers)
    assert.deepEqual(patched.missing, [])
    assert.equal(patched.changed, true)
    assert.doesNotThrow(() => new Function(patched.source))

    const before = mountInjector(entry.source, entry)
    const after = mountInjector(patched.source, entry)
    assert.equal(injects(before, 'mistral', 'deepseek-v4.1-flash'), true, 'the pristine bug is exercised')
    for (const provider of ['groq', 'mistral', 'cerebras'])
      assert.equal(injects(after, provider, 'deepseek-v4.1-flash'), false, provider)
    assert.equal(injects(after, 'deepseek', 'deepseek-v4.1-flash'), true)
    assert.equal(injects(after, 'openrouter', 'deepseek/deepseek-v3'), true)
    assert.equal(injects(after, 'openrouter', 'kimi-k2'), false)

    const twice = patchReasoningInject(patched.source, droppers)
    assert.equal(twice.changed, false)
    assert.equal(twice.applied, true)
    assert.equal(twice.source, patched.source)
  })
}

const ALL_DROPPERS = ['groq', 'mistral', 'cerebras']

function assertEveryInjectorGuarded(source) {
  for (const entry of CASES) {
    const inject = mountInjector(source, entry)
    for (const provider of ALL_DROPPERS)
      assert.equal(injects(inject, provider, 'deepseek-v4.1-flash'), false, `${entry.moduleId}: ${provider}`)
    assert.equal(injects(inject, 'deepseek', 'deepseek-v4.1-flash'), true, entry.moduleId)
  }
}

test('patches every reasoning target in concatenated pristine transports', () => {
  const combined = CASES.map(entry => entry.source).join('\n')
  const patched = patchReasoningInject(combined, ALL_DROPPERS)
  assert.deepEqual(patched.missing, [])
  assert.equal(patched.found, 2)
  assert.equal(patched.appliedCount, 0)
  assert.equal(patched.changedCount, 2)
  assert.equal(patched.changed, true)
  assert.equal(patched.applied, false)
  assertEveryInjectorGuarded(patched.source)

  const twice = patchReasoningInject(patched.source, ALL_DROPPERS)
  assert.equal(twice.found, 2)
  assert.equal(twice.appliedCount, 2)
  assert.equal(twice.changedCount, 0)
  assert.equal(twice.changed, false)
  assert.equal(twice.applied, true)
  assert.equal(twice.source, patched.source)
})

test('identical-binding mixed reasoning targets never read as fully applied', () => {
  const [first, second] = CASES
  const firstPatched = patchReasoningInject(first.source, ALL_DROPPERS).source
  const secondPatched = patchReasoningInject(second.source, ALL_DROPPERS).source
  const matrices = [
    ['patched first', firstPatched + '\n' + second.source],
    ['patched second', first.source + '\n' + secondPatched],
  ]
  for (const [label, combined] of matrices) {
    const patched = patchReasoningInject(combined, ALL_DROPPERS)
    assert.deepEqual(patched.missing, [], label)
    assert.equal(patched.found, 2, label)
    assert.equal(patched.appliedCount, 1, label)
    assert.equal(patched.changedCount, 1, label)
    assert.equal(patched.changed, true, label)
    assert.equal(patched.applied, false, label)
    assertEveryInjectorGuarded(patched.source)

    const twice = patchReasoningInject(patched.source, ALL_DROPPERS)
    assert.equal(twice.appliedCount, 2, label)
    assert.equal(twice.changedCount, 0, label)
    assert.equal(twice.applied, true, label)
    assert.equal(twice.source, patched.source, label)
  }
})

test('reasoning marker count rejects a moved signature beside a recognized injector', () => {
  const [first, second] = CASES
  const moved = second.source.replace(
    'function h({provider:a,model:b,body:c}){',
    'function h({provider:a,model:b,body:c,extra:d}){',
  )
  assert.notEqual(moved, second.source)
  const combined = first.source + '\n' + moved
  const result = patchReasoningInject(combined, ALL_DROPPERS)
  assert.equal(result.found, 2)
  assert.equal(result.appliedCount, 0)
  assert.equal(result.changedCount, 0)
  assert.equal(result.changed, false)
  assert.equal(result.applied, false)
  assert.ok(result.missing.includes('the reasoning injector signature'))
  assert.equal(result.source, combined, 'an unreadable target makes the file atomic')
})

test('marker-only reasoning candidates fail closed instead of reading as absent', () => {
  const moved = CASES[0].source.replaceAll('reasoning_content:" "', 'reasoning_content:"  "')
  assert.notEqual(moved, CASES[0].source)
  assert.equal(hasReasoningTarget(moved), true)

  const result = patchReasoningInject(moved, ALL_DROPPERS)
  assert.equal(result.found, 0)
  assert.equal(result.absent, undefined)
  assert.ok(result.missing.includes('the reasoning injector signature'))
  assert.equal(result.source, moved)
})
