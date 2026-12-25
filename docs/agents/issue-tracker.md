# Issue tracker: GitHub

Use `gh` in `Mrsmithz/pi-herdr-agents-lite`. The [Wayfinder map](https://github.com/Mrsmithz/pi-herdr-agents-lite/issues/1) is the index; decisions and supporting evidence belong on its child issues.

## Wayfinding operations

- Read the map with `gh issue view 1`. List children in map order with `gh api --paginate repos/Mrsmithz/pi-herdr-agents-lite/issues/1/sub_issues`.
- Check `gh issue view <n> --json state,assignees,blockedBy`. A ticket is ready when open, unassigned and no entry in `blockedBy.nodes` is open. Claim it with `gh issue edit <n> --add-assignee @me` before starting.
- For new questions, create children with `gh issue create --parent 1 --label wayfinder:<type> --title '...' --body-file <file>`. Once the issues exist, add native dependencies with `gh issue edit <n> --add-blocked-by <blocker>`.
- Record the resolution with `gh issue comment <n> --body-file <file>` before `gh issue close <n>`. Read the latest map body and append a linked, one-line decision under **Decisions so far** without overwriting concurrent edits.
