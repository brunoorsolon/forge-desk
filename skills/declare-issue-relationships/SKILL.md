---
name: declare-issue-relationships
description: Use when creating or editing issues. Declare blockers and parent relationships as explicit, consistent lines in the issue body.
---

# Declaring issue relationships

Write each relationship on its own line in the issue body.

- **Blockers:** Declare dependencies on the blocked issue: `Blocked by: [#12, owner/repo#4]`.
- **Parent:** Declare hierarchy on the child issue: `Parent: [#71]`. A parent relationship does not imply a blocker.
- **References:** Inside the brackets, use `#N` for the same repository, `owner/repo#N`, or an issue URL on the tracker’s own host.
- **Notes:** Put any explanation after the closing `]`.
- **Location:** Keep relationships in the issue body, not comments, so they remain easy to find and maintain.
- **Sections:** Reserve headings such as `Dependencies`, `Blocked by`, `Depends on`, `Requires`, and `Blocks` for relationship lines. Put other context and unrelated issue links elsewhere.

## Example

```md
## What

Add the export command.

## Relations

- Parent: [#71] the spec this belongs to
- Blocked by: [#12, owner/repo#4] both must land first
```
