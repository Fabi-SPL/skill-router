// The README promises that nothing is deleted and that revert puts it all back.
// These tests hold the command line to that, on made up skill folders.
//
//   node --test test/revert-safety.test.mjs
//
// SKILL_ROUTER_SRC points the tests at another checkout (to show them failing on
// an older one). SKILL_ROUTER_TMP is where the fixtures are made; default is the
// OS temp folder.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, mkdtempSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const SRC = process.env.SKILL_ROUTER_SRC
  ? resolve(process.env.SKILL_ROUTER_SRC)
  : fileURLToPath(new URL('..', import.meta.url))
const BIN = join(SRC, 'bin', 'skill-router.mjs')
const TMP = process.env.SKILL_ROUTER_TMP ? resolve(process.env.SKILL_ROUTER_TMP) : tmpdir()

// Seven skills that cluster into one router, two seo skills and one loner.
const SKILLS = {
  'cold-email': 'Write cold email outreach to leads, subject lines, email sequences for sales prospects.',
  'email-sequence': 'Plan an email sequence of outreach follow ups to sales leads and prospects.',
  'lead-replies': 'Answer replies from leads to sales outreach email, classify interested prospects.',
  'lead-scraper': 'Scrape leads and prospects for sales outreach email lists.',
  'lead-magnets': 'Draft lead magnets that bring sales leads into the outreach email funnel.',
  'sales-enablement': 'Sales decks and outreach email templates for prospects and leads.',
  revops: 'Sales pipeline for leads, outreach email reporting, prospects in the CRM.',
  'seo-audit': 'Audit a site for search ranking, meta tags, sitemap.',
  'seo-content': 'Write content for search ranking and keywords.',
  weather: 'Look up the weather forecast for a city.',
}
const MORE_SEO = Object.fromEntries(
  [1, 2, 3].map((n) => [`seo-${n}`, `Search ranking, keywords, sitemap and meta tags for site seo ${n}.`]),
)

