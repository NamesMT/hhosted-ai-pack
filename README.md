<div align="center">

# 🧠 hhosted-ai-pack

**A self-contained home AI pack: [OmniRoute](https://github.com/diegosouzapw/OmniRoute) and [9router](https://github.com/decolua/9router) as gateways, [dsh](https://www.npmjs.com/package/@deepseek-ai/dsh) as the agent harness, all kept alive by [home-hosted](https://github.com/NamesMT/home-hosted).**

Three servers, one workspace, one panel on <http://127.0.0.1:4399>.

</div>

---

```bash
pnpm install    # installs the pack, then patches 9router
pnpm run up     # panel + all three servers, detached
```

| | |
| --- | --- |
| **OmniRoute** · `:4367` | one OpenAI-compatible endpoint in front of hundreds of providers, with quota-aware auto-fallback |
| **9router** · `:4397` | a second OpenAI-compatible gateway, for the providers you hold keys for |
| **dsh** · `:4374` | the harness web UI — sessions, skills and storages live in this repo |
| **home-hosted** · `:4399` | the panel that starts them, restarts them when they die, streams their logs |

**Fact**: the ports are partially derived from numpad keys: `43*67*` is *or*, `4*374*` is *dsh*.

`pnpm run status` shows where everything is, `pnpm run down` stops the lot, and `pnpm run start <id>` /
`pnpm run stop <id>` move one server on its own.

> [!NOTE]
> A new home gets a **random first-run password**, printed by `pnpm run up` and shown by `status`
> until you change it (the shared `hh` of 0.11 and earlier is gone). Change it under
> **Global settings → Authentication**.
> Both gateways bind to `lan`: OmniRoute's `/v1` answers `401` without a key and its dashboard is
> login-gated, but set an admin password and an API key before trusting the network you are on.

**Self-contained by design** — every path is `{projectDir}`-relative, so panel state (`state/`), the
gateways (`data/.omniroute`, `data/.9router`) and the harness (`data/.dsh`) all live here. Nothing
lands in `~/.omniroute`, `~/.9router`, `~/.dsh` or any other global directory. The repo *is* the
setup: copy it, back it up, delete it whole.

---

## 🚀 First run

1. `pnpm install`, then `pnpm run up` — it prints the first-run password; `pnpm run status` shows it
   again until you replace it. Sign in at <http://127.0.0.1:4399>.
2. **Global settings → Authentication**: set a real password, and generate an API token if scripts or agents
   should drive the panel. A token is not a session: clearing the password, switching auth off and
   restoring an archive that carries `global:secrets` need a signed-in session and answer
   `403 SESSION_REQUIRED` to a token. The CLI equivalents (`set-password --clear`, `backup restore`)
   run on the machine and need neither. (0.15 turns this pair into accounts — an `id` plus a secret,
   signed in to the panel and sent to the API alike — but this pack is on 0.13.1, where the password
   and the token are still two things.)
3. Add provider keys at <http://127.0.0.1:4367> (OmniRoute) and <http://127.0.0.1:4397> (9router).
4. dsh's token URL, from its log:

   ```bash
   grep -oE 'http://127\.0\.0\.1:4374/\?token=[A-Za-z0-9_-]+' state/.hh/default/.logs/dsh.log | tail -1
   ```

`autostart` brings all three back with the panel.

---

## 🗂 State, one workspace per setup

home-hosted 0.7 split its state into **workspaces** (0.13 reads exactly this layout, and refuses a
pre-0.7 one rather than relocating it): a workspace owns its servers, settings, secrets, logs and
nanny state, while the listener, auth, TLS, backups and the installed UI stay global.

```text
state/.hh/                  # global — settings.json, workspaces.json, .control-secrets.json, .ui/, run.json
state/.hh/default/          # the workspace this pack uses
    servers.config.json     #   the three entries below
    settings.json           #   server defaults, logs, notifications, DDNS
```

Only the definitions are committed (`settings.json`, `workspaces.json`, and each
`<workspace>/servers.config.json`/`settings.json`); secrets, logs, TLS keys, backups and `run.json`
stay out.

```bash
pnpm run migrate --dry-run   # print what would change, write nothing
pnpm run migrate             # apply — a .bak sits beside each file it actually rewrites
```

Each file carries the release that wrote it (`meta.writtenBy`) and its shape (`meta.schema`), and a
schema-bumping release refuses to start until `migrate` has lifted them — silently running defaults
that differ from the file is worse than stopping. Schema 2 folds the old
`notifications.{telegram,webhooks}` pair into one `destinations` list; this pack sets none, so on a
schema-1 file the step is a stamp rewrite. 0.11 through 0.13.1 raise no new schema — the only thing
`migrate` does here is re-stamp `meta.writtenBy`, and it writes no `.bak` for that. `--dry-run` reports
a stamp-only change on its own line (`stamping …`) and still writes nothing, so "nothing was written"
means "nothing was written", not "nothing would have been".

0.12 and 0.13 change nothing this pack has to act on: no entry appends a query parameter (0.12 refuses
an undeclared one), the listener binds `local` and the panel is reached at `127.0.0.1` rather than a
public name (0.12 refuses an undeclared `Host`), nothing here drives the API with a token, and no
script calls `backup` without `--confirm` (0.13 refuses to take one unattended without it).

> [!NOTE]
> **Why every script passes `--project .`** — `{projectDir}` resolves from `HHOSTED_PROJECT` before it
> falls back to the current directory, and a panel exports that variable to the servers it supervises.
> Run `pnpm run up` from a shell that lives under such a panel and the gateways' `dataEnvs`
> (`{projectDir}/data/.9router`) point at *that* project instead, quietly starting a second copy with
> an empty database. Pinning `--project .` in `package.json` makes the repo the answer, whoever
> launches it.

---

## 🔌 The three entries

`state/.hh/default/servers.config.json` is the whole setup:

| entry | port | bind | data directory |
| --- | --- | --- | --- |
| `omniroute` | 4367 | lan | `data/.omniroute` · `DATA_DIR` |
| `9router` | 4397 | lan | `data/.9router` · `DATA_DIR` |
| `dsh` | 4374 | local | `data/.dsh` · `DSH_HOME` |

- **`dataEnvs`** declares a data directory once: it is exported to the process *and* picked up by
  **Backups**.
- **`stop`** covers the process each CLI re-launches detached — `killGroup` for the tree,
  `killPortHolders` for a listener that outlives it. Both gateways serve through a child that holds
  the port, so that child is the real target.
- **OmniRoute needs `OMNIROUTE_SERVER_HOST` from `{host}`**: it binds `0.0.0.0` otherwise, whatever
  the policy says. `serve --no-open --log` keeps it in the foreground and feeds its log to the panel.
- **`onPortConflict: "follow"`** — the dsh market plugin restarts the harness by spawning a new
  detached process. Instead of blocking on the port that process holds, the panel adopts it
  (`detached` in the UI) and starts its own again when it exits; `"reclaim"` stops the successor and
  starts a supervised one instead.
  [SERVERS.md → when a program restarts itself](https://github.com/NamesMT/home-hosted/blob/main/SERVERS.md#when-a-program-restarts-itself)

Every other field, placeholder and policy: [SERVERS.md](https://github.com/NamesMT/home-hosted/blob/main/SERVERS.md).

---

## 🩹 Why `postinstall` patches 9router

`scripts/patch-9router.js` rewrites these in 9router's bundled chunks, idempotently:

- **Capability aliases** — a model id that only differs from a known one still inherits its
  capabilities (`deepseek-v4p1-flash` ← `deepseek-v4.1-flash`). Only objects carrying `vision:` are
  cloned, so pricing tables and provider model lists are untouched.
- **`vision` for the deepseek ids** — the `*deepseek-v4*` glob entry carries `reasoning` without
  `vision`, so both ids report `vision: false` and refuse image input; a vision-carrying pattern is
  inserted ahead of the generic one. 0.5.104 added a `*deepseek-v4.*` pattern that already carries
  `vision`, so the alias resolves through it and this step is only needed for the dotted form.
- **Account-scoped `4xx`** — 0.5.81 gated fallback on "any `4xx` that matched no rule", so a provider
  holding several keys stopped falling back as soon as one key answered a `412` (Fireworks: *account is
  suspended*). The gate is rewritten to the request-scoped allowlist, as upstream
  [#4378](https://github.com/decolua/9router/pull/4378) does. 0.5.112 added a `requestScoped:!0` flag
  to the same decision object — the combo runner reads it as "try the next model", so the rewrite
  carries it over while still restoring account rotation.
- **New keys land last** — the Add API Key modal hardcodes `priority: 1` for both single and bulk
  adds, and the pool is served in ascending priority, so a fresh key was tried *before* the working
  ones. The next free priority (`MAX(priority) + 1`) is derived inside the modal instead.
- **Select Errors** — a toolbar button that selects every connection whose last test failed
  (`testStatus: "error"`), so a broken batch is one click to delete or re-test.
- **Test Connections Async** — the shipped runner (labelled `Test One-by-One` since the 0.6 rebuild)
  walks the pool one key at a time with a 1s sleep; this adds a second button that tests 10 at a
  time, with the same progress banner and Stop.
- **Batch delete** — "Delete Selected" `await`ed one `DELETE /api/providers/:id` per key, and each of
  those is a round trip plus a `deleteProviderConnection` that renumbers the provider's whole pool in
  its own transaction: O(n) network and O(n²) row writes. A `DELETE /api/providers` taking `{ ids }`
  now deletes the set in one transaction and renumbers each touched provider once — 57 keys went from
  ~390 ms to ~50 ms. Nothing requires contiguous priorities (every reader sorts the number), so one
  renumber per provider is enough to keep the `#n` labels tidy.
  The handler needs the store's own DB handle, so the injected `require` has to name a module the
  bundle actually defines — and that id is **derived**, never pinned. It used to be hardcoded to
  `36366`, which is what 0.5.104 happened to number the accessor. 0.5.112 renumbered it to `5684`, and
  from that release on the route required a module that does not exist: webpack resolved it to
  `undefined` and the *whole* module threw on load, so **`GET /api/providers` answered 500**, not just
  the new `DELETE`. `resolveDbModuleId` now finds the accessor by its shape (it memoises the SQLite
  adapter on `global._dbAdapter` and exports it as `c`), and `check:patch` fails if the id a patched
  route carries is not defined in this build.
- **Reasoning injection into providers that reject it** — 9router rewrites a request in two passes.
  The **drop** pass removes `reasoning_content` from every assistant message for providers that
  refuse it; Mistral, Groq and Cerebras all declare exactly that rule in `dropMessageFields`. The
  **inject** pass runs *afterwards* and re-adds `reasoning_content: " "` to any assistant message
  that lacks one, whenever the **model name** matches `/deepseek/i` — whichever provider serves it.
  So `mistral/deepseek-v4-1-flash-1017` has the field removed and then put straight back, and Mistral
  answers `422 extra_forbidden loc:["body","messages",N,"assistant","reasoning_content"]`. Turn one is
  a single user message, so there is no assistant message to poison and it always answers 200 — the
  breakage only shows from the second turn, which is why a one-message smoke test says nothing.
  The injector is guarded to return the body untouched for any provider whose own rule drops the
  field. The provider list is **read out of the bundle's drop table**, so a release that adds or
  removes one keeps working instead of guarding a stale set — the same reason the DB module id is
  derived rather than pinned. Real DeepSeek is unaffected: its provider declares `reasoningInject`
  and no drop rule, so it still receives the field it wants.
- **OpenAI fields Mistral refuses** — Mistral's chat schema is strict: a key it does not know is a
  `422 … Extra inputs are not permitted`, not an ignored one, so a single `store` from an
  OpenAI-speaking client failed the whole request before it reached the model. 9router sends Mistral
  the plain OpenAI body, so `store`, `verbosity`, `user`, `safety_identifier`, `seed` and
  `web_search_options` are dropped at the transport, beside the `client_metadata` drop it already
  had — and so are `reasoning_effort` and `thinking`, which are 9router's own reasoning shim: it
  turns an effort into a `thinking` object for any `/deepseek/i` model, whichever provider serves it,
  and Mistral refuses that too. The list is what the live API rejects, one field at a time; what
  Mistral does accept (`metadata`, `prompt_cache_key`, `service_tier`, `random_seed`,
  `response_format`, `max_completion_tokens`, `parallel_tool_calls`, …) passes through untouched.
  `top_k` and `logprobs` answer `400 … not enabled for this model` — that is about the model, not
  the schema, so it is left to the client.
- **Process safety** from [9router#4294](https://github.com/decolua/9router/pull/4294)
  ([#4295](https://github.com/decolua/9router/issues/4295)): `killProcessOnPort()` killed the first
  pid `lsof` returned — clients included — and the panel health-checks that port, so restarting the
  router took the panel down with it. The sweep's "is this one of ours?" test also matched the *panel*
  itself, so it is anchored to a real `9router` package path now.

`pnpm run patch:9router` re-applies them by hand, `pnpm run check:patch` fails if one is missing, and
`pnpm run test:patch` covers the matchers. `check:patch` treats an *unreadable* gate as a failure, not
a pass: a shape it cannot match is reported by file, so a release that reshapes the bundle cannot
leave a patch silently unapplied.

> [!NOTE]
> `9router` is pinned to an exact `0.6.2`: the patches are written against this build, and the
> fixtures in `scripts/patches/fixtures/` are its pristine chunks (the detail page, the providers
> route, the store chunk they reach, and the chunk carrying the reasoning injector). Every release
> re-minifies the dashboard chunks and renames their locals, so the matchers read the identifiers
> they need out of a shape-based match (`priority:1,proxyPoolId:`, the one-by-one runner's `queued`
> seed) instead of quoting them — which is also why the client chunk and its server-rendered twin are
> both patched, where 0.5.95 only got the client.
>
> 0.6.2's provider screens are the rebuilt ones — the 0.6.1 restyle, the prefilled `<provider> <n>`
> names, the per-key spend and token limits — and the shipped test button reads `Test One-by-One`
> there. That label is the one anchor this release moved, and it is also what tells the 0.6.2 fixture
> from the 0.5.119 one, since the page component kept its module number. The providers route
> reshuffled its chunk group (`866, 6070, 869` gave way to `8045, 6118, 1329`) while the store's
> accessor module stayed `5684` — which is the point of deriving that id rather than pinning it.
>
> **A module id is never one of those identifiers.** A pinned number is indistinguishable from a
> correct one until the release that renumbers it, and the failure is not a missing feature: the route
> stops loading, so every endpoint it serves breaks. When a matcher needs a module id, derive it
> (`resolveDbModuleId`) or refuse to patch.
>
> The `4xx` fix is upstream as [#4378](https://github.com/decolua/9router/pull/4378) — still open, so
> the patch and the pin stay until a release carries it.

---

## 🔌 dsh 0.2 gates profile plugins

dsh 0.2 preflights every profile bundle against its own version and **disables** one whose
`@deepseek-ai/dsh*` peer range rejects the runtime — logging `dsh: skipping profile bundle "<name>"`
and carrying on without it. A `dshmarket` at `1.65.1` failed that gate (its `@deepseek-ai/dsh-settings`
peer stopped at `^0.1.2-alpha.2`), so the market plugin vanished from the UI. The gate admits
prereleases, so the `1.66.4`+ ranges (`^0.2.0-rc.1`) already cover this runtime; the profile now pins
`^1.73.7`, which names `^0.2.1-rc.1` explicitly. Install the plugin, not the entry — a fresh clone's
`profiles/web` has no `dshmarket` dependency at all (`data/` is gitignored), so `update` is a silent
no-op there and only `add` does anything:

```bash
DSH_HOME="$PWD/data/.dsh" dsh plugin --profile web add dshmarket
```

(`update dshmarket` is the right command only on a profile that already depends on it.)

The `dsh` entry needs no change for 0.2: `web`, `--port`, `--host`, `--no-open` and a repeatable
`--trusted-host` are unchanged, and `sessions/`, `storages/` and `profiles/` are read as-is. `--host`
now rejects wildcards, which is why this entry binds `local`.

---

## ⚙️ Requirements

Node 24 or newer and pnpm. `home-hosted` comes from npm, so a plain clone runs:

```bash
pnpm install && pnpm run up
```
