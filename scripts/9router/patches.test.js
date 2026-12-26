import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, test } from 'node:test'
import vm from 'node:vm'
import { testTogether } from './injected.js'
import { PATCHES } from './patches.js'
import { Router } from './router.js'

// Everything runs on the code of the installed 9router, before and after the patches.
const router = Router.installed()
const patch = (name) => {
  const found = PATCHES.find(entry => entry.name === name)
  assert.ok(found, name)
  return found
}
const applied = (name) => {
  const own = new Router(router.dir)
  assert.equal(own.try(patch(name)), null)
  return own
}

/** The text from `start` to the bracket that closes the first `{` after it. */
function block(source, start) {
  const from = typeof start === 'number' ? start : source.indexOf(start)
  assert.ok(from >= 0, `found ${start}`)
  let depth = 0
  for (let at = source.indexOf('{', from); at < source.length; at++) {
    if (source[at] === '{')
      depth++
    else if (source[at] === '}' && --depth === 0)
      return source.slice(from, at + 1)
  }
  throw new Error('unbalanced')
}

test('every patch applies, and what it writes is valid JavaScript', () => {
  for (const entry of PATCHES) assert.equal(router.try(entry), null, entry.name)
  for (const [file, source] of router.staged)
    assert.doesNotThrow(() => new vm.Script(`(function(){${source.replace(/^#!.*/, '')}\n})`), file)
})

test('a 4xx tries the next key unless it is about the request', () => {
  const own = applied('next key on an account problem')
  for (const [file, patched] of own.staged) {
    const decide = (source) => {
      const at = source.indexOf('?{shouldFallback:!1,cooldownMs:0')
      const from = source.lastIndexOf('return', at)
      const status = /([\w$]+)(?:>=400|\)\?)/.exec(source.slice(from, at + 2))[1]
      const text = source.slice(from, source.indexOf(':{', at))
      return new Function(status, `${text}:{shouldFallback:!0}`)
    }
    for (const status of [400, 413, 422]) assert.equal(decide(patched)(status).shouldFallback, false, `${file} ${status}`)
    for (const status of [401, 404, 412, 429, 500]) assert.equal(decide(patched)(status).shouldFallback, true, `${file} ${status}`)
    assert.equal(decide(own.original(file))(412).shouldFallback, false, `${file}: still needed`)
  }
})

