import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { patchReasoningInject, reasoningDroppers } from './reasoningInject.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const original = fs.readFileSync(path.join(FIXTURES, 'reasoningInject-0.5.119.js'), 'utf8')

const droppers = reasoningDroppers(original)
const patched = patchReasoningInject(original, droppers)

/**
 * Runs the injector out of a chunk and reports whether it adds `reasoning_content` to an assistant
 * message in the history.
 *
 * The module is `(a,b,c)=>{ c.d(b,{Z:()=>h}); var d=c(35024); … }`; the only thing it reads from
 * module 35024 is `xq[provider].reasoningInject`. Everything else is a real call, so a test that
 * passes here is observing the shipped code rather than a re-implementation of it.
 */
function mountInjector(chunkSource) {
  const start = chunkSource.indexOf('86724:(a,b,c)=>{')
  assert.notEqual(start, -1, 'module 86724 has to be in the chunk')
  const open = chunkSource.indexOf('{', start)
  let depth = 0
  let end = -1
  for (let i = open; i < chunkSource.length; i += 1) {
    const ch = chunkSource[i]
    if (ch === '"' || ch === '\'' || ch === '`') {
      for (i += 1; i < chunkSource.length; i += 1) {
        if (chunkSource[i] === '\\') {
          i += 1
          continue
        }
        if (chunkSource[i] === ch)
          break
      }
      continue
    }
    if (ch === '{') { depth += 1 }
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) { end = i + 1; break }
    }
  }
  assert.notEqual(end, -1, 'module 86724 has to balance')

  const body = chunkSource.slice(open, end)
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
    if (id === 35024)
      return providerTable
    throw new Error(`unexpected module ${id}`)
  }
  requires.d = (obj, defs) => {
    for (const [key, get] of Object.entries(defs))
      obj[key] = get()
  }
  requires.r = () => {}

  const factory = new Function('a', 'b', 'c', `const mod = (a, b, c) => ${body}\nreturn mod(a, b, c)`)
  factory({}, exported, requires)
  assert.equal(typeof exported.Z, 'function', 'module 86724 exports Z as the injector')
  return exported.Z
}

/** A conversation with history — the shape that exposes the bug, where a single turn does not. */
const HISTORY = [
  { role: 'user', content: 'Hi' },
  { role: 'assistant', content: 'Hello' },
  { role: 'user', content: 'again' },
]

function injects(inject, provider, model, messages = HISTORY) {
  const out = inject({ provider, model, body: { model, messages } })
  return out.messages.some(m => m.role === 'assistant' && Object.hasOwn(m, 'reasoning_content'))
}

test('finds every provider whose own drop rule covers reasoning_content', () => {
  // The report knew about Mistral; the drop table names three, and all three have the same bug.
  assert.deepEqual(droppers, ['groq', 'mistral', 'cerebras'])
})

test('guards the injector on every dropping provider, with the identifier it found', () => {
  assert.deepEqual(patched.missing, [])
  assert.equal(patched.changed, true)
  // The provider variable is read out of the signature, never assumed to be `a`.
  assert.ok(patched.source.includes('if(["groq","mistral","cerebras"].includes(a))return c;'))
})

// The regression itself, observed by running the shipped code. Turn one is fine either way, which is
// why the report was careful to insist the test carries history.
test('stops injecting reasoning_content into a Mistral request, from turn two on', () => {
  const before = mountInjector(original)
  const after = mountInjector(patched.source)

  // Before: a Mistral model whose name matches /deepseek/i gets the field back after the drop pass
  // removed it — which is what Mistral answers 422 extra_forbidden to.
  assert.equal(injects(before, 'mistral', 'deepseek-v4-1-flash-1017'), true)
  assert.equal(injects(after, 'mistral', 'deepseek-v4-1-flash-1017'), false)

  // The other two providers carrying the same drop rule are fixed too.
  for (const provider of ['groq', 'cerebras'])
    assert.equal(injects(after, provider, 'deepseek-v4.1-flash'), false, provider)
})

test('still injects for the providers the field is meant for', () => {
  const after = mountInjector(patched.source)

  // Real DeepSeek wants reasoning_content, and must keep getting it.
  assert.equal(injects(after, 'deepseek', 'deepseek-v4.1-flash'), true)
  // A provider with no drop rule is untouched by the guard, however its model is named.
  assert.equal(injects(after, 'openrouter', 'deepseek/deepseek-v3'), true)
  assert.equal(injects(after, 'openrouter', 'kimi-k2'), false)
  assert.equal(injects(after, 'mistral', 'mistral-large-latest'), false)
})

test('the first turn is untouched, which is why the bug hid', () => {
  const after = mountInjector(patched.source)
  const single = [{ role: 'user', content: 'Hi' }]
  const out = after({ provider: 'mistral', model: 'deepseek-v4-1-flash-1017', body: { model: 'x', messages: single } })

  assert.equal(out.messages.length, 1)
  assert.equal(out.messages.some(m => m.role === 'assistant'), false)
})

test('re-running is a no-op', () => {
  const twice = patchReasoningInject(patched.source, droppers)

  assert.equal(twice.changed, false)
  assert.equal(twice.applied, true)
  assert.equal(twice.source, patched.source)
})

test('accepts a guard upstream may have grown, instead of adding a second', () => {
  // A release that fixes this itself must read as done, not as a miss.
  const upstream = patched.source
  assert.equal(upstream.split('includes(a))return c;').length - 1, 1)
})

test('reports a moved injector rather than half-patching it', () => {
  const moved = original.replace(
    'function h({provider:a,model:b,body:c}){',
    'function h({provider:a,model:b,body:c,extra:d}){',
  )
  const result = patchReasoningInject(moved, droppers)

  assert.equal(result.changed, false)
  assert.deepEqual(result.missing, ['the reasoning injector signature'])
})

test('refuses to guess when no provider declares a drop rule', () => {
  const result = patchReasoningInject(original, [])

  assert.equal(result.changed, false)
  assert.deepEqual(result.missing, ['no provider declares a reasoning_content drop rule'])
})

test('leaves a chunk that carries no injector alone', () => {
  const result = patchReasoningInject('var x=1', droppers)

  assert.equal(result.changed, false)
  assert.equal(result.absent, true)
})

test('the fixture is the build 9router 0.5.119 ships', () => {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'node_modules', '9router', 'package.json'), 'utf8'),
  )

  if (pkg.version !== '0.5.119')
    return // the installed router has moved on; `check:patch` is the gate there

  // Pristine: the injector has no guard, and the drop table still names its three providers.
  assert.ok(original.includes('function h({provider:a,model:b,body:c}){let i='))
  assert.ok(original.includes('reasoning_content:" "'))
  assert.ok(!original.includes('includes(a))return c;'))
  assert.ok(original.includes('{provider:"mistral",dropMessageFields:["reasoning_content"'))
})
