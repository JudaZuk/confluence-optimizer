# Architecture

```
Confluence UI (UI Kit)                    Forge functions                         Storage
┌──────────────────────────┐   invoke   ┌──────────────────────────┐          ┌───────────────┐
│ Global settings: console │──────────▶ │ admin-resolver           │─────────▶│ Forge SQL     │
│ Space settings: cleanup  │──────────▶ │ space-resolver           │          │ (metadata)    │
└──────────────────────────┘            └──────────┬───────────────┘          ├───────────────┤
                                                   │ push                      │ Forge KVS     │
                                     ┌─────────────┼──────────────┐            │ settings,     │
                                     ▼             ▼              ▼            │ scan state    │
                              coam-scan      coam-exec      coam-migrate       └───────────────┘
                              scan-worker    exec-worker    migrate-worker
                                     │             │
                                     ▼             ▼
                          Confluence REST v2 (read)   v2/v1 (approved writes only)
```

Everything runs on Atlassian's infrastructure (Forge, "Runs on Atlassian"). There is no external server and no egress.

## Code layout

```
manifest.yml                 modules, queues, scopes
src/index.js                 function entry points
src/backend/
  confluence.js              REST client (rate-limit aware)
  scan.js                    resumable scan pipeline
  executor.js                runs approved requests
  requests.js                review queue
  rules.js                   retention rules -> pending requests
  summary.js                 storage summary, trash report, health snapshot
  auth.js                    site/space admin checks (as the user)
  audit.js                   audit log
  settings.js                settings in KVS
  db/schema.js, db/sql.js    migrations and SQL helpers
  lib/                       pure logic (unit tested): refs, filters, health, files, csv, time
  resolvers/                 admin, space, shared handlers
src/frontend/                UI Kit: admin/, space/, components/
src/shared/format.js         formatting shared by UI and backend
test/                        node:test unit tests and a backend smoke test with Forge stand-ins
```

## Scan pipeline

The scan is a chain of async events. Each invocation works for up to 12 minutes (function timeout 15), stores its position in KVS after every step and queues the next invocation. A cancelled or stuck scan is detected by its heartbeat; the daily trigger restarts it.

| Phase | Calls | Writes |
|---|---|---|
| spaces | `GET /wiki/api/v2/spaces` (default and archived) | `spaces` |
| attachments | `GET /wiki/api/v2/attachments?status=current,archived,trashed` (250 per call, site-wide) | `attachments` |
| content | per space: `GET /spaces/{id}/pages` and `/blogposts` with `body-format=storage` (50 per call), then trashed ones | `contents`, `attachment_refs`, `attachments.is_referenced` |
| comments | site-wide: `GET /wiki/api/v2/footer-comments` and `/inline-comments` with `body-format=storage` (100 per call) | `attachment_refs` for files shown or linked in comments |
| finalize | SQL only, 200 references at a time | resolved cross-page and comment references, `is_referenced` |
| dups | SQL only, walks the `dup_key` index in chunks of 2,000 | `dup_count`, `dup_keep` |
| versions | walks `idx_att_stored` from the largest file down (500 narrow rows per query, files ≥ 1 MB), picks files with `version_number > 1` not checked in the last 90 days, and calls `GET /wiki/api/v2/attachments/{id}/versions` for up to 3,000 of them; one `UPDATE … CASE` per batch | real `version_number` (count), `api_version`, `stored_bytes`, `versions_checked_at` |
| cleanup | SQL only | deletes rows not seen in this scan |
| snapshot | SQL only | KVS `summary`, `health_snapshots` |
| rules | SQL only | pending `requests` |

Every statement works on a bounded number of rows: Forge SQL cancels any single query that uses more than 16 MiB of memory (TiDB error 8175), so no query joins or groups the whole attachments table. The page's status and last change are copied onto each file during the content phase for that reason.

Rows carry the `scan_id` that last saw them; cleanup removes older rows only when the phase that writes them completed fully, so a partial scan never deletes valid data.

