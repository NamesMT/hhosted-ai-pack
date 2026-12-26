// @ts-check
import { testTogether } from './injected.js'
import { Moved, replace } from './router.js'

/**
 * What the pack changes in 9router. The bundle is minified and each release renames everything, so a patch
 * matches the shape of the code and takes the names it needs from the match. `$n` below is such a name.
 *
 * Drop a patch once 9router has the fix: `find` or `replace` then says the code moved.
 */

const N = '([\\w$]+)'
/** A global RegExp in which `$n` captures one minified name. @param {TemplateStringsArray} text @param {string[]} values */
const shape = (text, ...values) => new RegExp(String.raw(text, ...values).replaceAll('$n', N), 'g')

const REQUEST_PROBLEMS = [400, 405, 406, 413, 414, 415, 422]

/**
 * Top-level fields a provider refuses with a 422 for the whole request, each found by sending it alone.
 * `thinking` is 9router's own translation of `reasoning_effort`. `seed` is `random_seed` at Mistral, which
 * passes through.
 */
const REFUSED_FIELDS = {
  mistral: ['store', 'verbosity', 'user', 'safety_identifier', 'reasoning_effort', 'thinking', 'seed', 'web_search_options'],
}

/** @typedef {{ name: string, apply: (router: import('./router.js').Router) => void }} Patch */

