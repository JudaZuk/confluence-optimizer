/**
 * Real version counts.
 *
 * Confluence's attachment list only gives each file's latest version number.
 * Once old versions have been deleted, that number overstates how many exist:
 * a file at "version 45" may have only that one version left. This module asks
 * Confluence for the versions that actually exist and stores the count, for the
 * largest files first, as part of each scan; later scans keep that count up to
 * date (see VERSION_COUNT_SQL in scan.js).
 */
import * as cf from './confluence.js';
import { exec, query, placeholders } from './db/sql.js';

/** Counts older than this are checked again (versions may be deleted in Confluence). */
export const RECHECK_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
/** Smaller files are not worth an API call each: their old versions use little space. */
export const MIN_CHECK_BYTES = 1024 * 1024;
/** Files checked per scan (largest first). */
export const VERSION_CHECKS_PER_SCAN = 3000;
const WALK = 500; // index entries read per query
const MAX_TIE_IDS = 2000;

/**
 * Checks up to `limit` files that may have several versions, largest first.
 *
 * Walks the stored-size index from the largest file down, 500 narrow rows per
 * query, and picks the candidates in code. A filtered "ORDER BY size" over the
 * whole table would make the database sort every match, which exceeds Forge
 * SQL's per-query memory limit on large sites (error 8175).
 *
 * `cursor` ({ bytes, ids }) continues an earlier walk. Stops at `deadline` (ms).
 * Rate limits are thrown to the caller.
 * Returns { checked, corrected, done, cursor } (done: the walk reached the end).
 */
export async function checkVersionCounts({ limit, deadline, cursor = null, now = Date.now(), onBatch = null }) {
  let checked = 0;
  let corrected = 0;
  const staleBefore = now - RECHECK_AFTER_MS;
  let pos = cursor && cursor.bytes != null ? { bytes: Number(cursor.bytes), ids: cursor.ids || [] } : null;

  while (checked < limit && Date.now() < deadline) {
    const params = [MIN_CHECK_BYTES];
    let where = 'stored_bytes >= ?';
    if (pos) {
      where += ' AND stored_bytes <= ?';
      params.push(pos.bytes);
      if (pos.ids.length) {
        where += ` AND id NOT IN (${placeholders(pos.ids.length)})`;
        params.push(...pos.ids);
      }
    }
    const rows = await query(
      `SELECT id, stored_bytes, version_number, api_version, versions_checked_at, status
       FROM attachments USE INDEX (idx_att_stored)
       WHERE ${where} ORDER BY stored_bytes DESC LIMIT ${WALK}`,
      params,
    );
    if (!rows.length) return { checked, corrected, done: true, cursor: null };

    const candidates = rows.filter(
      (r) =>
        ['current', 'archived'].includes(r.status) &&
        Number(r.version_number) > 1 &&
        (r.versions_checked_at == null || Number(r.versions_checked_at) < staleBefore),
    );

    const results = [];
    let finished = true;
    for (const r of candidates) {
      if (checked + results.length >= limit || Date.now() >= deadline) {
        finished = false;
        break;
      }
      let count = Number(r.version_number) || 1;
      let latest = r.api_version == null ? count : Number(r.api_version);
      try {
        const numbers = await cf.getAttachmentVersionNumbers(String(r.id));
        if (numbers.length) {
          count = numbers.length;
          latest = numbers[numbers.length - 1];
        }
      } catch (err) {
        if (err.rateLimited) {
          await saveCounts(results, now);
          checked += results.length;
          if (onBatch) await onBatch({ checked, corrected, cursor: pos });
          err.versionCursor = pos; // continue from here later
          err.versionProgress = { checked, corrected };
          throw err;
        }
        // Gone or unreadable: leave the count as it is, check again later.
        console.warn(`version check skipped for one file: ${err.status || ''} ${err.message}`);
      }
      if (count !== Number(r.version_number)) corrected += 1;
      results.push({ id: String(r.id), count, latest });
    }
    await saveCounts(results, now);
    checked += results.length;
    if (onBatch && results.length) await onBatch({ checked, corrected, cursor: pos });
    // Not all candidates done: keep the position; the checked ones no longer
    // qualify, so the next call continues with the rest.
    if (!finished) return { checked, corrected, done: false, cursor: pos };

    // Next position: below the last size read, excluding files of that same
    // size already read (sizes can repeat, for example duplicate copies).
    const lastBytes = Number(rows[rows.length - 1].stored_bytes);
    const sameSize = rows.filter((r) => Number(r.stored_bytes) === lastBytes).map((r) => String(r.id));
    const ids = pos && pos.bytes === lastBytes ? [...pos.ids, ...sameSize] : sameSize;
    pos = ids.length > MAX_TIE_IDS ? { bytes: lastBytes - 1, ids: [] } : { bytes: lastBytes, ids };
    if (rows.length < WALK) return { checked, corrected, done: true, cursor: null };
  }
  return { checked, corrected, done: false, cursor: pos };
}

/** One statement per batch. Sizes are computed from the new count directly. */
async function saveCounts(results, now) {
  if (!results.length) return;
  const cases = results.map(() => 'WHEN ? THEN ?').join(' ');
  const pairs = (key) => results.flatMap((r) => [r.id, r[key]]);
  await exec(
    `UPDATE attachments SET
       version_number = CASE id ${cases} ELSE version_number END,
       api_version = CASE id ${cases} ELSE api_version END,
       stored_bytes = file_size * GREATEST(1, CASE id ${cases} ELSE version_number END),
       versions_checked_at = ?
     WHERE id IN (${placeholders(results.length)})`,
    [...pairs('count'), ...pairs('latest'), ...pairs('count'), now, ...results.map((r) => r.id)],
  );
}

/** Records a count learned elsewhere (for example while deleting old versions). */
export async function saveVersionCount(id, numbers, now = Date.now()) {
  if (!numbers?.length) return;
  await saveCounts([{ id: String(id), count: numbers.length, latest: numbers[numbers.length - 1] }], now);
}
