# Per-persona OneDrive path lock (H19a-F1b)

Two personas can share one OneDrive account (e.g. the company agent `ferdinand` and the private
agent `immoexpert`). `drive: write` alone reaches the whole drive, so a persona scope can carry a
path lock.

## Configuration

`config/persona-scopes.json` (path from `personaScopes.path`), two optional fields per persona:

| Field | Meaning |
|-------|---------|
| `driveAllow: string[]` | If set, every drive access outside these drive-relative prefixes is refused. `[]` = nothing allowed. |
| `driveDeny: string[]` | These prefixes are always refused. |

| `driveOwner: string` | Whose OneDrive the drive tools address (`/users/<driveOwner>/drive`). Unset = `mailboxes[0]` as before. |

Absent fields = behaviour exactly as before. Both together = intersection. A malformed prefix
(empty, `/`, `..`, backslash, `:`) aborts the load at boot.

Target configuration of H19 (example only, NOT in the shipped file; the live configuration is a
separate step):

```json
{
  "immoexpert": { "mailboxes": ["immo@..."], "sendAs": false, "drive": "write", "sites": [],
    "driveAllow": ["99_Forth", "99_Herrieden", "99_Wolfratshausen", "99_Immobilien_alle"] },
  "ferdinand": { "mailboxes": ["klaus.pommer@...", "..."], "sendAs": false, "drive": "write", "sites": [],
    "driveDeny": ["99_Forth", "99_Herrieden", "99_Wolfratshausen", "99_Immobilien_alle"] }
}
```

A scope change needs a restart of ms-mcp (the table is read at start).

## Matching

Prefix match on segment boundaries only (`99_Forth` covers `99_Forth/Belege/x.pdf`, not
`99_Forth2/x`). Compared Unicode-NFC, case-insensitive, trailing dots/spaces ignored. Leading and
trailing `/` do not matter. Refused before matching: `.`/`..` segments (also `...`, `.. `), `\`, `:`,
control characters, empty interior segments, and percent-encoded forms of these (`%2e%2e`,
double-encoded). A path read from a URL is decoded layer by layer; EVERY reading must satisfy the
policy.

## Where it is enforced

`src/middleware/drive-path-guard.ts`: the outermost Graph middleware, i.e. before logging,
coalescing and caching, so no cached answer can cross personas. All tools are covered without
per-tool code, and so is every tool added later.

| Access | Handling |
|--------|----------|
| by `path` (`root:/<p>:`) | checked |
| by id (`items/<id>`, `items/<id>:/<rel>:`) | id resolved via Graph (`parentReference.path` + `name`), then checked; unresolvable (remote/shared item, no path, Graph error) = refused |
| move / rename (`PATCH items/<id>`), copy | source must be reachable as a whole subtree, destination (`parentReference.id`/`path`, `name`) checked too; `parentReference.driveId` = refused |
| create folder / item (`POST .../children`) | parent and the new path checked |
| upload (`PUT root:/<p>:/content`, `createUploadSession`) | path checked (the session URL itself is a different host and issued after the check) |
| list (`children`) | folder checked, answer filtered (entries outside are dropped) |
| search (`search_files`) | `driveAllow`: one search per allowed folder (a whole-drive search would be cut to nothing by the filter; no paging across folders). `driveDeny`: whole-drive search, answer filtered |
| recent (`get_recent_files`) | filtered; remote items and items without a resolvable path are dropped |
| delta (`track_file_changes`) | allowed only for a folder whose whole subtree is reachable; drive root = refused |
| share (`createLink`) | whole subtree must be reachable |
| `$batch` | every sub-request checked; one refusal refuses the batch; collection reads inside a batch are refused |
| Excel / workbook, content, thumbnails, versions, preview | path of the item checked |
| `search_all` | file entity type left out; asked explicitly = refused |
| `/shares`, `/drives`, site/group libraries, `special/*`, `sharedWithMe`, `insights`, item `permissions`, unknown actions | refused (fail-closed) |

Not covered: OneNote notebooks (they live in OneDrive but are addressed through the OneNote API)
and SharePoint lists. Personas with a path lock are expected to have `sites: []`.

Navigation note: a `driveAllow` persona cannot list the drive root or any parent of an allowed
prefix (that would show names outside the lock); it addresses the allowed folders by full path.

Subtree rule: `canAccessSubtree` is false when a deny prefix lies inside the folder, so
`ferdinand` cannot copy, move, delete, share or delta the drive root (which contains the house
folders). Listing the root is allowed; the house folders are filtered out of the answer.

## Mailbox pinning (A8) and the drive owner

`mailboxes[]` pins `user_id` for every tool (`pinUserId`). Tests cover both directions: a persona
cannot address another persona's mailbox, and `me`/absent falls back to its own first mailbox.

Drive tools address `/users/<id>/drive`. Without `driveOwner` that `<id>` is the pinned mailbox, so
a persona whose mailbox is `immo@` would work in immo@'s OneDrive, not in Klaus'. `driveOwner`
decouples the two: a persona with `mailboxes: ["immo@..."]` and `driveOwner: "klaus@..."` reaches
Klaus' drive (still limited by `driveAllow`/`driveDeny`) WITHOUT getting Klaus' mailbox. For drive
tools `user_id` may be absent, `me` or the owner; any other value must still be one of the persona's
mailboxes (else 403), and the result is the owner either way. `pinDriveUserId` is used by
`resolveDrivePath` and by the three tools that build `<user>/drive/...` themselves
(`get_recent_files`, `track_file_changes`, `share_file`). `attach_reference` uses the owner's
drive for the file and the persona's own mailbox for the message.

## Logging

A refusal logs persona + HTTP method only, never a path or a file name. (The pre-existing
`graph-http` logger records the request endpoint, which for path-addressed calls contains the
path; that logger is unchanged.)

## Tests

`tests/drive-path-policy.test.ts` (normalization, prefix matching, scope loading) and
`tests/drive-path-guard.test.ts` (tools -> Graph client -> guard -> MSW with an in-memory
OneDrive; every guard has a counter-probe).

# Microsoft To Do per persona (H19e)

`"todo": { "owner": "<UPN>", "lists": ["<list id>"] }` in `config/persona-scopes.json` is the ONLY way a
persona reaches Microsoft To Do: exactly these lists of exactly this user. Without it every To Do tool is
refused with 403, whatever mailbox the persona is pinned to. `list_todo_lists` shows only the listed
lists. The operator and calls without identity are unrestricted as before. List IDs are exact strings
(Graph knows more than one spelling of an ID; use the one `list_todo_lists` returns). Unknown keys in the
scope file now abort the start, so a typo cannot silently drop a restriction. A change needs a restart.
