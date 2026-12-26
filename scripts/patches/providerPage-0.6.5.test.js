import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ASYNC_TEST_CONCURRENCY, balancedEnd, patchProviderPage, REWRITE_NAMES } from './providerPage.js'

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'providerPage-0.6.5.js')
const original = fs.readFileSync(FIXTURE, 'utf8')
const patched = patchProviderPage(original)

function inlineSerial(source) {
  const label = source.indexOf('Test One-by-One')
  const click = source.lastIndexOf('onClick:async()=>{', label)
  assert.ok(click >= 0, 'the inline serial onClick is present')
  const start = click + 'onClick:'.length
  const open = source.indexOf('{', start)
  const end = balancedEnd(source, open)
  assert.ok(end > open, 'the inline serial handler balances')
  return source.slice(start, end)
}

const serial = inlineSerial(original)
const inline = /^async\(\)=>\{if\(([\w$]+)\|\|0===([\w$]+)\.length\)return;/.exec(serial)
assert.ok(inline, 'the inline runner exposes its running and list bindings')
const [, running, list] = inline

function runnerOf(source) {
  const start = source.indexOf(`${REWRITE_NAMES.runner}=async()=>{`)
  assert.ok(start > 0)
  const open = source.indexOf('{', start)
  const end = balancedEnd(source, open)
  assert.ok(end > open)
  return source.slice(start, end)
}

test('0.6.5 inline button and runner captures preserve the serial handler and modal onSave', () => {
  assert.deepEqual(patched.missing, [])
  assert.equal(patched.changed, true)
  assert.equal(patched.identifiers.running, running)
  assert.equal(patched.identifiers.list, list)
  assert.equal(inlineSerial(patched.source), serial, 'the serial onClick body is untouched')
  assert.ok(patched.source.includes('onSave:async'), 'the inline modal onSave survives')
  assert.ok(patched.source.includes(`connections:${list},`))
  assert.ok(patched.source.includes('Select Errors'))
  assert.ok(patched.source.includes('Test Connections Async'))
  assert.doesNotThrow(() => new Function(patched.source))

  const button = /icon:"sync",onClick:async\(\)=>\{[\s\S]*?disabled:([\w$]+),children:\1\?"Testing One-by-One\.\.\.":"Test One-by-One"/.exec(original)
  assert.ok(button, 'the real button satisfies the disabled/children backreference')
  assert.equal(button[1], running)
})

test('0.6.5 test-button backreference rejects a mismatched disabled binding', () => {
  const needle = `children:${running}?"Testing One-by-One...":"Test One-by-One"`
  assert.ok(original.includes(needle))
  const moved = original.replace(needle, needle.replace(`children:${running}`, 'children:other'))
  const result = patchProviderPage(moved)
  assert.equal(result.changed, false)
  assert.ok(result.missing.includes('the one-by-one test button'))
})

test('0.6.5 pristine inline serial runner executes with its captured bindings', async () => {
  const state = /\[(\w+),(\w+)\]=\(0,(\w+)\.useState\)\(null\),(\w+)=\(0,\3\.useRef\)\(!1\),/.exec(original)
  assert.ok(state)
  const stopRef = state[4]
  const calls = []
  const target = {
    [running]: false,
    [list]: [{ id: 'a' }, { id: 'b' }],
    [stopRef]: { current: false },
    fetch: async url => { calls.push(url); return { json: async () => ({ valid: true }) } },
    setTimeout: callback => { callback(); return 0 },
    console,
  }
  const globals = new Set(['Object', 'Promise', 'Array', 'Math', 'JSON', 'Error'])
  const scope = new Proxy(target, {
    has(object, property) {
      if (typeof property === 'symbol') return false
      return property in object || !globals.has(property)
    },
    get(object, property) {
      if (typeof property === 'symbol') return undefined
      return property in object ? object[property] : () => {}
    },
  })
  const factory = new Function('scope', `with(scope){return (${serial})}`)
  await factory(scope)()
  assert.equal(calls.length, 2)
  assert.deepEqual(calls, ['/api/providers/a/test', '/api/providers/b/test'])
  assert.equal(target[stopRef].current, false)
})

test('0.6.5 async runner executes with the inline captures and remains bounded', async () => {
  const { identifiers } = patched
  const state = { running: false, current: null, results: {}, summary: null, stop: { current: false }, tested: 0, active: 0, maxActive: 0 }
  const harness = {
    hhStopAsyncRef: state.stop,
    hhSetAsyncRunning: value => { state.running = value; harness.hhAsyncRunning = value },
    hhSetAsyncStopping: () => {},
    hhSetAsyncCurrent: value => { state.current = value },
    hhSetAsyncResults: value => Object.assign(state.results, typeof value === 'function' ? value(state.results) : value),
    hhSetAsyncSummary: value => { state.summary = value },
    fetch: async () => {
      state.tested++
      state.active++
      state.maxActive = Math.max(state.maxActive, state.active)
      await Promise.resolve()
      state.active--
      return { json: async () => ({ valid: true }) }
    },
    hhAsyncRunning: false,
    [identifiers.running]: false,
    [identifiers.list]: Array.from({ length: 25 }, (_, index) => ({ id: `c${index}` })),
    [identifiers.summary]: null,
    [identifiers.current]: null,
  }
  const names = Object.keys(harness)
  const callable = new Function(...names, `${runnerOf(patched.source)};return ${REWRITE_NAMES.runner}`)(...Object.values(harness))
  await callable()
  assert.equal(state.tested, 25)
  assert.equal(Object.keys(state.results).length, 25)
  assert.ok(state.maxActive <= ASYNC_TEST_CONCURRENCY)
  assert.deepEqual(
    { total: state.summary.total, completed: state.summary.completed, passed: state.summary.passed },
    { total: 25, completed: 25, passed: 25 },
  )
  assert.equal(state.running, false)
  assert.equal(state.current, null)
})