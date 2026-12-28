// Reads a skills root the way Claude Code reads it, and prices it.
//
// Only the YAML frontmatter of each SKILL.md reaches the system prompt, and it
// reaches it on every turn. Bodies are read on demand. So the number that
// matters is the sum of the frontmatter blocks, not the sum of the files. This
// module is the Node port of measure.sh, plus the parsing the planner needs.
//
// A skill the model cannot see costs nothing per turn, so it is named and left
// out of the sum: one its owner barred, or one that waits for a matching file.

import { readdirSync, readFileSync, statSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { barredBy, conveniences, headerLines, needsLoader, readSettings } from './marks.mjs'

// ~3.6 bytes per token is the observed ratio for English prose plus YAML keys.
// Deliberately conservative; the real tokenizer usually lands slightly lower.
export const BYTES_PER_TOKEN = 3.6

export const tokens = (bytes) => Math.round(bytes / BYTES_PER_TOKEN)

// Everything between the first `---` and the next one. Byte-exact, because the
// byte count is the whole point.
function splitFrontmatter(text) {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { frontmatter: '', body: text }
  const end = lines.findIndex((l, i) => i > 0 && l.trimEnd() === '---')
  // Claude Code reads a file without a closing line as plain text. Its owner
  // may still have written a mark into it, so the mark is looked for in all of it.
  if (end === -1) return { frontmatter: '', body: text, unclosed: lines.join('\n') }
  return {
    frontmatter: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n'),
  }
}

// Minimal YAML: top-level `key: value` with folded continuations. Skills only
// ever carry a handful of scalar keys, so a full parser would be dead weight.
function parseFrontmatter(fm) {
  const out = {}
  let key = null
  for (const line of headerLines(fm)) {
    const m = /^["']?([A-Za-z_][\w-]*)["']?\s*:(?:\s(.*))?$/.exec(line)
    if (m) {
      key = m[1]
      out[key] = (m[2] || '').trim()
    } else if (key && /^\s+\S/.test(line)) {
      out[key] += ' ' + line.trim()
    }
  }
  for (const k of Object.keys(out)) out[k] = scalar(out[k].trim())
  return out
}

function scalar(v) {
  if (/^"(?:[^"\\]|\\.)*"/.test(v)) {
    try {
      return JSON.parse(/^"(?:[^"\\]|\\.)*"/.exec(v)[0])
    } catch {
      return v.slice(1, v.lastIndexOf('"'))
    }
  }
  if (/^'(?:[^']|'')*'/.test(v)) return /^'((?:[^']|'')*)'/.exec(v)[1].replaceAll("''", "'")
  // `|` and `>` open a block; they are not part of the text. Outside a block a
  // `#` behind a space starts a comment.
  const block = /^[|>][+-]?\d?[+-]?(?:\s+|$)/
  if (block.test(v)) return v.replace(block, '')
  return v.replace(/(^|\s+)#.*$/, '').replace(/^["']|["']$/g, '')
}

export function readSkill(dir, name, settings) {
  const file = join(dir, 'SKILL.md')
  let text
  try {
    if (!statSync(file).isFile()) return null
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const { frontmatter, body, unclosed } = splitFrontmatter(text)
  const meta = parseFrontmatter(frontmatter)
  const called = meta.name || name
  const bar = barredBy({ dir: name, name: called, header: unclosed || frontmatter }, settings)
  const nameOnly = (settings.overrides[called] ?? settings.overrides[name]) === 'name-only'
  return {
    name: called,
    dir: name,
    path: dir,
    description: meta.description || '',
    // The catalog entry is the frontmatter block itself. Buffer.byteLength,
    // not .length, because descriptions carry non-ASCII more often than you
    // would guess.
    catalogBytes: Buffer.byteLength(nameOnly ? called : frontmatter, 'utf8'),
    listed: !bar?.hidden && !('paths' in meta),
    barred: bar?.why ?? null,
    needsLoader: needsLoader({ meta, body, path: dir }),
    conveniences: conveniences({ meta }),
    fileBytes: Buffer.byteLength(text, 'utf8'),
    isSymlink: lstatSync(dir).isSymbolicLink(),
  }
}

export function scan(root, settings = readSettings(root)) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    throw new Error(`cannot read skills root: ${root}`)
  }
  const skills = []
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue
    const s = readSkill(join(root, e.name), e.name, settings)
    if (s) skills.push(s)
  }
  return skills.sort((a, b) => b.catalogBytes - a.catalogBytes)
}

export function measure(root) {
  const skills = scan(root)
  const listed = skills.filter((s) => s.listed)
  const catalogBytes = listed.reduce((n, s) => n + s.catalogBytes, 0)
  const bodyBytes = skills.reduce((n, s) => n + s.fileBytes, 0)
  return {
    root,
    entries: listed.length,
    catalogBytes,
    catalogTokens: tokens(catalogBytes),
    bodyBytes,
    meanEntry: listed.length ? Math.round(catalogBytes / listed.length) : 0,
    largest: listed[0] ? { name: listed[0].dir, bytes: listed[0].catalogBytes } : null,
    unlisted: skills.filter((s) => !s.listed).map((s) => ({ dir: s.dir, why: s.barred || 'paths' })),
    symlinks: skills.filter((s) => s.isSymlink).length,
    skills,
    // Every name in the root, skill or not: a folder someone has started but
    // not given a SKILL.md yet still owns its name.
    occupied: readdirSync(root),
  }
}
