#!/usr/bin/env node
// @ts-check
/**
 * Applies the pack's patches to the installed 9router; `--check` only says whether they are in place.
 * What each one is for: `scripts/9router/patches.js`.
 */
import process from 'node:process'
import { PATCHES } from './9router/patches.js'
import { Router } from './9router/router.js'

const router = Router.installed()
const failures = PATCHES.flatMap((patch) => {
  const reason = router.try(patch)
  return reason === null ? [] : [`${patch.name} — ${reason}`]
})
const isCheck = process.argv.includes('--check')
// All or nothing: a half-patched file must never be kept as an original.
const files = isCheck || failures.length > 0 ? router.pending() : router.write()

for (const failure of failures) console.error(`[9router] not applied: ${failure}`)
if (failures.length > 0)
  console.error(`[9router] the patches are written for the version pinned in package.json, and this is ${router.version}. If that is the one, remove node_modules and install again. Nothing was changed.`)
else if (isCheck && files.length > 0)
  console.error(`[9router] ${files.length} file(s) are not patched — run \`pnpm run postinstall\``)

if (failures.length > 0 || (isCheck && files.length > 0))
  process.exitCode = 1
else
  console.log(`[9router] ${router.version}: ${PATCHES.length} patches in place${isCheck ? '' : ` (${files.length} file(s) written)`}`)
