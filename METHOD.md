# Converting a flat catalog

## 1. Measure first

```bash
./measure.sh ~/.claude/skills
```

If the catalog is under a few thousand bytes this is not your problem and you should stop here.

## 2. Find every root

The number of skills you think you have and the number the model sees are usually different. Skills arrive from more than one directory, and some of those directories belong to other tools.

In my case `opencode` was scanning `~/.agents/skills/**` as a second root, which is how a catalog of 12 entries presented as 103. Fixed by pinning the roots explicitly in `~/.config/opencode/opencode.jsonc`:

```jsonc
{
  "skills": { "paths": ["~/.claude/skills"] }
}
```

I also set `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`, and that was the weak part. An environment variable holds only as long as every process in the chain passes it on. In November a launcher relaunched its child with a cleaned environment and the variable was gone. The listing went from 32 entries to 126 and stayed there for more than a day. Nothing failed and nothing logged an error. Every request carried 95,000 characters of skill descriptions.

Three changes came out of that:

- Keep the switch where a relaunch cannot lose it. If you own the harness, make the short catalog the default in code. If you do not, put it in the config file. The way back is a line in the config too, never a variable.
- Hold the catalog to an accepted list of names and check it every night. Mine files on any skill that arrived, any router that dropped out, descriptions that grew more than 500 characters past what was accepted, and a ceiling of 18 entries and 16,000 characters. A count budget with headroom lets skills in one at a time.
- Check how deep the harness walks each root. Mine walked recursively and listed 19 skills a desktop app had synced into a subfolder, so the listing was already at 32 before the switch was lost. One level deep is enough for a catalog of routers.

Check for symlinks before you plan any file moves. 51 of my 95 skill folders were symlinks into `~/.agents/skills` and a second skills folder, which are repos I do not own. Those cannot be copied into a router's `refs/` without forking someone else's work, so routers point at them rather than absorbing them.

## 3. Group by trigger, not by topic

The instinct is to group by subject matter. The thing that matters is whether one description can carry the trigger vocabulary for the whole group without becoming ambiguous against its neighbours.

Seven routers came out of 89 skills:

| router | absorbs |
|---|---|
| `design-ui` | anti-slop gating, brand tokens, UI/UX, critique, website build and audit, chat UI, screenshot replication, images, video, visual reports |
| `growth-seo` | every `*-cro` skill, SEO audit, schema, site architecture, programmatic SEO, A/B testing, analytics, ASO, pricing, referral, churn, launch, ads |
| `outreach-sales` | cold email, sequences, deliverability, the lead lifecycle, client delivery, sales enablement, contract prep, revops |
| `writing-copy` | copywriting, editing, content strategy, social, marketing psychology, prose scoring |
| `research` | the deep-research routes and the due-diligence report engine |
| `infra-meta` | orchestration, multi-model council, subagent delegation, browser automation, shipping discipline |
| one for my own tools | the personal CLI, session housekeeping, calendar, notifications |

Three skills stayed unrouted because they are loaded reflexively rather than by category, and burying them behind a router would add a hop to the most frequent path.

Leave out every skill its owner barred from the model: `disable-model-invocation: true` in the header, `skillOverrides` or a `Skill(...)` permission rule in the settings. Behind a router the model reads the moved file itself, so the bar is gone and nothing says so. The owner loses `/name` at the same time. The first version of the tool in this repo got this wrong.

Leave out skills that need Claude Code to load them, too: `context: fork`, `disallowed-tools`, `hooks`, `paths`, and commands that run at load. Those settings do nothing in a file the model opens on its own.

## 4. Write the router body as pointers

The body is a table. Each row names a skill, one line on when it applies, and the path to read.

Keep it short. The body is the thing that loads when the router fires, so a bloated body reintroduces the cost you just removed, only later.

## 5. Move, do not delete

```bash
mkdir -p ~/.claude/skills-lib
mv ~/.claude/skills/<skill> ~/.claude/skills-lib/<skill>
```

`skills-lib` is not a skills root, so nothing in it reaches the catalog. Everything is still on disk, still readable by path, and the control arm of any future benchmark is a single `mv` away.

## 6. Project-scope what is project-specific

84 Swift skill bodies totalling 1.34 MB were global for no reason. Moving them to a project-scoped `swift-ios` router in the two repos that use Swift removed ~52 KB and 84 entries from the global catalog outright, which is a bigger win than routing them would have been.

If a skill only applies inside one repo, scope it there. That beats routing.

## 7. Measure again

```bash
./measure.sh ~/.claude/skills
```

Then benchmark accuracy. `rescore.mjs` scores it from saved session transcripts, and [`BENCHMARK.md`](BENCHMARK.md) has the result plus what it does not cover.
