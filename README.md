# Home AI pack

[9router](https://github.com/decolua/9router), [OmniRoute](https://github.com/diegosouzapw/OmniRoute) and [dsh](https://www.npmjs.com/package/@deepseek-ai/dsh), kept running by one [home-hosted](https://github.com/NamesMT/home-hosted) panel. Everything they store stays in this folder.

Needs Node `^24.22.3 || >=26.13.1 <27` and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm run up
pnpm run status      # the panel's address and first-run sign-in
```

| | Address | Stored in |
| --- | --- | --- |
| home-hosted | <http://127.0.0.1:4399> | `state/.hh` |
| 9router | <http://127.0.0.1:4397> | `data/.9router` |
| OmniRoute | <http://127.0.0.1:4367> | `data/.omniroute` |
| dsh | <http://127.0.0.1:4374> | `data/.dsh` |

Then change the panel's secret in **Global settings → Accounts**, and each gateway's password on its own page. dsh asks for a token: open the address it prints in its log (`pnpm run cli logs dsh`).

## Use it from other devices

Everything answers on this machine only until you choose otherwise. Set the gateway's own password and API keys first, then either:

- **Open its port to your network:** `pnpm run cli edit 9router --set bind=lan`, then `pnpm run cli restart 9router`.
- **Give it a hostname with HTTPS** in the panel's **Reverse Proxy**. A route can [ask for a sign-in](https://github.com/NamesMT/home-hosted/blob/main/docs/REVERSE_PROXY.md#who-may-open-an-app) before anyone reaches the app. A program calling the API cannot sign in, so let its network in instead.

## Everyday commands

```sh
pnpm run down                  # stop everything
pnpm run restart               # the panel and its servers
pnpm start                     # in this terminal instead of the background
pnpm run cli stop omniroute    # one server
pnpm run cli edit omniroute --set autostart=false
pnpm run cli logs 9router
pnpm run cli backup create --all   # settings and all data folders
```

`pnpm run cli` is the whole [home-hosted CLI](https://github.com/NamesMT/home-hosted/blob/main/docs/CLI.md) for this folder. The servers are defined in [servers.config.json](state/.hh/default/servers.config.json).

**Start with the computer:** `pnpm run down`, then `pnpm run cli service install`. Uninstall the service before you move the folder.

**Next to another panel or a second copy of this pack:** give each panel and server its own port.

## Update

```sh
git pull
pnpm install --frozen-lockfile
pnpm run restart
```

Read [home-hosted's upgrade notes](https://github.com/NamesMT/home-hosted/releases) if the panel's version changed. 9router and its dashboard no longer offer their own update: it would install an unpatched copy elsewhere.

## What the pack changes in 9router

`pnpm install` patches the pinned 9router and fails if a patch no longer fits. The reasons are in [patches.js](scripts/9router/patches.js).

- **Keys:** test ten at once, select the failed ones, and delete a selection together. New keys go last.
- **Requests:** an account problem moves on to the next key. Mistral, Groq and Cerebras are not sent fields they refuse. `deepseek-v4p1` accepts images.
- **Processes:** 9router no longer looks for programs to kill; it stops only what it recorded as its own. It used to stop anything that looked like itself, such as another copy, a Next.js server or the panel.

To move to a new 9router: change the version in `package.json`, run `pnpm install`, fix or drop the patches it names, then `pnpm test`. The tests run the installed code before and after patching.
