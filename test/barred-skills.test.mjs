// A skill its owner barred from the model must never end up behind a router,
// and must stay byte for byte where it was. Six invented skills, two of them
// marked `disable-model-invocation: true`: a production deploy and a rollback.
//
//   node --test test/barred-skills.test.mjs
//
// SKILL_ROUTER_SRC points the tests at another checkout, SKILL_ROUTER_TMP says
// where the fixtures are made; see revert-safety.test.mjs.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve, relative } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const SRC = process.env.SKILL_ROUTER_SRC
  ? resolve(process.env.SKILL_ROUTER_SRC)
  : fileURLToPath(new URL('..', import.meta.url))
const BIN = join(SRC, 'bin', 'skill-router.mjs')
const TMP = process.env.SKILL_ROUTER_TMP ? resolve(process.env.SKILL_ROUTER_TMP) : tmpdir()

const MARK = 'disable-model-invocation: true'
const SKILLS = {
  'deploy-production': ['Deploy the shop release to the production server.', MARK],
  'rollback-release': ['Roll the production server back to the last shop release.', MARK],
  'deploy-staging': ['Deploy the shop release to the staging server.'],
  'release-notes': ['Write the release notes for a shop release before the deploy.'],
  'server-logs': ['Read the production server logs of the last release.'],
  'server-status': ['Check the status of the production server after a deploy of the shop release.'],
}

const text = (name, description, mark = '', body = 'Do the work.') =>
  `---\nname: ${name}\ndescription: ${description}\n${mark ? `${mark}\n` : ''}---\n\n${body}\n`

function put(root, name, content) {
  mkdirSync(join(root, name), { recursive: true })
  writeFileSync(join(root, name, 'SKILL.md'), content)
}

