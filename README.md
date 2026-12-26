# Home AI pack

Run [OmniRoute](https://github.com/diegosouzapw/OmniRoute), [9router](https://github.com/decolua/9router) and [dsh](https://www.npmjs.com/package/@deepseek-ai/dsh) from one [home-hosted](https://github.com/NamesMT/home-hosted) panel. Requires Node `^24.22.3 || >=26.13.1 <27` and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm run up
```

Open [the panel](http://127.0.0.1:4399) with the first-run credentials from `pnpm run status`. Change the secret in **Global settings → Accounts**. For dsh, open its token URL from the server log for default authentication.

| Service | Port | Access | State |
| --- | ---: | --- | --- |
| home-hosted | 4399 | Local | `state/.hh` |
| OmniRoute | 4367 | LAN | `data/.omniroute` |
| 9router | 4397 | LAN | `data/.9router` |
| dsh | 4374 | Local | `data/.dsh` |

**Both gateways listen on the LAN by default.** On an untrusted network, use `pnpm run up --no-autostart` for first setup. Set both gateways to **Local** before starting them. Configure dashboard credentials and API keys before sharing access.

## Everyday commands

```sh
pnpm start                    # foreground, instead of detached up
pnpm run status
pnpm run restart              # whole panel
pnpm run down
pnpm run cli start dsh        # one server
pnpm run cli stop dsh
pnpm run cli logs 9router
pnpm run cli backup create
```

`pnpm run cli` uses the installed [CLI](https://github.com/NamesMT/home-hosted/blob/main/docs/CLI.md) with this checkout as the project and `./state` as its home. Server definitions live in [servers.config.json](state/.hh/default/servers.config.json). Keep credentials out of tracked settings. The panel includes each server's data directory in backups through `dataEnvs`.

## Run alongside a global panel

Each home gets its own service. The default home uses `home-hosted`. This checkout gets `home-hosted-<8 hex>` based on its home path. Give each panel and server a free port, especially when cloning this pack twice.

```sh
pnpm run cli service install --print   # preview only
pnpm run down                          # stop a manually started panel
pnpm run cli service install
pnpm run cli service status
```

Services installed with home-hosted 0.23.1 or later follow this checkout’s dependency link on each start. Run `pnpm install --frozen-lockfile` after pulling updates.

**Upgrading an older service?** Run `pnpm run cli service uninstall` and `pnpm run cli service install` once after updating. If you move the checkout, uninstall the service before moving and install it again at the new location.

## 9router maintenance

The pack pins 9router because it patches bundled JavaScript. Install applies and verifies the changes. Run `pnpm test` to check the regression fixtures and the installed build. Use `pnpm run postinstall` to reapply the patches.

- **Providers** — append new keys, select failed connections, test ten at a time and batch-delete selected keys.
- **Requests** — handle DeepSeek vision aliases, rotate keys on account failures, respect provider reasoning limits and strip unsupported Mistral fields.
- **Process safety** — restrict stale-process cleanup and avoid killing clients connected to the server port.

When upgrading, verify the installed bundle even when the fixture tests pass. Derive the database module ID with `resolveDbModuleId` and the route's NextResponse binding from its actual usage, not its require order. A stale ID can break the entire provider route.

Regenerate fixtures from pristine npm tarballs, never a postinstall-patched `node_modules` tree. If a release contains multiple reasoning injectors or base transports, verification must cover every copy. The process-safety patch remains local while [upstream PR #4294](https://github.com/decolua/9router/pull/4294) is unmerged.
