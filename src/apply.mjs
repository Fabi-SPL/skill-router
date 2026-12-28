// Turns a plan into files, reversibly.
//
// The rule from METHOD.md is move, do not delete. Every original ends up in a
// sibling `skills-lib/` that is not a skills root, so it reaches no catalog and
// is still readable by path. Symlinked skills are moved as links, never copied,
// because absorbing a repo you do not own is how you end up forking it.
//
// Undo follows the same rule. It removes only the router files apply wrote, and
// a router folder only once it is empty, so whatever someone put there in the
// meantime stays where they left it.

import { mkdirSync, writeFileSync, readFileSync, renameSync, rmSync, rmdirSync, existsSync, cpSync, lstatSync, readdirSync } from 'node:fs'
import { join, dirname, basename, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { readSkill, scan } from './catalog.mjs'
import { readSettings } from './marks.mjs'
import { routerHeader } from './plan.mjs'

const STATE = '.skill-router-state.json'

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

// existsSync follows links, so a dangling symlink reads as free. lstat does not.
function there(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

// rename() fails across devices, which happens the moment someone's skills live
// on a different mount than their home directory. It also replaces an empty
// directory on some systems without a word, so a taken target is refused first.
function move(from, to) {
  if (!there(from)) throw new Error(`missing: ${from}`)
  if (there(to)) throw new Error(`in the way: ${to}`)
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (err) {
    if (err.code !== 'EXDEV') throw err
    cpSync(from, to, { recursive: true, verbatimSymlinks: true })
    rmSync(from, { recursive: true, force: true })
  }
}

// The router body names every skill by its full path in the library, the way
// the routers this README measured do. A path relative to a folder the body
// never names leaves the model to guess where the library is.
//
// This text goes through Claude Code's loader, and the descriptions in it come
// from other people's files. A command in one of them must not run here.
// Cut first and defused last, so the text that is written is the text checked.
const cell = (text) =>
  text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s/)[0].slice(0, 160)
    .replace(/`(?=!)/g, '` ').replace(/!(?=`)/g, '! ').replaceAll('|', '\\|')

function routerBody(router, lib) {
  const at = lib.split(sep).join('/')
  const rows = router.members
    .map((m) => `| \`${m.dir}\` | ${cell(m.description || '')} | \`${at}/${m.dir}/SKILL.md\` |`)
    .join('\n')
  return `
Read the file for the skill that fits, then follow it. Each path is that
skill's own SKILL.md in the library, where it was moved out of the catalog.
Files it mentions, and CLAUDE_SKILL_DIR, mean that file's folder, not this one.

| skill | when it applies | read |
|---|---|---|
${rows}

If none of them fit, say so rather than picking the nearest one.
`.trimStart()
}

// Every move happens before every write. A router is usually named after the
// skill at the centre of its group, so `seo-site` can absorb a skill called
// `seo-site`. Writing the router first would land it inside that skill's own
// directory, clobber its SKILL.md, and then move the wreckage to the library.
// Moving first means the name is free by the time the router needs it.
export function ops(plan, { root, lib }) {
  const moves = []
  const writes = []
  for (const r of plan.routers) {
    writes.push({ kind: 'write', path: join(root, r.name, 'SKILL.md'), router: r.name })
    for (const m of r.members) {
      moves.push({
        kind: 'move',
        from: join(root, m.dir),
        to: join(lib, m.dir),
        symlink: !!m.symlink,
      })
    }
  }
  return [...moves, ...writes]
}

// A plan can go stale between `plan` and `apply`: a skill gets installed, a
// folder gets started. Anything that is not part of the plan is someone's work,
// so the checks below refuse rather than write over it.
//
// The headers are read again as well. The plan may be older than the mark on a
// skill, or written by a version that did not know the mark.
function problemsWith(plan, planned, { root, settings }) {
  const problems = []
  const moved = new Set()
  const names = new Set(readdirSync(root))
  for (const r of plan.routers) {
    for (const m of r.members) {
      if (moved.has(m.dir)) problems.push(`listed in two routers: ${m.dir}`)
      moved.add(m.dir)
      // `./deploy` and `Deploy` can reach the folder `deploy`, but not the
      // settings that bar it by name.
      if (!names.has(m.dir)) problems.push(`no folder with exactly this name in ${root}: ${m.dir}`)
      const barred = readSkill(join(root, m.dir), m.dir, settings)?.barred
      if (barred) problems.push(`barred from the model by its owner: ${m.dir} (${barred}); run plan again, or take it out of the plan`)
    }
  }
  const named = new Set()
  for (const op of planned) {
    if (op.kind === 'move') {
      if (!there(op.from)) problems.push(`missing: ${op.from}`)
      if (there(op.to)) problems.push(`already in library: ${op.to}`)
      continue
    }
    if (named.has(op.router)) problems.push(`two routers named ${op.router}`)
    named.add(op.router)
    // A router may take the name of a skill the plan moves out first. Any
    // other folder or file under that name would be written over.
    const dir = dirname(op.path)
    if (!moved.has(op.router) && there(dir)) {
      problems.push(`in the way of router ${op.router}: ${dir} is not part of this plan; rename the router in the plan`)
    }
  }
  return problems
}

// What the model no longer gets once it reads these files itself. Nothing here
// stops apply; someone put the skill into the plan, and is told what it costs.
function lostBehindRouters(plan, { root, settings }) {
  const lost = []
  for (const r of plan.routers)
    for (const m of r.members) {
      const s = readSkill(join(root, m.dir), m.dir, settings)
      const what = s ? [...s.needsLoader, ...s.conveniences] : []
      if (what.length) lost.push({ dir: m.dir, what })
    }
  return lost
}

// Where the originals of a root go when nobody says otherwise.
export const defaultLib = (root) => join(dirname(root), `${basename(root)}-lib`)

// Barred skills in a library that a router still offers: moved before this
// version knew the mark, or marked since. Found by what the routers say and not
// by the record of apply, because the first version lost that record on a second
// apply and a renamed project has the old paths in it.
export function exposed(root) {
  const settings = readSettings(root)
  const libs = new Set([defaultLib(root), ...readRounds(join(root, STATE)).map((round) => round.lib)])
  const routers = readdirSync(root).map((n) => {
    try {
      return readFileSync(join(root, n, 'SKILL.md'), 'utf8')
    } catch {
      return ''
    }
  })
  const offered = (dir) => routers.some((text) => ['`', '/'].some((c) => text.includes(`${c}${dir}/SKILL.md`)))
  return [...libs].filter((lib) => lib && there(lib)).flatMap((lib) =>
    scan(lib, settings)
      .filter((s) => s.barred && offered(s.dir))
      .map((s) => ({ dir: s.dir, why: s.barred, lib })),
  )
}

function readRounds(file) {
  if (!existsSync(file)) return []
  let state
  try {
    state = JSON.parse(readFileSync(file, 'utf8').replace(/^\ufeff/, ''))
  } catch {
    throw new Error(`cannot read ${file}, the record of earlier applies; nothing was moved`)
  }
  if (Array.isArray(state.rounds)) return state.rounds
  // State written before rounds existed: one apply, no file hashes.
  return state.ops ? [{ lib: state.lib, ops: state.ops, at: state.at }] : []
}

function writeRounds(file, root, rounds) {
  writeFileSync(file, JSON.stringify({ root, rounds }, null, 2), 'utf8')
}

export function apply(plan, { root, lib, dryRun }) {
  const planned = ops(plan, { root, lib })

  // Fail before touching anything rather than half way through.
  const at = { root, settings: readSettings(root) }
  const problems = problemsWith(plan, planned, at)
  if (problems.length) throw new Error(`refusing to apply:\n  ${problems.join('\n  ')}`)

  const lost = lostBehindRouters(plan, at)
  if (dryRun) return { applied: [], planned, lost }

  // Read before the first move, written inside the block that undoes a failure:
  // without the record there is no way back.
  const file = join(root, STATE)
  const rounds = readRounds(file)

  mkdirSync(lib, { recursive: true })
  const done = []
  try {
    for (const op of planned) {
      if (op.kind === 'write') {
        const r = plan.routers.find((x) => x.name === op.router)
        const md = `---\n${routerHeader(r)}\n---\n\n${routerBody(r, lib)}`
        // Not recursive and not overwriting: the folder must be new, which
        // the checks above made sure of.
        mkdirSync(dirname(op.path))
        writeFileSync(op.path, md, { encoding: 'utf8', flag: 'wx' })
        done.push({ ...op, sha256: sha256(md) })
      } else {
        move(op.from, op.to)
        done.push(op)
      }
    }
    // A second apply adds a round instead of replacing the record of the first,
    // so revert can still reach everything the first one moved.
    writeRounds(file, root, [...rounds, { lib, ops: done, at: new Date().toISOString() }])
  } catch (err) {
    const { failed } = undo(done)
    throw new Error(failed.length ? `${err.message}\nand could not undo:\n  ${failed.join('\n  ')}` : err.message)
  }

  return { applied: done, planned, lost }
}

// Undoes ops newest first. Returns the ops it could not undo (in their original
// order, so a later revert can retry them), what it failed on, and what it left
// in place on purpose.
function undo(done) {
  const remaining = []
  const failed = []
  const kept = []
  for (const op of [...done].reverse()) {
    try {
      if (op.kind === 'move') {
        move(op.to, op.from)
        continue
      }
      const dir = dirname(op.path)
      if (there(op.path)) {
        if (op.sha256 && sha256(readFileSync(op.path, 'utf8')) !== op.sha256) {
          kept.push(`${op.path} (edited since apply)`)
          continue
        }
        rmSync(op.path)
      }
      if (there(dir)) {
        if (readdirSync(dir).length) kept.push(`${dir} (holds files skill-router did not write)`)
        else rmdirSync(dir)
      }
    } catch (err) {
      remaining.unshift(op)
      failed.push(err.message)
    }
  }
  return { remaining, failed, kept }
}

export function revert({ root }) {
  const file = join(root, STATE)
  if (!existsSync(file)) throw new Error(`nothing to revert: no ${STATE} in ${root}`)
  const rounds = readRounds(file)
  let reverted = 0
  const kept = []
  while (rounds.length) {
    const round = rounds[rounds.length - 1]
    const { remaining, failed, kept: left } = undo(round.ops)
    reverted += round.ops.length - remaining.length
    kept.push(...left)
    if (remaining.length) {
      // Older rounds wait: they were applied under this one.
      round.ops = remaining
      writeRounds(file, root, rounds)
      throw new Error(
        `reverted ${reverted} operations, then stopped:\n  ${failed.join('\n  ')}\n` +
          `Nothing was deleted. Clear what is in the way and run revert again; ${STATE} keeps the rest.`,
      )
    }
    rounds.pop()
    try {
      rmdirSync(round.lib) // only when empty
    } catch {
      // The library still holds something, or was never made. Either way it stays.
    }
  }
  rmSync(file, { force: true })
  return { reverted, kept }
}
