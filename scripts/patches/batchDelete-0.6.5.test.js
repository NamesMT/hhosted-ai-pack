import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { patchBatchDelete, patchProviderRoute, resolveDbModuleId } from './batchDelete.js'
import { balancedEnd } from './providerPage.js'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
const route = fs.readFileSync(path.join(FIXTURES, 'providersRoute-0.6.5.js'), 'utf8')
const chunk = fs.readFileSync(path.join(FIXTURES, 'chunks5886-0.6.5.js'), 'utf8')
const page = fs.readFileSync(path.join(FIXTURES, 'providerPage-0.6.5.js'), 'utf8')
const db = resolveDbModuleId(route, [chunk])
const patched = patchProviderRoute(route, { dbModuleId: db.id })

function extractFunction(source, signature) {
  const start = source.indexOf(signature)
  assert.notEqual(start, -1, signature)
  const open = source.indexOf('{', start)
  const end = balancedEnd(source, open)
  assert.ok(end > open, signature)
  return source.slice(start, end)
}

test('0.6.5 route keeps the store first and injects through the later NextResponse binding', () => {
  assert.equal(db.id, '5684')
  assert.deepEqual(patched.missing, [])
  assert.equal(patched.changed, true)
  const routeBody = route.slice(route.indexOf('c.d(b,{GET:'))
  const firstRequire = /var ([\w$]+)=c\((\d+)\)/.exec(routeBody)
  const nextVar = /([\w$]+)\.NextResponse\.json/.exec(routeBody)[1]
  assert.equal(firstRequire[2], '5781', 'the first require is the store')
  assert.notEqual(firstRequire[1], nextVar)
  assert.ok(routeBody.includes(`${nextVar}=c(23211)`), 'NextResponse is a later require')
  assert.ok(patched.source.includes(`var hhDb=c(${db.id}),${firstRequire[0].slice(4)}`))
  assert.ok(patched.source.includes(`${nextVar}.NextResponse.json`))
  assert.doesNotThrow(() => new Function(patched.source))
})

test('0.6.5 injected DELETE executes with the store-first route bindings', async () => {
  const routeBody = route.slice(route.indexOf('c.d(b,{GET:'))
  const nextVar = /([\w$]+)\.NextResponse\.json/.exec(routeBody)[1]
  const handlers = [
    extractFunction(patched.source, 'async function hhDeleteMany(req){'),
    extractFunction(patched.source, 'function hhRenumber(db,provider){'),
  ].join('\n')
  const rows = [
    { id: 'a', provider: 'p', priority: 1, updatedAt: 1 },
    { id: 'b', provider: 'p', priority: 2, updatedAt: 2 },
    { id: 'c', provider: 'p', priority: 3, updatedAt: 3 },
  ]
  let transactions = 0
  const database = {
    transaction(callback) { transactions++; callback() },
    get(sql, args) { return rows.find(row => row.id === args[0]) },
    all(sql, args) { return rows.filter(row => row.provider === args[0]).map(row => ({ ...row })) },
    run(sql, args) {
      if (sql.startsWith('DELETE')) {
        const index = rows.findIndex(row => row.id === args[0])
        if (index >= 0) rows.splice(index, 1)
        return
      }
      if (sql.startsWith('UPDATE')) {
        const row = rows.find(entry => entry.id === args[1])
        if (row) row.priority = args[0]
        return
      }
      throw new Error(`unexpected SQL: ${sql}`)
    },
  }
  const nextModule = { NextResponse: { json: (body, options) => ({ body, options }) } }
  const factory = new Function('hhDb', nextVar, `${handlers}\nreturn hhDeleteMany`)
  const handler = factory({ c: async () => database }, nextModule)
  const response = await handler({ json: async () => ({ ids: ['b', 'missing'] }) })

  assert.deepEqual(response.body, { deletedIds: ['b'], deleted: 1, missing: 1, total: 2 })
  assert.equal(transactions, 1)
  assert.deepEqual(rows.map(row => ({ id: row.id, priority: row.priority })), [
    { id: 'a', priority: 1 },
    { id: 'c', priority: 2 },
  ])
})

test('0.6.5 batch client rewires once and remains parseable', () => {
  const patchedPage = patchBatchDelete(page, balancedEnd)
  assert.deepEqual(patchedPage.missing, [])
  assert.equal(patchedPage.changed, true)
  assert.ok(patchedPage.source.includes('fetch("/api/providers",{method:"DELETE"'))
  assert.doesNotThrow(() => new Function(patchedPage.source))
  const twice = patchBatchDelete(patchedPage.source, balancedEnd)
  assert.equal(twice.changed, false)
  assert.equal(twice.source, patchedPage.source)
})