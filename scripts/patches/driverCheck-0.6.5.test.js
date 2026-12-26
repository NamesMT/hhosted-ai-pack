import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { patchReasoningInject, reasoningDroppers } from './reasoningInject.js'

const PATCHES_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(PATCHES_DIR, '../..')
const ROUTER = path.join(ROOT, 'node_modules', '9router')
const PACKAGE = path.join(ROUTER, 'package.json')
const pkg = fs.existsSync(PACKAGE) ? JSON.parse(fs.readFileSync(PACKAGE, 'utf8')) : null
const CAN_RUN = pkg?.version === '0.6.5' && fs.existsSync(path.join(ROUTER, 'app', '.next-cli-build'))

test('driver --check rejects pristine, mixed, and moved-marker transport copies', {
  skip: CAN_RUN ? false : 'requires the installed 9router 0.6.5 bundle',
}, (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hh-driver-check-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))

  const script = path.join(temp, 'scripts', 'patch-9router.js')
  const router = path.join(temp, 'node_modules', '9router')
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(temp, 'scripts'), { recursive: true, dereference: true })
  fs.mkdirSync(path.dirname(router), { recursive: true })
  fs.cpSync(ROUTER, router, { recursive: true, dereference: true })

  const installedReal = fs.realpathSync(ROUTER)
  const copiedReal = fs.realpathSync(router)
  const tempReal = fs.realpathSync(temp)
  assert.equal(fs.lstatSync(router).isSymbolicLink(), false, 'temp router must not be a symlink')
  assert.notEqual(copiedReal, installedReal, 'temp router must not point at the installed package')
  assert.ok(copiedReal.startsWith(`${tempReal}${path.sep}`), 'temp router must stay inside the temp directory')

  const chunk = id => path.join(router, 'app', '.next-cli-build', 'server', 'chunks', `${id}.js`)
  const fixture = id => fs.readFileSync(
    path.join(PATCHES_DIR, 'fixtures', `transport${id}-0.6.5.js`), 'utf8',
  )
  const baseline5330 = fs.readFileSync(chunk('5330'), 'utf8')
  const baseline6492 = fs.readFileSync(chunk('6492'), 'utf8')

  const run = (args = []) => {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: temp, encoding: 'utf8' })
    assert.equal(result.error, undefined)
    return result
  }
  const output = result => result.stdout + result.stderr

  const expectGreen = () => {
    const result = run(['--check'])
    assert.equal(result.status, 0, output(result))
    assert.match(result.stdout, /\[patch:9router\] ok/)
  }

  const expectFailure = (reasoning, fields) => {
    const result = run(['--check'])
    assert.equal(result.status, 1, output(result))
    assert.deepEqual(result.stderr.trim().split(/\r?\n/), [
      `[patch:9router] reasoning inject: guarded in ${reasoning} of 2 injector copies`,
      `[patch:9router] request fields: dropped in ${fields} of 2 transport copies`,
      '[patch:9router] run `pnpm run postinstall` to apply',
    ])
  }

  const apply = () => {
    const result = run()
    assert.equal(result.status, 0, output(result))
    expectGreen()
  }

  const restoreBaseline = () => {
    fs.writeFileSync(chunk('5330'), baseline5330)
    fs.writeFileSync(chunk('6492'), baseline6492)
    expectGreen()
  }

  // Every other patch is present in the installed baseline. Only these two transports are
  // replaced, so the exact diagnostics isolate the driver's check-only accounting.
  expectGreen()
  fs.writeFileSync(chunk('5330'), fixture('5330'))
  fs.writeFileSync(chunk('6492'), fixture('6492'))
  expectFailure(0, 0)
  apply()
  restoreBaseline()

  // Identical minified bindings in one file defeat per-file and whole-source applied checks.
  fs.writeFileSync(chunk('5330'), `${baseline5330}\n${fixture('6492')}`)
  fs.writeFileSync(chunk('6492'), '/* no second file target in this regression */\n')
  expectFailure(1, 1)
  apply()
  restoreBaseline()

  // Moving the exact injected value must not make a marker-only file disappear from the driver.
  const movedReasoning = baseline6492.replaceAll('reasoning_content:" "', 'reasoning_content:"  "')
  assert.notEqual(movedReasoning, baseline6492)
  fs.writeFileSync(chunk('6492'), movedReasoning)
  const reasoningResult = run(['--check'])
  assert.equal(reasoningResult.status, 1, output(reasoningResult))
  assert.match(reasoningResult.stderr, /reasoning inject:[\s\S]*6492\.js \(the reasoning injector signature\)/)
  assert.doesNotMatch(reasoningResult.stderr, /request fields:/)
  restoreBaseline()

  // Keep reasoning patched but remove the request drop and move its old quirk name. The modern
  // body marker must keep this file visible, and check-only must count the new drop as pending.
  const pristine6492 = fixture('6492')
  const reasoningOnly = patchReasoningInject(pristine6492, reasoningDroppers(pristine6492))
  assert.deepEqual(reasoningOnly.missing, [])
  assert.equal(reasoningOnly.changed, true)
  const movedRequest = reasoningOnly.source.replaceAll('dropClientMetadata', 'clientMetadataPolicy')
  assert.notEqual(movedRequest, reasoningOnly.source)
  fs.writeFileSync(chunk('6492'), movedRequest)
  const requestResult = run(['--check'])
  assert.equal(requestResult.status, 1, output(requestResult))
  assert.match(requestResult.stderr, /request fields: dropped in 1 of 2 transport copies/)
  assert.doesNotMatch(requestResult.stderr, /reasoning inject:/)
  apply()

  const before5330 = fs.readFileSync(chunk('5330'), 'utf8')
  const before6492 = fs.readFileSync(chunk('6492'), 'utf8')
  const second = run()
  assert.equal(second.status, 0, output(second))
  assert.match(second.stdout, /reasoning inject: 0 copies guarded/)
  assert.match(second.stdout, /request fields: 0 transport copies dropping/)
  assert.equal(fs.readFileSync(chunk('5330'), 'utf8'), before5330)
  assert.equal(fs.readFileSync(chunk('6492'), 'utf8'), before6492)
  expectGreen()
})
