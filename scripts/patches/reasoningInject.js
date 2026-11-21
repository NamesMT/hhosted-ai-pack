/**
 * Matcher for 9router's reasoning-injection pass — step 6 of `scripts/patch-9router.js`, kept here so
 * `pnpm run test:patch` can pin the shape it rewrites.
 *
 * The bug: 9router rewrites a request in two passes. The **drop** pass (`dropMessageFields`) runs
 * first and removes `reasoning_content` from every assistant message for providers that reject it —
 * Mistral, Groq and Cerebras all declare exactly that rule. The **inject** pass runs *after* it and
 * re-adds `reasoning_content: " "` to any assistant message that lacks one, whenever the *model name*
 * matches `/deepseek/i` — regardless of which provider serves that model.
 *
 * So `mistral/deepseek-v4-1-flash-1017` gets the field dropped and then put straight back, and
 * Mistral answers `422 extra_forbidden loc:["body","messages",N,"assistant","reasoning_content"]`.
 * Turn one is a single user message, so it never has an assistant message to poison and always
 * answers 200 — which is why the breakage only shows from the second turn on.
 *
 * The fix: a provider that explicitly declares `reasoning_content` in `dropMessageFields` must not
 * have it injected back. The provider list is **read out of the bundle's own drop table**, not
 * written down here, so a release that adds or removes one keeps working instead of silently
 * guarding the wrong set.
 */

/** The two things that identify the injector rather than some other `function x({provider,model,body})`. */
const INJECTOR_MARKER = 'reasoningInject'
const INJECTED_VALUE = 'reasoning_content:" "'

/**
 * The injector's signature. Every identifier is captured, never quoted: a release renames them.
 *
 * Matched as `function <name>({provider:<p>,model:<m>,body:<b>}){` — the destructured parameter list
 * is the shape, and `.` in the body is what the guard has to hand back untouched.
 */
const INJECTOR_RE = /function ([\w$]+)\(\{provider:([\w$]+),model:([\w$]+),body:([\w$]+)\}\)\{/

/**
 * One `{provider:"x",dropMessageFields:[…"reasoning_content"…]}` entry of the drop table.
 *
 * `[^{}]*` between the provider and the field list keeps this from spanning into a neighbouring
 * entry when a release reorders the keys.
 */
const DROPPER_RE = /\{provider:"([\w.-]+)"[^{}]*?dropMessageFields:\s*\[[^\]]*?"reasoning_content"/g

/**
 * Providers whose own drop rule covers `reasoning_content`, read out of `source`.
 *
 * Returns the ids in bundle order, de-duplicated.
 */
export function reasoningDroppers(source) {
  const ids = []
  for (const match of source.matchAll(DROPPER_RE)) {
    if (!ids.includes(match[1]))
      ids.push(match[1])
  }
  return ids
}

/** The guard for a set of provider ids, using the injector's own `provider` identifier. */
function guardFor(providerVar, providers) {
  const literals = providers.map(id => JSON.stringify(id)).join(',')
  // One id needs no array: `if("mistral"===a)return c;` is what the shape reads as, and keeping it
  // short matters because this is spliced into minified code.
  const test = providers.length === 1
    ? `${JSON.stringify(providers[0])}===${providerVar}`
    : `[${literals}].includes(${providerVar})`
  return `if(${test})return ${'BODY'};`
}

/**
 * Adds the guard to the injector in `source`.
 *
 * `providers` is the dropper set from `reasoningDroppers`. Returns `{ source, changed, missing }`,
 * where `missing` names the anchor that moved — a release that reshapes the injector is reported,
 * never half-patched.
 */
export function patchReasoningInject(source, providers) {
  // Not every chunk carries the injector; a caller passes all of them.
  if (!source.includes(INJECTOR_MARKER) || !source.includes(INJECTED_VALUE))
    return { source, changed: false, missing: [], absent: true }

  const match = INJECTOR_RE.exec(source)
  if (match === null)
    return { source, changed: false, missing: ['the reasoning injector signature'] }

  const [, name, providerVar, , bodyVar] = match

  if (providers.length === 0)
    return { source, changed: false, missing: ['no provider declares a reasoning_content drop rule'] }

  const guard = guardFor(providerVar, providers).replace('BODY', bodyVar)

  // Already guarded on an earlier run — by this patch or by upstream growing the same fix.
  if (source.includes(guard))
    return { source, changed: false, missing: [], applied: true }

  const out = source.replace(match[0], `${match[0]}${guard}`)
  if (!out.includes(guard) || !out.includes(`function ${name}(`))
    return { source, changed: false, missing: ['the reasoning-inject guard did not apply cleanly'] }

  return { source: out, changed: true, missing: [], guard, providers }
}

/** The names this patch introduces, exported so the test can pin them. */
export const REASONING_PATCH = { injectorMarker: INJECTOR_MARKER, injectedValue: INJECTED_VALUE }
