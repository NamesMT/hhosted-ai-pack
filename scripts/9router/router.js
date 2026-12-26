// @ts-check
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'

const BUNDLE = 'app/.next-cli-build'

/** 9router no longer looks the way a patch expects. */
export class Moved extends Error {}

/**
 * Rewrites every match of `pattern`, which has to be a global RegExp. `count` is how many there must be;
 * without it, at least one. A release that reshapes the code is reported here, never half-patched.
 *
 * @param {string} source
 * @param {string} what names the code in the error
 * @param {RegExp} pattern
 * @param {(...match: string[]) => string} rewrite
 * @param {number} [count]
 */
export function replace(source, what, pattern, rewrite, count) {
  const found = [...source.matchAll(pattern)].length
  if (count === undefined ? found === 0 : found !== count)
    throw new Moved(`${what}: found ${found}, expected ${count ?? 'at least 1'}`)
  return source.replace(pattern, rewrite)
}

/**
 * An installed 9router. The first write to a file keeps its original in `.pristine-<version>`, and patches
 * always start from the originals: none has to recognise its own work, and an edited patch applies cleanly.
 */
export class Router {
  /** @type {Map<string, string>} */
  staged = new Map()
  /** @type {Map<string, string>} */
  #sources = new Map()

  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir
    this.version = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version
    this.pristine = path.join(dir, `.pristine-${this.version}`)
  }

  static installed() {
    return new Router(path.dirname(createRequire(import.meta.url).resolve('9router/package.json')))
  }

  /** The file as 9router ships it. @param {string} file */
  original(file) {
    let source = this.#sources.get(file)
    if (source === undefined) {
      const kept = path.join(this.pristine, file)
      source = fs.readFileSync(fs.existsSync(kept) ? kept : path.join(this.dir, file), 'utf8')
      this.#sources.set(file, source)
    }
    return source
  }

  /** The bundle's scripts containing `text`; every page ships one copy for the server and one for the browser. @param {string} text @param {'server' | 'static' | ''} [side] */
  find(text, side = '') {
    const root = path.join(this.dir, BUNDLE, side)
    const files = fs.existsSync(root) ? fs.readdirSync(root, { recursive: true, encoding: 'utf8' }) : []
    const found = files
      .filter(file => file.endsWith('.js'))
      .map(file => path.posix.join(BUNDLE, side, file.replaceAll(path.sep, '/')))
      .filter(file => this.original(file).includes(text))
    if (found.length === 0)
      throw new Moved(`no ${side || 'bundled'} script contains ${JSON.stringify(text)}`)
    return found
  }

  /** @param {string | string[]} files @param {(source: string) => string} rewrite */
  edit(files, rewrite) {
    for (const file of [files].flat())
      this.staged.set(file, rewrite(this.staged.get(file) ?? this.original(file)))
  }

  /** Prepares a patch and answers why it does not apply, or `null`. @param {{ apply: (router: Router) => void }} patch */
  try(patch) {
    try {
      patch.apply(this)
      return null
    }
    catch (error) {
      if (!(error instanceof Moved))
        throw error
      return error.message
    }
  }

  /** Files whose installed content is not what the patches make of them. */
  pending() {
    return [...this.staged.keys()].filter(file => fs.readFileSync(path.join(this.dir, file), 'utf8') !== this.staged.get(file))
  }

  write() {
    const files = this.pending()
    for (const file of files) {
      const target = path.join(this.dir, file)
      const kept = path.join(this.pristine, file)
      if (!fs.existsSync(kept)) {
        fs.mkdirSync(path.dirname(kept), { recursive: true })
        fs.copyFileSync(target, kept)
      }
      // A new file, not new content: pnpm hard-links packages from its store, which must stay intact.
      const temporary = `${target}.${process.pid}`
      fs.writeFileSync(temporary, /** @type {string} */ (this.staged.get(file)))
      fs.renameSync(temporary, target)
    }
    return files
  }
}
