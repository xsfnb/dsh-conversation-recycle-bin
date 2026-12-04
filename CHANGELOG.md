# Changelog

All notable changes to this project. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] — 2026-12-04

First public release.

### Added

- Sidebar trash button on every conversation row (two clicks: the first turns the
  icon red and starts a 4 s confirmation window).
- **Settings → Conversation recycle bin**: countdown per entry, restore, delete
  one permanently, empty the bin, purge expired entries, reload-page affordance
  after a restore.
- 7-day retention (`expiresAt = trashedAt + retentionDays`), swept at activation
  and every 30 minutes while the Host runs.
- Agent tool `conversation_recycle_bin` with `list` / `delete` / `restore` /
  `purge` / `purge_expired` / `empty`; destructive actions require `confirm: true`.
- Refusals carry a stable code and a sentence: `session/live` and
  `trash/duplicate` answer 409, `*/not-found` 404, `persistence/unsupported` 415,
  a malformed request 400, a missing `x-dsh-plugin` header 403.
- Compatibility self-check on every Host start: required seam probes, a
  `compat.json` stamp per release, and a fail-closed refusal (409
  `plugin/incompatible`) instead of a half-working plugin after a DSH update.
- Moves the session directory with `rename()` — never deletes in place, never
  rewrites `workspace.json`.
- Bilingual UI (zh/en) following the Client locale service.

### Fixed

- The trash button is no longer offered for the conversation open in the main
  view (`useSessionRetainInfo(...).retainedBy.mainView`), which the Host refuses
  to move.
- A refused action used to surface as a bare `HTTP 400`; the page now shows the
  Host's own message and maps known codes to an actionable sentence.
