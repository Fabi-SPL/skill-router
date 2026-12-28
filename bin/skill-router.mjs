#!/usr/bin/env node
// skill-router: measure what a Claude Code skill catalog costs per turn, and
// route it down without deleting anything.
//
//   skill-router measure [root]        what the catalog costs right now
//   skill-router plan    [root]        propose routers, write router-plan.json
//   skill-router apply   [plan]        create routers, move originals to the library
//   skill-router revert  [root]        put everything back
//
// Default root is ~/.claude/skills. Nothing is ever deleted: apply moves the
// originals to a sibling skills-lib/, which is not a skills root, so it reaches
// no catalog and stays readable by path. A skill its owner barred from the
// model (disable-model-invocation, skillOverrides, a Skill permission rule) is
// left where it is.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, basename } from 'node:path'
import { measure } from '../src/catalog.mjs'
import { plan as makePlan } from '../src/plan.mjs'
import { apply, defaultLib, exposed, revert } from '../src/apply.mjs'

// Options that take a value consume the word after them (or `--name=value`),
// so `plan --out mine.json ~/skills` reads mine.json as the plan file and
// ~/skills as the root, in any order.
const VALUED = new Set(['out', 'threshold', 'max-size', 'min-size', 'root', 'lib'])
const BARE = new Set(['yes', 'json'])

function parseArgs(argv) {
  const words = []
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (!a.startsWith('-')) {
      words.push(a)
      continue
    }
    const body = a.replace(/^-+/, '')
    const eq = body.indexOf('=')
    const name = eq === -1 ? body : body.slice(0, eq)
    if (BARE.has(name) && eq === -1) {
      opts[name] = true
      continue
    }
    if (!VALUED.has(name)) throw new Error(`unknown option: ${a}`)
    const value = eq === -1 ? argv[++i] : body.slice(eq + 1)
    if (value === undefined || value === '') throw new Error(`${a} needs a value`)
    opts[name] = value
  }
  return { words, opts }
}

let words = []
let opts = {}
const flag = (name) => opts[name] === true
const opt = (name, fallback) => (name in opts ? opts[name] : fallback)
const num = (name, fallback) => {
  if (!(name in opts)) return fallback
  const x = Number(opts[name])
  if (!Number.isFinite(x)) throw new Error(`--${name} takes a number, not ${opts[name]}`)
  return x
}

const DEFAULT_ROOT = join(homedir(), '.claude', 'skills')
const n = (x) => x.toLocaleString('en-US')
const pct = (before, after) => (before ? `${Math.round((1 - after / before) * 100)}%` : 'n/a')

// An earlier apply may have put barred skills behind a router. Say so before
// anything else, on the commands people run anyway.
function warnExposed(root) {
  const found = exposed(root)
  if (!found.length) return
  console.error(`WARNING: a router offers the model ${found.length === 1 ? 'a skill' : `${found.length} skills`} its owner barred from it:`)
  for (const s of found) console.error(`  ${s.dir}  (${s.why})`)
  console.error(`Put everything back, then plan again:\n  skill-router revert ${root}\n  skill-router plan ${root}`)
  console.error(`If revert leaves a folder in ${[...new Set(found.map((s) => s.lib))].join(', ')}, move it back to ${root} yourself.\n`)
}

function cmdMeasure(root) {
  const m = measure(root)
  warnExposed(root)
  if (flag('json')) return console.log(JSON.stringify(m, (k, v) => (k === 'skills' || k === 'occupied' ? undefined : v), 2))
  console.log(`root                ${m.root}`)
  console.log(`entries             ${n(m.entries)}`)
  console.log(`catalog bytes       ${n(m.catalogBytes)}      (frontmatter, injected every turn)`)
  console.log(`catalog tokens      ~${n(m.catalogTokens)}`)
  console.log(`body bytes          ${n(m.bodyBytes)}      (loaded on demand, not per turn)`)
  console.log(`mean per entry      ${n(m.meanEntry)} bytes`)
  if (m.largest) console.log(`largest entry       ${m.largest.name} (${n(m.largest.bytes)} bytes)`)
  if (m.unlisted.length) {
    console.log(`not in the catalog  ${n(m.unlisted.length)}      (Claude Code does not list them, so they cost nothing per turn)`)
    for (const s of m.unlisted) console.log(`                      ${s.dir}: ${s.why}`)
  }
  if (m.symlinks) console.log(`symlinked           ${m.symlinks}      (moved as links, never copied)`)
  if (m.catalogBytes < 4000) console.log(`\nUnder ~4 KB. This is not your problem yet.`)
}

