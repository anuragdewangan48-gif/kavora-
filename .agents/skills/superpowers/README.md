# Superpowers skills

Partially vendored from [`obra/superpowers`](https://github.com/obra/superpowers) at commit `22f0b463e7a5e579904dd6211a520321035526f7`.

Only the individual skills this repository actually uses are kept:

- `test-driven-development`
- `systematic-debugging`
- `verification-before-completion`

The upstream workflow skills (`using-superpowers`, `brainstorming`, `writing-plans`, `executing-plans`, `subagent-driven-development`, `dispatching-parallel-agents`, `requesting-code-review`, `receiving-code-review`, `finishing-a-development-branch`, `using-git-worktrees`, `writing-skills`, `diagnosing-superpowers`) were removed: they build an artificial multi-agent pipeline (per-task implementer and reviewer subagents, repeated plan/approval loops, mandatory skill invocation before any response) that does not match how work is done here. One agent executes the task directly, following `AGENTS.md`.

Keep the upstream license in this directory. Skills live in `.agents/skills/` so the agent skill loader discovers them. To add or refresh a skill, review the upstream change at a specific commit and copy only that skill.