/** @type {Patch[]} */
export const PATCHES = [
  {
    // Fireworks spells it `v4p1`, which falls through to an entry without image input.
    name: 'images for deepseek-v4p1',
    apply(router) {
      router.edit(router.find('pattern:"*deepseek-v4-1*"'), source =>
        replace(source, 'the deepseek-v4-1 pattern', /\{pattern:"\*deepseek-v4-1\*",(caps:\{[^{}]*vision:!0[^{}]*\}\},)/g, (all, caps) => `{pattern:"*deepseek-v4p1*",${caps}${all}`, 1))
      router.edit(router.find('"deepseek-v4-1-flash":{'), source =>
        replace(source, 'the deepseek-v4-1-flash capabilities', /"deepseek-v4-1-flash":(\{[^{}]*vision:!0[^{}]*\},)/g, (all, caps) => `"deepseek-v4p1-flash":${caps}${all}`))
    },
  },
  {
    // 9router gives up on any 4xx it does not know, so one suspended key (a 412) stops the whole pool. Only
    // a status about the request itself is the same for every key.
    name: 'next key on an account problem',
    apply(router) {
      const decision = '?{shouldFallback:!1,cooldownMs:0'
      router.edit(router.find(decision, 'server'), source =>
        replace(source, 'the fallback decision', shape`$n>=400&&\1<500(?:&&\d+!==\1)+(?=\?\{shouldFallback:!1,cooldownMs:0)`, (_, status) => `[${REQUEST_PROBLEMS}].includes(${status})`, source.split(decision).length - 1))
    },
  },
  {
    // The field is removed for providers that refuse it, then put back for any model called deepseek.
    // The first answer has no history, so only the second message of a chat fails.
    name: 'no reasoning_content where it is refused',
    apply(router) {
      const injected = 'reasoning_content:" "'
      router.edit(router.find(injected, 'server'), (source) => {
        const refusing = new Set([...source.matchAll(/\{provider:"([\w.-]+)"[^{}]*?dropMessageFields:\[[^\]]*"reasoning_content"/g)].map(([, provider]) => provider))
        if (refusing.size === 0)
          throw new Moved('no provider refuses reasoning_content')
        return replace(source, 'the reasoning_content writer', shape`function $n\(\{provider:$n,model:$n,body:$n\}\)\{(?=let $n=$n\.$n\[\2\]\?\.reasoningInject)`, (all, _, provider, _model, body) => `${all}if(${JSON.stringify([...refusing])}.includes(${provider}))return ${body};`, source.split(injected).length - 1)
      })
    },
  },
  {
    name: 'no fields a provider refuses',
    apply(router) {
      const method = '.applyJsonSchemaFallback(this.applyNousAttribution('
      router.edit(router.find(method, 'server'), source =>
        replace(source, 'the request transform', shape`let $n=this\.applyJsonSchemaFallback\(this\.applyNousAttribution\($n,$n,$n,$n\)\);if\(\1&&"object"==typeof \1\)\{`, (all, body) => `${all}let hhRefused=${JSON.stringify(REFUSED_FIELDS)}[this.provider];if(hhRefused){${body}={...${body}};for(let field of hhRefused)delete ${body}[field]}`, source.split(method).length - 1))
    },
  },
  {
    // The store puts a key last when no priority is given; the page and the route both filled in 1.
    name: 'new keys go last',
    apply(router) {
      router.edit(router.find('Test One-by-One', 'static'), (source) => {
        source = replace(source, 'the form\'s priority', /priority:1(?=,proxyPoolId:)/g, () => 'priority:""', 1)
        source = replace(source, 'the typed priority', shape`(priority:Number\.parseInt\($n\.target\.value\)\|\|)1`, (_, typed) => `${typed}""`, 1)
        return replace(source, 'the priority of bulk keys', shape`(name:$n\.name,)priority:1,(?=testStatus)`, (_, name) => name, 1)
      })
      router.edit('app/.next-cli-build/server/app/api/providers/route.js', source =>
        replace(source, 'the route\'s priority', shape`priority:$n\|\|1(?=,globalPriority)`, (_, priority) => `priority:${priority}`, 1))
    },
  },
  {
    name: 'many keys at once',
    apply(router) {
      router.edit(router.find('Test One-by-One', 'static'), (source) => {
        const setSelected = shape`checked:$n,onChange:\(\)=>\{\1\?$n\(\[\]\):`.exec(source)?.[2]
        if (setSelected === undefined)
          throw new Moved('the Select All box')
        source = replace(source, 'the one-by-one test', shape`\(0,($n\.jsx)\)\(([\w$.]+),\{size:"sm",variant:"secondary",icon:"sync",onClick:async\(\)=>\{if\($n\|\|0===$n\.length\)return;let $n=Object\.fromEntries\(.{0,80}?\);$n\.current=!1,$n\(!0\),$n\(!1\),$n\(null\),$n\(\6\),$n\(\{total:`, (all, jsx, _, button, running, keys, _results, stop, setRunning, setStopping, setCurrent, setResults, setSummary) => {
          const add = (icon, label, onClick) => `(0,${jsx})(${button},{size:"sm",variant:"secondary",icon:"${icon}",disabled:${running},onClick:${onClick},children:"${label}"}),`
          return add('error', 'Select Errors', `()=>${setSelected}(${keys}.filter(key=>"error"===key.testStatus).map(key=>key.id))`)
            + add('bolt', 'Test 10 at Once', `()=>(${testTogether})({connections:${keys},stop:${stop},setRunning:${setRunning},setStopping:${setStopping},setCurrent:${setCurrent},setResults:${setResults},setSummary:${setSummary}})`)
            + all
        }, 1)
        // The browser queues the requests, and each one is short.
        return replace(source, 'the one-by-one delete', shape`for\(let $n of $n\)(try\{\(await fetch\(\`/api/providers/\$\{\1\}\`,\{method:"DELETE"\}\).{0,120}?\+=1\})(?=$n\()`, (_, id, ids, remove) => `await Promise.all(${ids}.map(async ${id}=>{${remove}}));`, 1)
      })
    },
  },
  {
    // To free its port, and from the dashboard's Update and Shutdown, 9router kills whatever looks like
    // itself: other installations, any Next.js server, any cloudflared, the panel. home-hosted owns the
    // process and the port. Reported as decolua/9router#4295. It also kills by pids it recorded: of its last
    // run, which after a reboot can be any other Node process, and of its tunnels, both in the home folder
    // that every installation shares.
    name: 'kills no other process',
    apply(router) {
      router.edit('cli.js', source =>
        replace(source, 'the kill by recorded pid', /const killed = stopRecordedInstance\(.+\);/g, () => 'const killed = [];', 1))
      router.edit('cli.js', source =>
        replace(source, 'the folder of recorded pids', /function getAppDataDir\(\) \{/g, all => `${all}\n  if (process.env.DATA_DIR) return process.env.DATA_DIR;`, 1))
      router.edit('cli.js', source =>
        replace(source, 'the kills behind the start', /setImmediate\(\(\) => \{\n(?:\s+try \{ kill\w+\(.*\); \} catch \{\}\n)+\s+\}\);/g, () => '', 1))
      router.edit('cli.js', source =>
        replace(source, 'the start-up kills', /function (?:killAllAppProcesses\(\)|killProcessOnPort\(port\)) \{/g, all => `${all}\n  return Promise.resolve();`, 2))
      router.edit(router.find('ProcessId,CommandLine', 'server'), source =>
        replace(source, 'the dashboard\'s kills', shape`async function $n\(\)\{(?=!function\(\)\{try\{let $n=$n\(\)\.join\("win32"===process\.platform\?)`, all => `${all}return;`, 1))
      // Whatever cloudflared serves the port it is about to use, which when it resumes a tunnel is always 20128.
      router.edit(router.find('pkill -f "cloudflared', 'server'), source =>
        replace(source, 'the kill of other tunnels', shape`(process\.kill\($n\)\}catch\($n\)\{\}$n\(\)\}if\()$n(?=\)try\{if\($n\)\{let $n=\`Get-CimInstance)`, (_, start) => `${start}!1`, 1))
    },
  },
  {
    // "Update now" tells the user to install 9router globally, unpatched, and shuts this one down. The older
    // route behind it still installs that copy and starts it instead of this one.
    name: 'no self-update',
    apply(router) {
      router.edit('app/.next-cli-build/server/app/api/version/route.js', source =>
        replace(source, 'the version route', shape`(latestVersion:$n,hasUpdate:)$n(?=\}\))`, (_, start) => `${start}!1`, 1))
      router.edit('app/.next-cli-build/server/app/api/version/update/route.js', source =>
        replace(source, 'the update route', shape`async function $n\(\)\{(?=try\{await \(0,$n\.$n\)\(\)\}catch\{\}return\(0,$n\.$n\)\(\),($n)\.NextResponse)`, (all, ...names) => `${all}return ${names[5]}.NextResponse.json({success:!1,error:"This 9router belongs to a pack: update the pack instead."},{status:409});`, 1))
    },
  },
]