function cmdPlan(root) {
  const p = makePlan(measure(root), {
    threshold: num('threshold', 0.09),
    maxSize: num('max-size', 14),
    minSize: num('min-size', 3),
  })
  warnExposed(root)
  const out = resolve(opt('out', 'router-plan.json'))
  writeFileSync(out, JSON.stringify(p, null, 2), 'utf8')

  console.log(`                    entries    catalog bytes    approx tokens`)
  console.log(
    `before          ${String(n(p.before.entries)).padStart(10)}   ${String(n(p.before.catalogBytes)).padStart(14)}   ${String(n(p.before.catalogTokens)).padStart(14)}`,
  )
  console.log(
    `after           ${String(n(p.after.entries)).padStart(10)}   ${String(n(p.after.catalogBytes)).padStart(14)}   ${String(n(p.after.catalogTokens)).padStart(14)}`,
  )
  console.log(
    `                ${pct(p.before.entries, p.after.entries).padStart(10)}   ${pct(p.before.catalogBytes, p.after.catalogBytes).padStart(14)}   ${pct(p.before.catalogTokens, p.after.catalogTokens).padStart(14)}`,
  )
  console.log()
  for (const r of p.routers) {
    console.log(`  ${r.name}${r.renamedFrom ? `  (renamed from ${r.renamedFrom})` : ''}`)
    console.log(`    ${r.members.map((m) => m.dir).join(', ')}`)
  }
  if (p.unrouted.length) console.log(`\n  unrouted (${p.unrouted.length}): ${p.unrouted.map((s) => s.dir).join(', ')}`)

  leftAlone(p, true, 'their owner barred them from the model')
  leftAlone(p, false, 'they only work when Claude Code loads them')

  console.log(`\nwrote ${out}`)
  console.log(
    `\nThe grouping is mechanical and the descriptions are drafts. A router's\n` +
      `description has to fire for every trigger in its category, which is the\n` +
      `one part worth editing by hand. Edit the plan, then:\n\n` +
      `  skill-router apply ${basename(out)} --yes`,
  )
}

function leftAlone(p, barred, reason) {
  const some = p.leftAlone.filter((s) => s.barred === barred)
  if (!some.length) return
  console.log(`\n  left where they are (${some.length}), because ${reason}:`)
  for (const s of some) console.log(`    ${s.dir}  (${s.why})`)
}

function sayLost(lost) {
  if (!lost.length) return
  console.log(`\nBehind a router the model reads the file itself, so these header settings stop applying:`)
  for (const s of lost) console.log(`  ${s.dir}: ${s.what.join(', ')}`)
}

function cmdApply(planPath) {
  const file = resolve(planPath || 'router-plan.json')
  if (!existsSync(file)) throw new Error(`no plan at ${file}. Run \`skill-router plan\` first`)
  const p = JSON.parse(readFileSync(file, 'utf8'))
  const root = resolve(opt('root', p.root))
  const lib = resolve(opt('lib', defaultLib(root)))

  if (!flag('yes')) {
    // The same checks apply runs, so a stale plan is refused before --yes.
    const { planned, lost } = apply(p, { root, lib, dryRun: true })
    for (const op of planned) {
      if (op.kind === 'write') console.log(`  write  ${op.path}`)
      else console.log(`  move   ${op.from}\n      -> ${op.to}${op.symlink ? '   (symlink)' : ''}`)
    }
    sayLost(lost)
    console.log(`\n${planned.length} operations. Nothing written. Re-run with --yes to apply.`)
    return
  }

  const { applied, lost } = apply(p, { root, lib, dryRun: false })
  console.log(`applied ${applied.length} operations`)
  console.log(`library  ${lib}`)
  sayLost(lost)
  console.log(`\nRestart your client so it re-reads the catalog, then:\n  skill-router measure ${root}`)
  console.log(`\nUndo with:\n  skill-router revert ${root}`)
}

function cmdRevert(root) {
  const { reverted, kept } = revert({ root })
  console.log(`reverted ${reverted} operations in ${root}`)
  if (kept.length) console.log(`\nLeft in place, nothing deleted:\n  ${kept.join('\n  ')}`)
}

try {
  ;({ words, opts } = parseArgs(process.argv.slice(2)))
  const [cmd, ...rest] = words
  const root = resolve(rest[0] || opt('root', DEFAULT_ROOT))
  if (cmd === 'measure' || !cmd) cmdMeasure(root)
  else if (cmd === 'plan') cmdPlan(root)
  else if (cmd === 'apply') cmdApply(rest[0])
  else if (cmd === 'revert') cmdRevert(root)
  else {
    console.error(`unknown command: ${cmd}\n`)
    console.error(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'))
    process.exit(1)
  }
} catch (err) {
  console.error(`skill-router: ${err.message}`)
  process.exit(1)
}
