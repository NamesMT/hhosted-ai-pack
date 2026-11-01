/**
 * Matcher for 9router's minified account-fallback gate — step 3 of
 * `scripts/patch-9router.js`, kept here so `pnpm run test:patch` can pin the shape it rewrites.
 *
 * The rewrite is anchored on the gate's shape, not on minified names. 0.5.112 added
 * `requestScoped:!0` to the request-scoped branch, and the combo runner (chunks/5308) reads that
 * flag as "try the next model in the combo", so the rewrite carries it over; account rotation
 * (chunks/238) only reads `shouldFallback`, where the flag is inert. A release whose gate is
 * already the request-scoped allowlist (or reshaped it again) matches nothing and is left alone —
 * which is why the counts are split: `applied` proves the fix is in place, `unknown` names a gate
 * this matcher cannot read, so `--check` can never mistake a miss for success.
 */

/** Statuses that describe the request itself; only these suppress account fallback. */
export const REQUEST_SCOPED_STATUSES = [400, 405, 406, 413, 414, 415, 422]

const STATUSES = REQUEST_SCOPED_STATUSES.join(',')
const ALLOWLIST = `[${STATUSES}]`
const NAME = '([A-Za-z_$][\\w$]*)'
// The request-scoped decision object; `requestScoped` arrived with 0.5.112.
const DECISION = '\\?\\{shouldFallback:!1,cooldownMs:0(?:,requestScoped:!0)?\\}'
// "Any 4xx that matched no rule" — the pre-fix gate. The exclusion list is not pinned, so a
// release that adds or drops a status there is still rewritten rather than silently skipped.
const GATE_RE = new RegExp(`${NAME}>=400&&\\1<500(?:&&(?:401|402|403|429)!==\\1)*${DECISION}`, 'g')
// Upstream's fix: a status set or inline array, through `has` or `includes`.
const FIXED_RE = new RegExp(`(?:new Set\\(\\[${STATUSES}\\]\\)|\\[${STATUSES}\\])\\.(?:includes|has)\\(${NAME}\\)${DECISION}`, 'g')
// Any other conditional decision object: the gate reshaped past recognition. The leading `?` keeps
// plain `return{shouldFallback:!1,cooldownMs:0}` early-exits (chunks/238) out of the count.
const DECISION_RE = /\?\{shouldFallback:!1,cooldownMs:0[^{}]*\}/g

const countOf = (source, re) => source.match(re)?.length ?? 0

/** Rewrites every copy of the gate in `source`. Returns `{ source, changed, count, applied, unknown }`. */
export function patchFallbackGuard(source) {
  const gates = source.match(GATE_RE)
  const applied = countOf(source, FIXED_RE)
  const unknown = Math.max(0, countOf(source, DECISION_RE) - applied - (gates?.length ?? 0))
  if (gates === null)
    return { source, changed: false, count: 0, applied, unknown }

  const rewrite = (match, name) =>
    `${ALLOWLIST}.includes(${name})?{shouldFallback:!1,cooldownMs:0${match.includes('requestScoped') ? ',requestScoped:!0' : ''}}`
  return {
    source: source.replace(GATE_RE, rewrite),
    changed: true,
    count: gates.length,
    applied: applied + gates.length,
    unknown,
  }
}
