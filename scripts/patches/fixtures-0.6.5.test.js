import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures')
// Sources are package-relative paths in https://registry.npmjs.org/9router/-/9router-0.6.5.tgz
const SOURCES = {
  'providerPage-0.6.5.js': {
    path: 'app/.next-cli-build/static/chunks/app/(dashboard)/dashboard/providers/[id]/page-42ae273ab591d842.js',
    sha256: '1057fcd90256212ec520840f290810b443c0403d8417da6ba12cf71ce006df85',
  },
  'providersRoute-0.6.5.js': {
    path: 'app/.next-cli-build/server/app/api/providers/route.js',
    sha256: 'd03c7e4e7aa6902bda4b8c1452710c645a8355cc95ea3f2c56c85b73fcaceb8a',
  },
  'chunks5886-0.6.5.js': {
    path: 'app/.next-cli-build/server/chunks/5886.js',
    sha256: 'd71e730e350f71583541df07641e44ce05dc136d932291b1097cb46d8a2c09bf',
  },
  'transport5330-0.6.5.js': {
    path: 'app/.next-cli-build/server/chunks/5330.js',
    sha256: 'd0b5a089b91bc4eb7f46739763706d27c946fb8d2ea6e95f31f0e0cd5ffbf759',
  },
  'transport6492-0.6.5.js': {
    path: 'app/.next-cli-build/server/chunks/6492.js',
    sha256: '8cbdaa96a2060600020acbe63d7b7aaae83cd20deb3da57ab0be3f00f70cfb6c',
  },
}

test('0.6.5 fixtures are byte-identical to the pristine npm tarball', () => {
  for (const [fixture, source] of Object.entries(SOURCES)) {
    const bytes = fs.readFileSync(path.join(FIXTURES, fixture))
    const digest = createHash('sha256').update(bytes).digest('hex')
    assert.equal(digest, source.sha256, `${fixture} from ${source.path}`)
  }
})