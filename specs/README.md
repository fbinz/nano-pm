# Allium specs

Behavioural specs for nano-pm in [Allium](https://juxt.github.io/allium/), distilled
from the code. They describe what the system does, not how.

| File | Covers |
|---|---|
| `workspace.allium` | Workspaces, roles, people, teams, invitations, workspace settings |
| `planning.allium` | Projects, tasks, dependencies and cascade, milestones, project journal |
| `workload.allium` | Workload eligibility, check-ins, reports, categories, PM overview |
| `notifications.allium` | Activity log, Teams milestone summaries and delivery, follows, public roadmap |

Excluded on purpose: GitLab integration, MCP interface, the retired Idea model.
Each file's header lists its full scope. Unresolved questions about intended
behaviour are recorded as `open question` declarations at the end of each file.

## Checking

Run `just specs`, not plain `allium check`. The wrapper (`check.py`) runs
`allium check specs/*.allium` and fails only on warnings or errors that are not in
`known-diagnostics.json`. It also prints baseline entries that no longer
match: once a checker bug is fixed upstream, remove the entry and the workaround
comment that points to it.

## Known checker issues (allium 3.7.2)

allium has no inline suppression, so known false positives are listed in
`known-diagnostics.json`. Each entry has a reason, and each workaround in the
specs has a comment that names its issue.

| Issue | Effect | What we do |
|---|---|---|
| [allium-tools#18](https://github.com/juxt/allium-tools/issues/18): closed, but regressed in 3.7.2 and the regression is not reported | A status value shared by two entities (`cancelled` on `NotificationBatch` and `TeamsDelivery`) is credited to only one of them, so its transitions are reported as never produced | Keep the name, which matches the code. Baseline the 4 warnings |
| [allium-tools#137](https://github.com/juxt/allium-tools/issues/137) (open) | A field named like a `use` alias (`workspace.teams_webhook_url`) is an error, because it is read as the import | Write `this.workspace.…` |
| Not reported, related to [allium-tools#142](https://github.com/juxt/allium-tools/issues/142) | Any field access on an optional trigger parameter (`x?` … `x.field`) is `undefinedBinding`, even behind a null check | Use a membership test instead, e.g. `x = null or x in (Projects where workspace = …)` (see `UpdateTask`) |
| Not reported | Calling another entity's parameterised derived value from inside a derived value (`project.led_by(u)` in `Task`) is `unknownField`. Calls from rules and surfaces are accepted | Repeat the condition inline, with a comment to keep the two in step (see `Task.editable_by`) |
| Language limitation, not a bug | Enums and values used only as trigger-parameter or derived-value types are reported as unused, because those cannot carry types | Baseline the warnings |