function fixture(t, extra = {}) {
  mkdirSync(TMP, { recursive: true })
  const dir = mkdtempSync(join(TMP, 'sr-barred-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, '.claude', 'skills')
  for (const [name, [description, mark, body]] of Object.entries(SKILLS)) put(root, name, text(name, description, mark, body))
  for (const [name, content] of Object.entries(extra)) put(root, name, content)
  return { dir, root, lib: join(dir, '.claude', 'skills-lib') }
}

// The user's own settings must not reach a test, and no test may reach the
// user's own skills: the fixture is the home folder, so the catalog a command
// falls back to is the one in the fixture, in every version under test.
function cli(dir, ...args) {
  return cliIn(dir, dir, ...args)
}

function cliIn(cwd, dir, ...args) {
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: join(dir, 'no-config') }
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

function ok(dir, ...args) {
  const r = cli(dir, ...args)
  assert.equal(r.code, 0, `${args[0]} failed: ${r.err}`)
  return r
}

const planOf = (dir) => JSON.parse(readFileSync(join(dir, 'router-plan.json'), 'utf8'))
const routed = (p) => p.routers.flatMap((r) => r.members.map((m) => m.dir))
const file = (root, name) => readFileSync(join(root, name, 'SKILL.md'), 'utf8')
const settings = (dir, content, name = 'settings.json') => writeFileSync(join(dir, '.claude', name), JSON.stringify(content))

function tree(root) {
  const out = {}
  for (const e of readdirSync(root, { recursive: true, withFileTypes: true }))
    if (e.isFile()) out[relative(root, join(e.parentPath ?? e.path, e.name))] = readFileSync(join(e.parentPath ?? e.path, e.name), 'utf8')
  return out
}

test('a barred skill stays where it is, in no router, and is named with the reason', (t) => {
  const { dir, root } = fixture(t)
  const before = tree(root)
  const said = ok(dir, 'plan', root).out
  const p = planOf(dir)
  assert.deepEqual(routed(p).sort(), ['deploy-staging', 'release-notes', 'server-logs', 'server-status'])
  assert.deepEqual(
    p.leftAlone.map((s) => [s.dir, s.barred, s.why]).sort(),
    [['deploy-production', true, 'disable-model-invocation'], ['rollback-release', true, 'disable-model-invocation']],
  )
  assert.match(said, /barred them from the model:\s+.*(deploy-production|rollback-release)/)

  ok(dir, 'apply', '--yes')
  for (const name of ['deploy-production', 'rollback-release']) {
    assert.equal(file(root, name), before[join(name, 'SKILL.md')])
    for (const r of p.routers) assert.ok(!file(root, r.name).includes(name), `${name} is named in router ${r.name}`)
  }
  ok(dir, 'revert', root)
  assert.deepEqual(tree(root), before)
})

// Each row is how Claude Code 2.1.352 reads it, asked one by one: true means it
// hides the skill from the model. The three rows above the typos are valid YAML
// that was not asked. The two typos are the exception. Claude Code lists those
// skills, but what their owner wanted is plain, so they stay too.
const FORMS = {
  'True': [true, 'disable-model-invocation: True'],
  '"true" in quotes': [true, 'disable-model-invocation: "true"'],
  'a comment behind it': [true, 'disable-model-invocation: true # only me'],
  'yes': [true, 'disable-model-invocation: yes'],
  'ON': [true, 'disable-model-invocation: ON'],
  '1': [true, 'disable-model-invocation: 1'],
  'the key in quotes': [true, '"disable-model-invocation": true'],
  'Windows line ends': [true, MARK, (s) => s.replaceAll('\n', '\r\n')],
  'a byte order mark': [true, MARK, (s) => `\ufeff${s}`],
  'a space behind the closing line': [true, MARK, (s) => s.replace('\n---\n\n', '\n--- \n\n')],
  'a description over two lines': [true, MARK, (s) => s.replace('Deploy the', '>\n  Deploy the')],
  'a colon that breaks the header': [true, MARK, (s) => s.replace('Deploy the', 'For releases. Covers: the')],
  'the header as one map': [true, '', () => `---\n{name: deploy-production, description: Deploy the shop release to production, ${MARK}}\n---\n\nGo.\n`],
  'every line indented': [true, MARK, (s) => s.replace(/^(?=name|desc|disable)/gm, '  ')],
  'a comment above one map': [true, '', () => `---\n# mine\n{name: deploy-production, description: Deploy the shop release to production, ${MARK}}\n---\n\nGo.\n`],
  'a question mark key': [true, '? disable-model-invocation\n: true'],
  'a typo, no space after the colon': [true, 'disable-model-invocation:true'],
  'a typo, no closing line': [true, MARK, (s) => s.replace('\n---\n\n', '\n\n')],
  'false': [false, 'disable-model-invocation: false'],
  'no mark': [false, ''],
  'the mark in the body only': [false, '', (s) => `${s}\n${MARK}\n`],
  'the mark under metadata': [false, `metadata:\n  ${MARK}`],
}
for (const [form, [barred, mark, change]] of Object.entries(FORMS))
  test(`header with ${form}: ${barred ? 'left alone' : 'routed'}`, (t) => {
    const plain = text('deploy-production', SKILLS['deploy-production'][0], mark)
    const { dir, root } = fixture(t, { 'deploy-production': change ? change(plain) : plain })
    ok(dir, 'plan', root)
    assert.equal(routed(planOf(dir)).includes('deploy-production'), !barred)
  })

test('settings bar a skill as well: skillOverrides and Skill permission rules', (t) => {
  const { dir, root } = fixture(t)
  settings(dir, {
    skillOverrides: { 'release-notes': 'off', 'server-logs': 'user-invocable-only' },
    permissions: { deny: ['Bash(rm *)', 'Skill(deploy-staging *)'], ask: ['Skill(server-status)'] },
  })
  ok(dir, 'plan', root)
  const p = planOf(dir)
  assert.deepEqual(routed(p), [])
  assert.deepEqual(Object.fromEntries(p.leftAlone.filter((s) => !(s.dir in SKILLS && SKILLS[s.dir][1])).map((s) => [s.dir, s.why])), {
    'release-notes': 'skillOverrides: off',
    'server-logs': 'skillOverrides: user-invocable-only',
    'deploy-staging': 'permissions.deny Skill(deploy-staging *)',
    'server-status': 'permissions.ask Skill(server-status)',
  })
})

test('the local settings file has the last word, and an unreadable one stops the plan', (t) => {
  const { dir, root } = fixture(t)
  settings(dir, { skillOverrides: { 'server-logs': 'off' } })
  settings(dir, { skillOverrides: { 'server-logs': 'on' } }, 'settings.local.json')
  ok(dir, 'plan', root)
  assert.ok(routed(planOf(dir)).includes('server-logs'))

  writeFileSync(join(dir, '.claude', 'settings.json'), '{ "skillOverrides": ')
  const r = cli(dir, 'plan', root)
  assert.equal(r.code, 1)
  assert.match(r.err, /settings\.json/)
})

test('settings bar a skill by the name in its header, however that is written', (t) => {
  const { dir, root } = fixture(t)
  settings(dir, { skillOverrides: { 'ship-it': 'off' } })
  const words = SKILLS['deploy-staging'][0]
  for (const header of [`name: ship-it # only me\ndescription: ${words}`, `{name: ship-it, description: ${words}}`, `name:\n  ship-it\ndescription: ${words}`]) {
    put(root, 'deploy-staging', `---\n${header}\n---\n\nGo.\n`)
    ok(dir, 'plan', root)
    assert.ok(!routed(planOf(dir)).includes('deploy-staging'), header)
  }
})

test('a bar in the project you run it in, or in a folder above the skills, counts', (t) => {
  const bar = { skillOverrides: { 'server-logs': 'user-invocable-only' }, permissions: { deny: ['Skill(/deploy-staging)'] } }
  const { dir, root } = fixture(t)
  const project = join(dir, 'other-project')
  mkdirSync(join(project, '.claude'), { recursive: true })
  writeFileSync(join(project, '.claude', 'settings.local.json'), JSON.stringify(bar))
  const r = cliIn(project, dir, 'plan', root)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(planOf(project).leftAlone.map((s) => s.dir).sort(), ['deploy-production', 'deploy-staging', 'rollback-release', 'server-logs'])

  const mono = join(dir, 'mono')
  mkdirSync(join(mono, '.claude'), { recursive: true })
  settings(mono, bar)
  const web = join(mono, 'packages', 'web', '.claude', 'skills')
  for (const [name, [description]] of Object.entries(SKILLS)) put(web, name, text(name, description))
  ok(dir, 'plan', web)
  assert.deepEqual(planOf(dir).leftAlone.map((s) => s.dir).sort(), ['deploy-staging', 'server-logs'])
})

test('a plan that spells a folder differently is refused, because the settings bar it by name', (t) => {
  const { dir, root } = fixture(t, { 'deploy-production': `---\ndescription: ${SKILLS['deploy-production'][0]}\n---\n\nGo.\n` })
  settings(dir, { skillOverrides: { 'deploy-production': 'off' } })
  ok(dir, 'plan', root)
  const p = planOf(dir)
  for (const spelled of ['./deploy-production', 'deploy-production/', 'Deploy-Production']) {
    const q = structuredClone(p)
    q.routers[0].members.push({ dir: spelled, description: '' })
    writeFileSync(join(dir, 'router-plan.json'), JSON.stringify(q))
    const r = cli(dir, 'apply')
    assert.equal(r.code, 1, spelled)
    assert.match(r.err, /no folder with exactly this name/)
  }
})

test('apply reads the header again: an old or hand written plan cannot move a barred skill', (t) => {
  const { dir, root } = fixture(t, { 'deploy-production': text('deploy-production', SKILLS['deploy-production'][0]) })
  ok(dir, 'plan', root)
  assert.ok(routed(planOf(dir)).includes('deploy-production'))
  put(root, 'deploy-production', text('deploy-production', SKILLS['deploy-production'][0], MARK))
  const before = tree(root)
  for (const args of [['apply'], ['apply', '--yes']]) {
    const r = cli(dir, ...args)
    assert.equal(r.code, 1)
    assert.match(r.err, /barred from the model by its owner: deploy-production/)
  }
  assert.deepEqual(tree(root), before)
})

test('a barred skill already behind a router is reported, and revert brings it back', (t) => {
  const { dir, root, lib } = fixture(t, { 'deploy-production': text('deploy-production', SKILLS['deploy-production'][0]) })
  ok(dir, 'plan', root)
  ok(dir, 'apply', '--yes')
  assert.ok(!cli(dir, 'measure', root).err.includes('WARNING'))
  // Its owner bars it now, in the only place where the file still is.
  put(lib, 'deploy-production', text('deploy-production', SKILLS['deploy-production'][0], MARK))
  for (const cmd of ['measure', 'plan']) assert.match(cli(dir, cmd, root).err, /WARNING[\s\S]*deploy-production[\s\S]*skill-router revert/)
  ok(dir, 'revert', root)
  assert.equal(file(root, 'deploy-production'), text('deploy-production', SKILLS['deploy-production'][0], MARK))
  ok(dir, 'plan', root)
  assert.ok(!routed(planOf(dir)).includes('deploy-production'))
})

test('the warning does not need the record of apply', (t) => {
  const { dir, root, lib } = fixture(t, { 'deploy-production': text('deploy-production', SKILLS['deploy-production'][0]) })
  ok(dir, 'plan', root)
  ok(dir, 'apply', '--yes')
  put(lib, 'deploy-production', text('deploy-production', SKILLS['deploy-production'][0], MARK))
  // What a second apply of the first version left behind: no first round.
  rmSync(join(root, '.skill-router-state.json'))
  assert.match(cli(dir, 'measure', root).err, /WARNING[\s\S]*deploy-production[\s\S]*move it back/)
})

test('without a readable record nothing moves', (t) => {
  const { dir, root } = fixture(t)
  ok(dir, 'plan', root)
  writeFileSync(join(root, '.skill-router-state.json'), '')
  const before = tree(root)
  const r = cli(dir, 'apply', '--yes')
  assert.equal(r.code, 1)
  assert.match(r.err, /skill-router-state\.json/)
  assert.deepEqual(tree(root), before)
})

test('--root names the catalog for every command, not only for apply', (t) => {
  const { dir, root: personal } = fixture(t)
  const other = join(dir, 'other', '.claude', 'skills')
  for (const [name, [description, mark, body]] of Object.entries(SKILLS)) put(other, name, text(name, description, mark, body))
  const before = { personal: tree(personal), other: tree(other) }
  ok(dir, 'plan', '--root', other)
  assert.equal(planOf(dir).root, other)
  ok(dir, 'apply', '--yes')
  assert.equal(JSON.parse(ok(dir, 'measure', '--root', other, '--json').out).root, other)
  ok(dir, 'revert', '--root', other)
  assert.deepEqual({ personal: tree(personal), other: tree(other) }, before)
})

test('measure counts what the model is shown, and names what it is not', (t) => {
  const { dir, root } = fixture(t, { 'server-logs': text('server-logs', SKILLS['server-logs'][0], 'paths: "logs/**"') })
  settings(dir, { skillOverrides: { 'release-notes': 'name-only' } })
  const m = JSON.parse(ok(dir, 'measure', root, '--json').out)
  const bytes = (n) => Buffer.byteLength(`name: ${n}\ndescription: ${SKILLS[n][0]}`)
  assert.equal(m.entries, 3)
  assert.equal(m.catalogBytes, bytes('deploy-staging') + bytes('server-status') + 'release-notes'.length)
  assert.deepEqual(m.unlisted.map((s) => s.dir).sort(), ['deploy-production', 'rollback-release', 'server-logs'])
  assert.match(ok(dir, 'measure', root).out, /not in the catalog\s+3/)
})

const LOADER = {
  'context: fork': ['context: fork # on its own\nagent: Explore'],
  'disallowed-tools': ['disallowed-tools: Bash'],
  'hooks': ['hooks:\n  PreToolUse:\n    - matcher: Bash'],
  'paths': ['paths:\n- "logs/**"'],
  'commands that run while it loads': ['', 'Status: !`git status`'],
}
for (const [why, [mark, body]] of Object.entries(LOADER))
  test(`a skill that needs Claude Code to load it stays (${why}), and can be routed by hand`, (t) => {
    const { dir, root } = fixture(t, { 'server-logs': text('server-logs', SKILLS['server-logs'][0], mark, body) })
    ok(dir, 'plan', root)
    const p = planOf(dir)
    assert.ok(!routed(p).includes('server-logs'))
    assert.deepEqual(p.leftAlone.find((s) => s.dir === 'server-logs'), { dir: 'server-logs', barred: false, why })

    p.routers[0].members.push({ dir: 'server-logs', description: SKILLS['server-logs'][0] })
    writeFileSync(join(dir, 'router-plan.json'), JSON.stringify(p))
    const said = ok(dir, 'apply', '--yes').out
    assert.ok(said.includes(`server-logs: ${why}`), said)
  })

test('a skill that is also a plugin stays', (t) => {
  const { dir, root } = fixture(t)
  mkdirSync(join(root, 'server-logs', '.claude-plugin'))
  writeFileSync(join(root, 'server-logs', '.claude-plugin', 'plugin.json'), '{}')
  ok(dir, 'plan', root)
  assert.equal(planOf(dir).leftAlone.find((s) => s.dir === 'server-logs')?.why, '.claude-plugin')
})

test('allowed-tools is routed, and apply says that it stops applying', (t) => {
  const { dir, root } = fixture(t, { 'server-logs': text('server-logs', SKILLS['server-logs'][0], 'allowed-tools: Read, Bash(tail *)') })
  ok(dir, 'plan', root)
  assert.ok(routed(planOf(dir)).includes('server-logs'))
  assert.match(ok(dir, 'apply').out, /server-logs: allowed-tools/)
})

test('a router header is two quoted strings, whatever its description holds', (t) => {
  const { dir, root } = fixture(t)
  ok(dir, 'plan', root)
  const p = planOf(dir)
  assert.match(p.routers[0].description, /Covers: /)
  p.routers[0].description += ' "Quoted", # no comment, Rücksprung: ja\nnext line'
  writeFileSync(join(dir, 'router-plan.json'), JSON.stringify(p))
  ok(dir, 'apply', '--yes')
  const lines = file(root, p.routers[0].name).split('\n')
  assert.deepEqual([lines[0], lines[3]], ['---', '---'])
  assert.equal(JSON.parse(lines[1].replace(/^name: /, '')), p.routers[0].name)
  assert.equal(JSON.parse(lines[2].replace(/^description: /, '')), p.routers[0].description)
})

// Claude Code runs !`command` and ```!command``` when it loads a skill's text.
const COMMANDS = {
  'inline': '|\n  Read the server logs of a shop release with !`tail -f log | grep shop` on the server',
  'in a fence': 'Read the server logs of a shop release ```!touch log | cat``` on the server',
  'behind a line break': JSON.stringify('Read the server logs of a shop release\n```!touch log | cat``` on the server'),
}
for (const [where, description] of Object.entries(COMMANDS))
  test(`a command in a description (${where}) cannot run or break the table in the router`, (t) => {
    const { dir, root } = fixture(t, { 'server-logs': text('server-logs', description) })
    ok(dir, 'plan', root)
    ok(dir, 'apply', '--yes')
    const router = file(root, planOf(dir).routers[0].name)
    const row = router.split('\n').find((l) => l.startsWith('| `server-logs`'))
    assert.ok(!/!`|`!/.test(router), router)
    assert.equal(row.match(/(?<!\\)\|/g).length, 4, row)
    assert.match(row, /\| Read the server logs.* on the server \|/)
  })