### Reference analysis

For each page body (storage format) `lib/refs.js` extracts:

- `<ri:attachment ri:filename="…"/>` without a target → used on the same page;
- `<ri:attachment>` with `<ri:page>`, `<ri:blog-post>` or `<ri:content-entity>` → cross-page reference, resolved after all spaces are read;
- Attachments / Gallery macros → every file on the page (or the target page) is used;
- loose match: the file name, or its base name when at least 4 characters long, appears anywhere in the decoded body.

Comments are analysed the same way in the comments phase. A file added in a comment is stored on the comment's page, but only the comment's body refers to it, so each `<ri:attachment>` in a comment is recorded as a reference to the comment's page (by id) and marked as used in finalize. Loose name matching is not applied to comments. If comments cannot be read (missing permission, or the endpoint is unavailable on a site), the scan notes it and continues; files used only in comments may then look unused.

Clean-up requests created from the *unused* finding remember that, and the executor skips any of their files that the latest scan found in use.

An attachment is *unused* only if none of these match **and** it has not changed for `unusedMinAgeDays`.

## Data model (Forge SQL)

| Table | Purpose |
|---|---|
| `spaces` | id, key, name, type, status |
| `contents` | pages and blog posts: space, title, status, last change, flags; `trashed_seen_at` |
| `attachments` | file metadata, size, version number, status, page, links, `dup_key` (sha1 of lower-case name + size), `is_referenced`, `orphan_reason`, `trashed_seen_at` |
| `attachment_refs` | cross-page references found in page bodies |
| `requests`, `request_items` | review queue |
| `audit_log` | append-only audit trail |
| `health_snapshots` | one row per day: score and totals |

Stored size per attachment is estimated as `file_size × version_number` because earlier version sizes are not available from the API.

## Review queue

1. A user creates a request (ids or "all matching filters", max 5,000 items). The server re-reads the items from the index, applies the user's scope and keeps only items in the right state for the action.
2. A Confluence administrator approves or rejects it (`decideRequest`), which pushes an event to `coam-exec`.
3. `exec-worker` takes a lease on the request, processes items in batches of 25, re-checks each item against Confluence (still exists, same version) and performs the action as the app. Results are written per item, to the request counters and to the audit log.
4. The worker hands over to a new invocation when its time budget runs out. Admins can stop a running request.

| Action | Endpoint | Reversible |
|---|---|---|
| `trash_attachment` | `DELETE /wiki/api/v2/attachments/{id}` | yes, from the space trash |
| `purge_attachment` | `DELETE /wiki/api/v2/attachments/{id}?purge=true` | no |
| `prune_versions` | `DELETE /wiki/rest/api/content/{id}/version/1`, repeated | no |
| `purge_page` | `DELETE /wiki/api/v2/pages/{id}?purge=true` (or blogposts) | no |

## Health score

`lib/health.js`. Starts at 100 and subtracts bounded penalties:

| Area | Max | Full penalty at |
|---|---|---|
| Reclaimable share of storage | 35 | ≥ 40 % (none below 5 %) |
| Storage limit usage | 25 | ≥ 100 % (none below 60 %) |
| Trash share | 10 | ≥ 20 % (none below 2 %) |
| Stale pages share | 15 | ≥ 70 % (none below 20 %) |
| Growth: months until limit | 15 | ≤ 3 months (none beyond 24) |

Grades: A ≥ 90, B ≥ 75, C ≥ 60, D ≥ 40, F below.

## Version counts

`attachments.version_number` is the number of versions that exist; `api_version` is Confluence's latest version number. They differ once old versions were deleted (latest 45, one version left). The attachment list only reports the latest number, so a new row starts with `version_number = api_version`. When the real count is known (`versions_checked_at` set by the versions phase, the on-demand check, or version deletion), each scan keeps it and adds only versions uploaded since: `version_number + new api_version − old api_version`. Review-queue items store the latest version number (`expected_version`), which the executor compares with Confluence before acting.
