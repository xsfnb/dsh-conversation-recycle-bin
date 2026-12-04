# DSH Conversation Recycle Bin

[![CI](https://github.com/xsfnb/dsh-conversation-recycle-bin/actions/workflows/ci.yml/badge.svg)](https://github.com/xsfnb/dsh-conversation-recycle-bin/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-247bbf.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A5%200.2.0--0-2f6f4f.svg)](#compatibility)

A DeepSeek Harness (DSH) plugin that really deletes a local conversation — with an
undo window. Conversations are moved to a recycle bin, stay restorable for **7
days**, then a background sweep deletes them for good.

DSH ships **Archive** but no delete: archived conversations keep their bytes on
disk and come back into the list, and there is no "make this go away" action. This
bundle adds one, plus a Settings page that lists the bin with a countdown.

中文说明 → **[README.zh.md](README.zh.md)**

![The recycle bin panel](docs/preview.svg)

## Install

Requires DSH Desktop `>= 0.2.0-0` (declared as `engines.dsh`; an older DSH refuses
to install the bundle instead of loading it half-way).

```sh
git clone https://github.com/xsfnb/dsh-conversation-recycle-bin.git
```

1. In DSH open **Settings → Plugins** and install a bundle from that local folder
   (the plugin manager's `install_bundle` action). The profile records it as a
   `link:` dependency, so a clone you keep editing stays live: toggle the plugin
   off and on to reload the Host half.
2. Refresh the page (`F5`). Sidebar rows gain the trash button, and
   **Settings → Conversation recycle bin** appears.
3. Optional sanity check on the checkout: `npm test` (Node 22 or newer, no
   dependencies).

To uninstall, disable the plugin in **Settings → Plugins** and remove the bundle
from the profile. The bin folder `~/.dsh/conversation-recycle-bin` is plain data —
delete it yourself once you no longer want the trashed conversations.

## Where it appears

| Surface | What it does |
|---|---|
| Sidebar conversation row (hover strip, next to Archive and Pin) | Trash button; click once to arm, click again to confirm |
| **设置 → 对话回收站** / Settings → Conversation recycle bin | Lists trashed conversations with their countdown; Restore, Delete permanently, Empty recycle bin |
| Agent tool `conversation_recycle_bin` | The same operations for the model: `list`, `delete`, `restore`, `purge`, `purge_expired`, `empty` |

A conversation that still has a live Agent or a live store entry is refused, so a
running conversation is never moved out from under its writer.

## How deletion works

The session-persistence seam has no deletion API ("Nothing deletes session files"
— `@deepseek-ai/dsh-session-persistence-jsonl`), so the plugin works one level
below it and never rewrites a DSH data file:

```text
~/.dsh/
  sessions/
    --D-project--/
      session-<id>/            ← moved out on trash
        session.jsonl.zstd
  conversation-recycle-bin/    ← trash root (configurable)
    manifest.json              ← id, title, origin, trashedAt, expiresAt, bytes
    1700000000000-session-<id>/session.jsonl.zstd
```

* **Trash** — `rename()` the session-owned directory into the trash root, then
  record the entry. Removing the directory from the persistence root is what
  makes the conversation disappear from the list; nothing else is touched.
* **Restore** — `rename()` it back to the recorded absolute origin.
* **Permanent deletion** — remove the trash directory, drop the manifest entry,
  and (optionally) remove the session's projection-cache row so a deleted title
  or last prompt does not survive in `storages/session_projcache`.
* **Retention** — `expiresAt = trashedAt + retentionDays`. A sweep runs once at
  activation and every `sweepIntervalMinutes`; expired entries are purged.

Mutations are serialized on one promise chain, the manifest is written through a
temporary file plus rename, and an unreadable manifest is quarantined to
`manifest.json.bak-<stamp>` instead of failing the plugin.

`workspace.json` is deliberately never rewritten. The workspace registry filters
conversation ids that no longer resolve when it reads them, so leaving the
reference in place produces no ghost row — and it is what lets **Restore** put the
conversation back into the workspace group it came from. A Host that is still
running may keep listing the id until it re-reads the registry (a page reload, or
the next sidebar mutation).

## When the plugin refuses

A refusal is an answer, not a failure: the Host sends `{ ok: false, error: { code, message } }`
and the page shows that sentence. Nothing is ever half-moved.

| Situation | Status | `code` | What the page says |
|---|---|---|---|
| The conversation is open in the main view | — | — | The row hides the trash button (`useSessionRetainInfo(id, info => info.retainedBy.mainView > 0)`) |
| The conversation is running somewhere else (background task, subagent) | 409 | `session/live` | "This conversation is in use…" + the switch-conversation hint |
| The conversation is already in the bin | 409 | `trash/duplicate` | Already in the bin |
| No such conversation on disk | 404 | `session/not-found` | No longer on disk; another tool may have removed it |
| No such bin entry | 404 | `trash/not-found` | The entry was already cleaned |
| Session store is not the JSONL directory layout | 415 | `persistence/unsupported` | Wrong store layout, refuses to move |
| `sessionId` is missing or contains path characters | 400 | `request/invalid` | (Client never sends one) |
| POST without `x-dsh-plugin` | 403 | `request/forbidden` | Only reachable by a non-page caller |
| Host surface unverified after a DSH update | 409 | `plugin/incompatible` | Names the missing interfaces |

Every refusal also writes one line to the Host log (`conversation-recycle-bin: 409 session/live — …`),
so "the button did nothing" is diagnosable after the fact. The old behaviour — collapsing
all of these into `HTTP 400` — is gone: a 4xx body is parsed before the status is used.

## Configuration

Edit the row in the profile patch layer (`~/.dsh/profiles/desktop/cordis.patch.yml`):

```yaml
- id: conversation-recycle-bin
  name: 'dsh-conversation-recycle-bin'
  config:
    retentionDays: 7             # restorable window, fractional days allowed
    sweepIntervalMinutes: 30     # purge cadence while the Host runs (min 1)
    purgeOnStartup: true         # purge expired entries at activation
    purgeProjectionCache: true   # drop the projection-cache row on purge
    trashRoot: null              # null → <DSH_HOME>/conversation-recycle-bin
```

`trashRoot` must stay outside the sessions root: a directory inside it would be
read as a project by the persistence scanner, so the plugin refuses that
configuration with `config/invalid`.

## Data touched

* the session-owned directory of each trashed conversation (moved, never edited);
* `<trashRoot>/manifest.json` and `<trashRoot>/compat.json`;
* on permanent deletion, `<DSH_HOME>/storages/session_projcache/sessions/<id>.json`.

Conversation content is never parsed. No network access, no model request, no
session event is written.

## Why a DSH update does not break it

Three layers, in order:

1. **`engines.dsh`** in `package.json` — an older DSH cannot install or activate
   the bundle.
2. **Activation probe** — `index.js` checks the exact methods it uses
   (`sessionPersistence.stat/list`, `webServer.register`). Every activation
   re-runs the probe, so after a Desktop update the plugin verifies itself on the
   first launch and re-stamps `<trashRoot>/compat.json` with the new release; a
   release that keeps those methods needs no further action.
3. **Fail closed, never crash** — a failed probe leaves activation healthy and
   refuses every write with `plugin/incompatible`; the settings page shows which
   interfaces changed. The Client half also carries an `apiVersion`, so a
   half-updated install reports a version mismatch instead of issuing requests
   the Host cannot answer.

The Host half imports Node built-ins only and the Client half imports React only;
neither imports a DSH package whose API could move. Both halves speak over
Host-owned HTTP routes, not over a generated Remote namespace.

After a Desktop update, nothing is required in the normal case: launch once, the
probe runs, `compat.json` is re-stamped, and the panel reports the new release.
Two escape hatches exist when it is not the normal case:

* Toggle the plugin off and on in **Settings → Plugins**. That reloads the Host
  module generation and re-runs the probe without restarting the app.
* If the panel still reports a missing interface, the plugin code needs updating:
  ask the agent to update `index.js` for the new surface — the write operations
  stay refused meanwhile, so no half-working deletion can happen.

## Security

The page talks to the Host over `/plugin-api/conversation-recycle-bin/*`. Those
routes are served by the same loopback HTTP carrier as the rest of the GUI; the
GUI's cookie gate protects the index and RPC routes, and this plugin's routes are
reachable from the same machine without that cookie. That grants no new access —
anything able to call them can already read `~/.dsh` directly — and the carrier is
bound to loopback (`networkExposure: loopback`). Browser cross-site abuse is
blocked twice: a mutation requires the custom `x-dsh-plugin` header, which forces
a CORS preflight the server does not approve, and no response carries CORS
headers, so a foreign page cannot read the trash list either.

## Known limits

* The trash button is hidden for the conversation open in the main view
  (`retainedBy.mainView > 0`), and the Host refuses to move a conversation that is
  live anywhere else (`session/live`) — a moved log would be pulled out from under
  its open writer. Switch to another conversation, then delete it from the list;
  the Settings page and the agent tool follow the same rule.
* A restored conversation needs a page reload before the sidebar lists it again —
  the panel shows a **重新载入页面** / **Reload page** button.
* The interface language is read from the Client locale service when the plugin
  loads; switching DSH's language afterwards needs a page reload.
* The projection-cache row is removed best-effort: the storage backend may keep
  its in-memory copy until the next Host restart.
* Only the JSONL persistence layout is supported; another backend is refused with
  `persistence/unsupported` rather than guessed at.
* Attachments keep their content-addressed files; the plugin does not garbage
  collect them.
* If the sidebar slot `sidebar.workspaces.session.row.action` disappears in a
  later DSH release, only the row button stops appearing — the Settings page and
  the agent tool keep working, because `ctx.slots.inject` waits for a declaration
  instead of failing.

## Development

```sh
npm test                      # both smoke tests
node tests/engine.smoke.mjs   # Host engine: routes, manifest, retention, refusals
node tests/client.smoke.mjs   # Client half: registrations, rendering, action calls
```

Both tests build a fake Cordis context and a throwaway persistence root under the
OS temp directory, then drive the real route handlers, the real agent tool and a
small React stand-in for the two components — no profile, no browser, no user data.
CI runs them on Windows and Linux against Node 22 and 24.

Layout:

| File | Role |
|---|---|
| `index.js` | Host half: `RecycleBin` engine, `/plugin-api` routes, agent tool, compat probe |
| `client.js` | Client half: sidebar row button and the Settings section |
| `cordis.patch.yml` | Loader row the bundle inserts (retention, sweep cadence, trash root) |
| `locale/*.json`, `docs/*`, `icon.svg` | Plugin manager metadata |
| `tests/*.mjs` | The smoke tests above |

## License

[MIT](LICENSE) © 2026 xsfnb. Not affiliated with DeepSeek; this is a community
plugin that talks to DSH's own published seams and ships no DSH code.
