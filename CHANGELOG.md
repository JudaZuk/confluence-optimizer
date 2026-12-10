# Changelog

## 0.1.18 – 2026-12-10

- Removed the one-time background version check of 0.1.16–0.1.17 and its progress line. It only corrected indexes built by older versions; new installations get correct counts from the scan, which checks the real version count of the 3,000 largest files each time
- No new permissions, no database changes

## 0.1.17 – 2026-12-10

- Fixed: the background version check showed "0 files checked" for a long time. Progress was only saved at the end of each 10-minute work period, and not at all when Confluence's hourly request limit paused the check. Progress is now saved after every batch
- When Confluence's hourly request limit pauses the check, the status says so and shows when it continues
- A check that stops reporting for 20 minutes (lost background chain) is restarted automatically when an administrator opens the app, or by the daily job
- The check logs its result (`forge logs`): rate-limit pauses, failures and the final count
- No new permissions, no database changes

## 0.1.16 – 2026-12-10

- The version-count check now runs once by itself after the update (in the background, 3,000 largest files, the same number as each scan), instead of through a button. The "Check version counts now" button and its notice under *Many old versions* are removed; progress is shown next to *Scan now* while the check runs
- The check is skipped while the monthly usage limit is reached, and starts once it is not
- No new permissions, no database changes

## 0.1.15 – 2026-12-10

