/**
 * Matcher for the OpenAI-transport request transform — step 7 of `scripts/patch-9router.js`, kept
 * here so `pnpm run test:patch` can pin the shape it rewrites.
 *
 * Mistral's chat schema is strict: a field it does not know is not ignored, it is a `422`
 * (`extra_forbidden`, `param:"<field>"`, `code:"3051"`). 9router's Mistral transport is the plain
 * OpenAI one (`baseUrl` `https://api.mistral.ai/v1/chat/completions`), so whatever the client sent
 * is forwarded almost verbatim — `store`, `verbosity`, `user`, `safety_identifier` and
 * `reasoning_effort` included — and the whole request fails with
 * `422: {"message":"store: Extra inputs are not permitted"}`.
 *
 * The transport already carries the hook for this class of provider: `quirks.dropClientMetadata`
 * deletes `client_metadata` before dispatch. This adds a per-provider list of top-level fields to
 * delete the same way, so a client that speaks OpenAI to 9router does not have to know which
 * fields a given provider refuses.
 *
 * The list is written down here, not read out of the bundle, because the bundle does not declare
 * it: it is what Mistral's schema rejects, established against the live API one field at a time —
 * each answers `422 … Extra inputs are not permitted` on its own and 200 once dropped. That is the
 * whole test; a field Mistral accepts or ignores stays, and the two failures that are *not* about
 * the schema (`top_k`, `logprobs`: "not enabled for this model", 400) are left to the client.
 *
 * `thinking` and `reasoning_effort` are the provider's own does-not-apply: 9router's deepseek shim
 * turns a reasoning effort into a `thinking` object (and back into `reasoning_effort`) before the
 * transport ever sees the body, and Mistral refuses both. Dropping them is what makes
 * `mistral/deepseek-v4-1-flash-1017` answer when the caller asks for an effort at all.
 *
 * `seed` is dropped rather than renamed: Mistral spells it `random_seed`, and inventing that
 * translation belongs upstream, not in a postinstall rewrite. A client that wants a reproducible
 * request on Mistral should send `random_seed` itself — it passes through untouched.
 *
 * The body is copied before anything is deleted, so the caller's object is never mutated; the
 * shipped `delete e.client_metadata` does not bother, which is why this one does.
 */

/** Top-level OpenAI fields each provider refuses, by provider id as the bundle names it. */
export const DROPPED_REQUEST_FIELDS = {
  mistral: [
    // OpenAI-only fields.
    'store',
    'verbosity',
    'user',
    'safety_identifier',
    // 9router's own reasoning shim, and the OpenAI name for it.
    'reasoning_effort',
    'thinking',
    // OpenAI spellings Mistral does not have.
    'seed',
    'web_search_options',
  ],
}

/**
 * The dispatch transform, with the two identifiers it binds captured.
 *
 * `void 0!==e.stream_options&&!0!==e.stream&&(e===b&&(e={...e}),delete e.stream_options),
 *  this.config.quirks?.dropClientMetadata&&delete e.client_metadata,`
 *
 * Group 1 is the outgoing body, group 2 the body it was derived from — the names the rewrite has to
 * reuse to copy-on-write. Anything that reshapes this is reported, never guessed at.
 */
const TRANSFORM_RE = /void 0!==(\w+)\.stream_options&&!0!==\1\.stream&&\(\1===(\w+)&&\(\1=\{\.\.\.\1\}\),delete \1\.stream_options\),this\.config\.quirks\?\.dropClientMetadata&&delete \1\.client_metadata,/

/** The insertion, built from the provider's own identifier and field list. */
export function dropFieldsSnippet(bodyVar, sourceVar, providers = DROPPED_REQUEST_FIELDS) {
  return Object.entries(providers)
    .map(([provider, fields]) => `${JSON.stringify(provider)}===this.provider&&(${bodyVar}===${sourceVar}&&(${bodyVar}={...${bodyVar}}),${JSON.stringify(fields)}.forEach(f=>delete ${bodyVar}[f])),`)
    .join('')
}

/**
 * Adds the per-provider field drops to the transport in `source`.
 *
 * Returns `{ source, changed, missing }`; `missing` names the anchor that moved — a release that
 * reshapes the transform is reported rather than half-patched, and a transform that already carries
 * the drops (this patch, or upstream growing its own) reads as `applied`.
 */
export function patchRequestFieldDrops(source, providers = DROPPED_REQUEST_FIELDS) {
  const match = TRANSFORM_RE.exec(source)
  if (match === null)
    return { source, changed: false, missing: ['the OpenAI transport transform'] }

  const snippet = dropFieldsSnippet(match[1], match[2], providers)
  if (snippet.length === 0)
    return { source, changed: false, missing: ['no provider declares a dropped request field'] }

  if (source.includes(snippet))
    return { source, changed: false, missing: [], applied: true }

  const out = source.replace(match[0], `${match[0]}${snippet}`)
  if (!out.includes(snippet))
    return { source, changed: false, missing: ['the request-field drops did not apply cleanly'] }

  return { source: out, changed: true, missing: [], snippet, bodyVar: match[1], sourceVar: match[2] }
}