function skill(root, name, description, body = `Body of ${name}, the instructions a model reads on invoke.`) {
  mkdirSync(join(root, name), { recursive: true })
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n${body}\n`)
  writeFileSync(join(root, name, 'notes.txt'), `extra notes for ${name}\n`)
}

function fixture(extra = {}) {
  mkdirSync(TMP, { recursive: true })
  const dir = mkdtempSync(join(TMP, 'sr-'))
  const root = join(dir, 'skills')
  for (const [name, description] of Object.entries({ ...SKILLS, ...extra })) skill(root, name, description)
  return { dir, root, lib: join(dir, 'skills-lib') }
}

// Every file under a folder with its sha1, paths relative and with forward slashes.
function tree(root) {
  const out = {}
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out[relative(root, p).split('\\').join('/')] = createHash('sha1').update(readFileSync(p)).digest('hex')
    }
  }
  if (existsSync(root)) walk(root)
  return out
}

const skillFiles = (d) => Object.keys(tree(d)).filter((p) => p.endsWith('SKILL.md'))
const planOf = (dir, name = 'router-plan.json') => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const leadRouter = (plan) => plan.routers.find((r) => r.members.some((m) => m.dir === 'cold-email'))

function cli(cwd, ...args) {
  // The fixture is the home folder, so no test can reach the user's own skills
  // or read the user's settings.
  const env = { ...process.env, HOME: cwd, USERPROFILE: cwd, CLAUDE_CONFIG_DIR: join(cwd, 'no-config') }
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

test('plan, apply and revert give the same files back', () => {
  const f = fixture()
  const before = tree(f.root)
  assert.equal(cli(f.dir, 'plan', f.root).code, 0)
  assert.ok(leadRouter(planOf(f.dir)), 'the plan drafts a router for the email skills')
  const a = cli(f.dir, 'apply', 'router-plan.json', '--yes')
  assert.equal(a.code, 0, a.out)
  assert.notDeepEqual(tree(f.root), before)
  const r = cli(f.dir, 'revert', f.root)
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(tree(f.root), before)
  assert.deepEqual(skillFiles(f.lib), [])
})

test('a skill added under the router name after plan is neither overwritten nor deleted', () => {
  const f = fixture()
  cli(f.dir, 'plan', f.root)
  const name = leadRouter(planOf(f.dir)).name
  skill(f.root, name, 'My own hand written skill.', 'MY OWN BODY, three weeks of work')
  writeFileSync(join(f.root, name, 'examples.md'), 'my examples\n')
  const before = tree(f.root)

  const a = cli(f.dir, 'apply', 'router-plan.json', '--yes')
  assert.match(readFileSync(join(f.root, name, 'SKILL.md'), 'utf8'), /MY OWN BODY/, 'apply wrote over the skill')
  assert.notEqual(a.code, 0, 'apply should refuse a stale plan whose router name is taken')
  if (a.code === 0) cli(f.dir, 'revert', f.root)
  assert.deepEqual(tree(f.root), before)
})

test('a folder without SKILL.md under the drafted name is not taken by the router', () => {
  const f = fixture()
  cli(f.dir, 'plan', f.root)
  const drafted = leadRouter(planOf(f.dir)).name
  rmSync(join(f.dir, 'router-plan.json'))
  mkdirSync(join(f.root, drafted))
  writeFileSync(join(f.root, drafted, 'draft.md'), 'draft I am still writing\n')
  const before = tree(f.root)

  assert.equal(cli(f.dir, 'plan', f.root).code, 0)
  const a = cli(f.dir, 'apply', 'router-plan.json', '--yes')
  assert.equal(readFileSync(join(f.root, drafted, 'draft.md'), 'utf8'), 'draft I am still writing\n')
  if (a.code === 0) cli(f.dir, 'revert', f.root)
  assert.deepEqual(tree(f.root), before)
  assert.notEqual(leadRouter(planOf(f.dir)).name, drafted, 'a fresh plan names the router around the folder')
})

test('two apply rounds revert all the way back', () => {
  const f = fixture(MORE_SEO)
  const before = tree(f.root)
  cli(f.dir, 'plan', f.root, '--min-size', '6')
  assert.equal(cli(f.dir, 'apply', 'router-plan.json', '--yes').code, 0)
  cli(f.dir, 'plan', f.root)
  assert.ok(planOf(f.dir).routers.length >= 1, 'round two has something to route')
  assert.equal(cli(f.dir, 'apply', 'router-plan.json', '--yes').code, 0)

  const r = cli(f.dir, 'revert', f.root)
  assert.equal(r.code, 0, r.out)
  assert.deepEqual(tree(f.root), before)
  assert.deepEqual(skillFiles(f.lib), [])
})

test('options take their values and leave the root alone', () => {
  const f = fixture()
  const r = cli(f.dir, 'plan', '--out', 'mine.json', '--threshold', '0.2', f.root)
  assert.equal(r.code, 0, r.out)
  const p = planOf(f.dir, 'mine.json')
  assert.equal(p.settings.threshold, 0.2)
  assert.equal(resolve(p.root), resolve(f.root))
  assert.notEqual(cli(f.dir, 'plan', f.root, '--threshold', 'abc').code, 0, 'a threshold that is no number is refused')
})

test('the router names each skill by its full path in the library', () => {
  const f = fixture()
  cli(f.dir, 'plan', f.root)
  assert.equal(cli(f.dir, 'apply', 'router-plan.json', '--yes').code, 0)
  const r = leadRouter(planOf(f.dir))
  const md = readFileSync(join(f.root, r.name, 'SKILL.md'), 'utf8')
  const lib = f.lib.split('\\').join('/')
  for (const m of r.members) assert.ok(md.includes(`${lib}/${m.dir}/SKILL.md`), `${m.dir} is named by its full path`)
})

test('revert keeps a file added to a router folder after apply', () => {
  const f = fixture()
  cli(f.dir, 'plan', f.root)
  assert.equal(cli(f.dir, 'apply', 'router-plan.json', '--yes').code, 0)
  const name = leadRouter(planOf(f.dir)).name
  writeFileSync(join(f.root, name, 'my-notes.md'), 'written after apply\n')

  const r = cli(f.dir, 'revert', f.root)
  assert.equal(r.code, 0, r.out)
  assert.ok(existsSync(join(f.root, name, 'my-notes.md')), 'my-notes.md survives revert')
  for (const s of Object.keys(SKILLS)) assert.ok(existsSync(join(f.root, s, 'SKILL.md')), `${s} is back`)
})