- Fixed: "Check version counts now" (and the scan's version check) stopped with error 8175 on large sites: the query let the database sort every matching file by size, which exceeds Forge SQL's per-query memory limit. It now walks the size index from the largest file down, 500 rows per query, picks the files to check in code, and remembers where it was between steps
- Files under 1 MB are no longer checked (their old versions use little space)
- No new permissions, no database changes

## 0.1.14 – 2026-12-10

- Fixed: version counts could be far too high (for example "45 versions" for a file with only its current version). Confluence's attachment list only gives the latest version number, which stays high after old versions are deleted. The app now stores the real count separately from the latest version number:
  - each scan checks the real count of up to 3,000 of the largest files that seem to have several versions (new scan phase "Checking real version counts"), re-checked after 90 days
  - **Check version counts now** under *Many old versions* checks the 2,000 largest files in the background, without a full scan
  - checked counts are kept by later scans, which add only versions uploaded since
  - deleting old versions records the count, and files with too few versions are skipped and corrected (they leave the list)
- Sizes "including versions", reclaimable estimates and the *Many old versions* list use the corrected counts
- Database: two new columns (`api_version`, `versions_checked_at`), added automatically
- No new permissions

## 0.1.13 – 2026-12-10

- Fixed: the Overview chart "Largest spaces (GB)" showed only numbers and no bars (size and space were swapped). Spaces are now listed by key, largest on top
- The "Storage by file type" chart gives each file type its own colour (the default palette repeated colours, so Audio/Office, Diagrams/Video and Executables/Images looked the same)
- The Overview hint for unused files now says "Not referenced on any page or in any comment"
- No new permissions, no database changes

## 0.1.12 – 2026-12-09

- Fixed: Confluence administrators still saw "Administrators only" with 0.1.11. If neither the check made as the user nor the check made as the app confirms an administrator, the app's page in Confluence administration now relies on Confluence's own check for that page (it only shows it to administrators). Every step of the check is logged
- A "not an administrator" answer is no longer cached when it came from a failed check
- No new permissions

## 0.1.11 – 2026-12-09

- Fixed: after the 0.1.10 update (new permission), Confluence administrators saw "Administrators only". Confluence refuses checks made as a user until that user allows an app's new permissions, and the app treated the refusal as "not an administrator". The administrator check now falls back to asking Confluence as the app (`GET /wiki/rest/api/user?accountId=…&expand=operations`, existing permission `read:confluence-user`). If that fails too, the refusal is passed to Forge so it can show its "Allow access" prompt
- Errors from these checks are now logged (`forge logs`), instead of being dropped
- The "Administrators only" message explains what to do after an update
- No new permissions: deploying 0.1.11 upgrades existing installations automatically

## 0.1.10 – 2026-12-09

- Fixed: files added in comments were listed as unused. Files added in a comment are stored on the page, but only the comment refers to them. Scans now read all footer and inline comments (new phase "Reading comments") and mark the files they show or link to as used
- New permission `read:comment:confluence` (add it to your local manifest.yml and upgrade the installation; see README "Upgrading to 0.1.10")
- If comments cannot be read, the scan still finishes and shows "Comments could not be read"
- Safety: clean-up requests made from the "unused" finding now skip any file that the latest scan found in use

## 0.1.9 – 2026-12-09

- Documentation: README section "App permissions in spaces" rewritten in full: the symptom, why HTTP 403 happens in spaces created before the app was installed (and on restricted or migrated content), how to grant the app permission (classic permissions and role-based access), how to retry, options for many spaces, and why granting it is safe
- No code changes since 0.1.8 (which fixed the 404 on "Delete old versions", explained 403 errors and added "Retry failed items")

## 0.1.8 – 2026-12-09

- Fixed: "Delete old versions" failed with HTTP 404 when an attachment's version numbers had gaps (earlier versions already deleted). The app now lists the existing versions and deletes the oldest ones that actually exist, re-reading after each deletion
- Permission errors (HTTP 403) now explain the cause: the app has no delete permission in that space, which is normal for spaces created before the app was installed. README and INSTALL explain how to grant it
- New "Retry failed items" button on finished requests: creates a new request (needing approval) for only the failed items

## 0.1.7 – 2026-11-27

- Usage guard (Settings → Monthly usage limit): the app counts its own Forge SQL requests per calendar month (UTC). From a chosen share of the free allowance (default 90% of 100,000) it refuses new scans, pauses a running scan until the next month, and stops recalculating figures. Warns from 80% of the stop point. The count can be corrected from the developer console figure. Approved clean-ups still run
- Scans use far fewer database requests (about 60% fewer in the 2,550-space simulation): spaces are loaded once per run instead of once per space, cross-page references are resolved site-wide in batches, and file rows are written 200 per statement
- New installations scan automatically every 30 days instead of every 7

## 0.1.6 – 2026-11-26

- README: removed the background note at the top and simplified the roadmap heading

## 0.1.5 – 2026-11-26

- Fixed: a scan failed with "HTTP 429" when Confluence's per-app API quota (points per hour, enforced since March 2026) was used up. Scans and cleanup jobs now save their progress, pause for as long as Confluence asks, and continue by themselves. The app shows when a scan is paused and when it resumes
- A version cleanup interrupted part-way continues on retry instead of being skipped

## 0.1.4 – 2026-11-24

- Fixed: the Attachments list could hit the memory limit when filters matched only a few files (for example unused images over 20 MB, sorted by versions). Up to 5,000 matches are now fetched unsorted and sorted in code; larger result sets still use the index
- "Move all matching" requests use the same approach
- Background steps stop after 10 minutes instead of 12, leaving room for slow API back-off before Forge's 15-minute limit

## 0.1.3 – 2026-11-24

- Database setup runs one at a time (a lock in the key-value store) and only from the setup queue; the scan waits for it instead of changing the database itself. Parallel setups made an index build fail. Failed steps are retried and the database's reason is logged

## 0.1.2 – 2026-11-24

- Fixed: scans on large sites failed with "Unknown SQL execution error" (TiDB error 8175, query over Forge SQL's per-query memory limit). The scan and all reports now work in small chunks and never join or group the whole attachments table:
  - page status, last change and space are copied onto each file during the scan
  - probable duplicates are flagged during the scan (new "dups" phase) instead of grouped at query time
  - cross-page references are resolved a few hundred at a time
  - the attachment list looks up page titles and space keys by id
  - new indexes on `scan_id` make clean-up of old rows cheap
- Database setup is verified: the app checks that every migration was applied and that the new columns exist, and repairs an interrupted setup automatically instead of failing with "Unknown column"
- Large sites (tested in simulation with 2,550 spaces):
  - scan progress is saved every 15 seconds instead of after every step (far fewer key-value store writes)
  - file updates during the scan are written as 100-row upserts instead of one statement per page
  - Overview and space figures are calculated in the background queue and cached, so pages never wait on them (page requests have a 25-second limit); the page shows "Calculating figures" and updates itself
  - the space filter lists up to 10,000 spaces (was 2,000)
- Fixed: the Attachments list hit the same memory limit when sorting all files. It now reads 50 IDs from an index (new `stored_bytes` column) and loads only those rows. Sorting by name was removed because it cannot use an index
- SQL errors now show the database's own reason (Forge SQL only reports "Unknown SQL execution error" by default), in the UI and in `forge logs`
- A space whose content keeps failing during a scan is skipped and listed, instead of failing the whole scan

## 0.1.1 – 2026-11-23

Fixes from the first test on a developer site:

- "Could be reclaimed" counts each file once (it double-counted files that matched several findings), which also corrects the health score
- Removed the "Orphaned files" finding: on Confluence Cloud, files on deleted pages go to the trash with the page and are reported under Trash
- Files in the trash show only a trash flag, not "unused" or other cleanup flags
- Long forecasts read "more than 10 years" instead of e.g. "4931 months"
- Removed the duplicate page heading in the admin console
- Space admins who are not site admins could be refused: the space admin check now asks Confluence's REST v2 "permitted operations" first (v1 as fallback) and logs the reason when it refuses
- Correct singular and plural wording ("1 page", "3 pages")
- Deleting old attachment versions is no longer marked experimental (tested on a developer site)

## 0.1.0 – 2026-11-23

First public version.

- Site-wide, resumable scan of spaces, pages, blog posts and attachments into Forge SQL
- Overview with storage health score, limit usage, growth forecast and charts
- Attachment dashboard with findings: unused, orphaned, probable duplicates, old versions, stale, large, trash
- Trash storage report with purge of trashed attachments and pages
- Review queue with approval, background execution, per-item re-checks and stop
- Audit log and CSV exports
- Space admin view with scoped requests
- Retention rules that propose (never execute) cleanup