test('reasoning_content is not put back for a provider that refuses it', () => {
  const own = applied('no reasoning_content where it is refused')
  assert.equal(own.staged.size, 2)
  for (const [file, patched] of own.staged) {
    // The writer reads the provider table and its own helpers, all in one module.
    const run = (source, provider) => {
      const marker = source.indexOf('reasoning_content:" "')
      const start = [...source.slice(0, marker).matchAll(/[,{](\d+):\((\w),(\w),(\w)\)=>\{/g)].at(-1)
      const module = block(source, start.index + 1)
      const exported = {}
      const require = Object.assign(() => ({ xq: { deepseek: { reasoningInject: { scope: 'all' } } } }), { d: (_, getters) => Object.assign(exported, getters), r() {} })
      vm.runInNewContext(`({${module}})[${start[1]}](module, module, require)`, { module: {}, require })
      const messages = [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]
      return 'reasoning_content' in exported.Z()({ provider, model: 'deepseek-v4.1-flash', body: { messages } }).messages[1]
    }
    assert.equal(run(own.original(file), 'mistral'), true, `${file}: still needed`)
    for (const provider of ['mistral', 'groq', 'cerebras']) assert.equal(run(patched, provider), false, `${file} ${provider}`)
    for (const provider of ['deepseek', 'openrouter']) assert.equal(run(patched, provider), true, `${file} ${provider}`)
  }
})

test('a provider is not sent the fields it refuses, and the caller keeps them', () => {
  const own = applied('no fields a provider refuses')
  assert.equal(own.staged.size, 2)
  for (const patched of own.staged.values()) {
    const method = block(patched, patched.search(/transformRequest\([\w$,]+\)\{let [\w$]+=this\.applyJsonSchemaFallback/))
    const names = Object.fromEntries([...method.matchAll(/\(0,([\w$]+)\.([\w$]+)\)\(/g)].map(([, module, name]) => [module, { [name]: () => {} }]))
    for (const [, module, name] of method.matchAll(/\(0,([\w$]+)\.([\w$]+)\)\(/g)) names[module][name] = value => value?.body ?? value
    const { transformRequest } = vm.runInNewContext(`({${method}})`, names)
    const transport = provider => ({ provider, config: {}, transformRequest, applyJsonSchemaFallback: body => body, applyNousAttribution: (_, body) => body })
    const sent = { model: 'm', messages: [], store: true, seed: 1, reasoning_effort: 'low', temperature: 1 }
    assert.deepEqual(Object.keys(transport('mistral').transformRequest('m', sent, false, {})), ['model', 'messages', 'temperature'])
    assert.deepEqual(transport('openai').transformRequest('m', sent, false, {}), sent)
    assert.equal(sent.store, true)
  }
})

test('deepseek-v4p1 reads images', () => {
  for (const [file, patched] of applied('images for deepseek-v4p1').staged)
    assert.match(patched, /(?:pattern:"\*deepseek-v4p1\*",caps:|"deepseek-v4p1-flash":)\{[^{}]*vision:!0/, file)
})

test('a key added without a priority leaves it to the store', () => {
  const [page, route] = [...applied('new keys go last').staged.values()]
  assert.doesNotMatch(page, /priority:1\b/)
  assert.match(route, /priority:[\w$]+,globalPriority/)
})

describe('many keys at once', () => {
  const page = [...applied('many keys at once').staged.values()][0]

  test('the buttons drive the page\'s own run', async () => {
    const start = page.indexOf('onClick:()=>(async function testTogether') + 'onClick:'.length
    const names = new Set()
    const scope = new Proxy({}, { has: (_, name) => name !== 'eval' && !(name in globalThis), get: (_, name) => typeof name === 'string' ? (names.add(name), name) : undefined })
    const handler = page.slice(start, page.indexOf('})', page.indexOf('setSummary:', start)) + 2)
    const seen = new Function('scope', `with(scope){return (${handler.replace(/\(async function[\s\S]*\}\)\(\{connections/, '((run)=>run)({connections')})()}`)(scope)
    assert.deepEqual(Object.keys(seen), ['connections', 'stop', 'setRunning', 'setStopping', 'setCurrent', 'setResults', 'setSummary'])
    assert.equal(new Set(Object.values(seen)).size, 7, 'seven different names')
    // The same names the shipped button resets, in its order.
    const { connections, stop, setRunning, setStopping, setCurrent, setResults, setSummary } = seen
    const own = page.slice(page.indexOf('onClick:async()=>{if(', start))
    assert.ok(own.includes(`0===${connections}.length)`) && new RegExp(`${stop}\\.current=!1,${setRunning}\\(!0\\),${setStopping}\\(!1\\),${setCurrent}\\(null\\),${setResults}\\(\\w+\\),${setSummary}\\(\\{total:`).test(own))
  })

  test('deletes together and counts what failed', async () => {
    const loop = /let ([\w$]+)=0,([\w$]+)=\[\.\.\.([\w$]+)\];(await Promise\.all\(.+?\}\)\));/.exec(page)
    assert.ok(loop)
    let running = 0
    let most = 0
    const fetch = async (url) => {
      most = Math.max(most, ++running)
      await null
      running--
      if (url.endsWith('/c'))
        throw new Error('offline')
      return { ok: !url.endsWith('/b') }
    }
    const run = new Function('fetch', 'console', loop[3], `return (async()=>{${loop[0]}return ${loop[1]}})()`)
    assert.equal(await run(fetch, { log() {} }, ['a', 'b', 'c', 'd']), 2)
    assert.equal(most, 4)
  })

  /** The page's state, as React would keep it. */
  const state = (count) => {
    const values = { stop: { current: false }, results: {}, connections: Array.from({ length: count }, (_, index) => ({ id: `k${index}` })) }
    const set = name => (value) => { values[name] = typeof value === 'function' ? value(values[name]) : value }
    return { values, page: { connections: values.connections, stop: values.stop, setRunning: set('running'), setStopping: set('stopping'), setCurrent: set('current'), setResults: set('results'), setSummary: set('summary') } }
  }

  test('tests every key, ten at a time', async (t) => {
    let running = 0
    let most = 0
    t.mock.method(globalThis, 'fetch', async (url) => {
      most = Math.max(most, ++running)
      await null
      running--
      if (url === '/api/providers/k3/test')
        throw new Error('offline')
      return { json: async () => ({ valid: url !== '/api/providers/k4/test', error: 'no' }) }
    })
    const { values, page } = state(25)
    await testTogether(page)
    assert.equal(most, 10)
    assert.deepEqual(values.summary, { total: 25, completed: 25, passed: 23, failed: 2, stopped: false })
    assert.deepEqual([values.results.k3, values.results.k4, values.results.k5], [{ state: 'failed', error: 'offline' }, { state: 'failed', error: 'no' }, { state: 'success', error: null }])
    assert.deepEqual([values.running, values.stopping, values.current, values.stop.current], [false, false, null, false])
  })

  test('stops when asked to', async (t) => {
    const { values, page } = state(25)
    t.mock.method(globalThis, 'fetch', async () => {
      values.stop.current = true
      return { json: async () => ({ valid: true }) }
    })
    await testTogether(page)
    assert.deepEqual(values.summary, { total: 25, completed: 1, passed: 1, failed: 0, stopped: true })
    assert.equal(values.running, false)
  })
})

test('nothing 9router starts looks for processes to kill', async () => {
  const own = applied('kills no other process')
  const forbidden = () => assert.fail('it ran a command')
  const cli = own.staged.get('cli.js')
  assert.doesNotMatch(cli, /= stopRecordedInstance\(/)
  assert.equal(vm.runInNewContext(`(${block(cli, 'function getAppDataDir(')})()`, { process: { env: { DATA_DIR: '/own' } } }), '/own')
  for (const [name, call] of [['killAllAppProcesses', '()'], ['killProcessOnPort', '(1)']])
    await vm.runInNewContext(`(${block(cli, `function ${name}(`)})${call}`, { Promise, execSync: forbidden })
  assert.equal(own.staged.size, 3)
  for (const [file, source] of own.staged) {
    if (file === 'cli.js')
      continue
    const [, name] = /=(function\(\)\{let ([\w$]+)=\[\];return \2;)/.exec(source)
    assert.deepEqual(vm.runInNewContext(`(${block(source, name)})().length`, { process: { platform: 'linux' } }), 0, file)
  }
})

test('the Update button answers without installing anything', async () => {
  const source = [...applied('no self-update').staged.values()][0]
  const [text, response] = /async function [\w$]+\(\)\{return ([\w$]+)\.NextResponse/.exec(source)
  const answer = await vm.runInNewContext(`(${block(source, text)})()`, { [response]: { NextResponse: { json: (body, init) => ({ ...body, ...init }) } } })
  assert.equal(answer.status, 409)
})

test('writes new files, keeps the originals, and notices a file that lost its patch', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-pack-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  put('package.json', JSON.stringify({ name: '9router', version: router.version }))
  const full = new Router(router.dir)
  for (const entry of PATCHES) full.try(entry)
  for (const file of full.staged.keys()) put(file, router.original(file))
  // As pnpm does: the same file is also in its store.
  fs.linkSync(path.join(dir, 'cli.js'), path.join(dir, 'stored.js'))

  const run = () => {
    const own = new Router(dir)
    for (const entry of PATCHES) assert.equal(own.try(entry), null, entry.name)
    return own
  }
  assert.equal(run().write().length, full.staged.size)
  assert.equal(fs.readFileSync(path.join(dir, 'stored.js'), 'utf8'), router.original('cli.js'))
  assert.deepEqual(run().pending(), [])
  put('cli.js', router.original('cli.js'))
  assert.deepEqual(run().write(), ['cli.js'])

  const moved = new Router(dir)
  fs.writeFileSync(path.join(moved.pristine, 'cli.js'), 'reshaped')
  assert.match(moved.try(patch('kills no other process')), /found 0, expected 1/)
})
