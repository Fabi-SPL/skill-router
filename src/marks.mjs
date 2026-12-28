// Which skills a router must not take, and why.
//
// Two kinds. A skill its owner barred from the model: a router would hand the
// model exactly what the owner took away, and take `/name` away from the owner
// at the same time. And a skill that does part of its work through Claude Code's
// loader: behind a router the model reads the file itself, so a forked context,
// a tool restriction or a hook in the header silently stops applying.
//
// The accepted spellings are the ones Claude Code 2.1.352 hides a skill for,
// checked one by one. Where this and Claude Code could disagree, this errs
// towards leaving the skill where it is.

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const NO = /^(false|no|off|0)$/i
const KEY = 'disable-model-invocation'

// One `key: value` per line at the left edge, however the header was written:
// indented as a whole, as one {...} map, with comment lines or `? key` in it.
export function headerLines(header) {
  let lines = header.split('\n').filter((l) => !/^\s*(#|$)/.test(l))
  const indent = Math.min(...lines.map((l) => /^ */.exec(l)[0].length))
  lines = lines.map((l) => l.slice(indent))
  if (lines[0]?.startsWith('{'))
    lines = lines.join(' ').replace(/^\{\s*|\s*\}\s*$/g, '').split(/,\s*(?=["']?[\w-]+["']?\s*:)/)
  return lines.map((l) => l.replace(/^\?\s+/, ''))
}

// Only a clear no counts as a no. An empty or odd value leaves the skill where
// it is.
function headerBars(header) {
  const mark = new RegExp(`^["']?${KEY}["']?\\s*(?::[ \\t]*["']?([\\w-]*)|$)`)
  return headerLines(header).some((l) => {
    const m = mark.exec(l)
    return m && !NO.test(m[1])
  })
}

// `.claude` in a folder and in every folder above it, outermost first, up to
// the home folder, whose own `.claude` is the user's.
function claudeFolders(from) {
  const out = []
  for (let dir = resolve(from); dir !== homedir() && dir !== dirname(dir); dir = dirname(dir)) out.unshift(join(dir, '.claude'))
  return out
}

// Settings that can bar a skill without touching its file: the user's, the ones
// around the skills root, and the ones of the project this runs in, because a
// project can bar a personal skill. The nearest file wins for skillOverrides, as
// in Claude Code; permission rules add up. Managed settings are not read.
export function readSettings(root) {
  const user = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const folders = [user, ...claudeFolders(dirname(root)), dirname(root), ...claudeFolders(process.cwd())]
  const files = [...new Set(folders.reverse())]
    .reverse()
    .flatMap((f) => [join(f, 'settings.json'), join(f, 'settings.local.json')])
  const overrides = {}
  const rules = []
  for (const file of files) {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') continue
      throw err
    }
    let s
    try {
      s = JSON.parse(text.replace(/^\ufeff/, ''))
    } catch {
      throw new Error(`cannot read ${file}, so there is no telling which skills it bars from the model`)
    }
    Object.assign(overrides, s?.skillOverrides)
    for (const kind of ['deny', 'ask'])
      for (const rule of s?.permissions?.[kind] || []) {
        const m = /^Skill(?:\((?:skill:)?\/?(.*)\))?$/.exec(rule)
        if (m) rules.push({ text: `permissions.${kind} ${rule}`, match: glob(m[1] || '*') })
      }
  }
  return { overrides, rules }
}

// `Skill(deploy *)` and `Skill(deploy:*)` take any arguments, so both reach the
// bare name.
function glob(pattern) {
  const parts = pattern.replace(/[ :]\*$/, '*').split('*')
  return new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
}

// What bars the skill from the model, or null. A skill answers to its folder
// name and to the name in its header. `hidden` says whether the catalog drops
// it: a permission rule stops the call but leaves the entry where it is.
export function barredBy({ dir, name, header }, { overrides, rules }) {
  if (headerBars(header)) return { why: KEY, hidden: true }
  const names = [...new Set([name, dir])]
  for (const n of names)
    if (['user-invocable-only', 'off'].includes(overrides[n])) return { why: `skillOverrides: ${overrides[n]}`, hidden: true }
  const rule = rules.find((r) => names.some((n) => r.match.test(n)))
  return rule ? { why: rule.text, hidden: false } : null
}

// Parts of a skill that only work when Claude Code loads it.
export function needsLoader({ meta, body, path }) {
  const why = []
  if (existsSync(join(path, '.claude-plugin', 'plugin.json'))) why.push('.claude-plugin')
  if (meta.context === 'fork') why.push('context: fork')
  for (const k of ['disallowed-tools', 'hooks', 'paths']) if (k in meta) why.push(k)
  if (/(^|\s)!`[^`]/.test(body) || body.includes('```!')) why.push('commands that run while it loads')
  return why
}

// Lost behind a router too, but nothing breaks: Claude Code asks before it uses
// the tool, or keeps the session's model and effort.
export const conveniences = ({ meta }) => ['allowed-tools', 'model', 'effort'].filter((k) => k in meta)
