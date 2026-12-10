/**
 * Real version counts.
 *
 * Confluence's attachment list only gives each file's latest version number.
 * Once old versions have been deleted, that number overstates how many exist:
 * a file at "version 45" may have only that one version left. This module asks
 * Confluence for the versions that actually exist and stores the count, for the
 * largest files first. The scan then keeps that count up to date (see
 * VERSION_COUNT_SQL in scan.js).
 */
import * as cf from './confluence.js';
import { exec, query, placeholders } from './db/sql.js';
import { getState, setState, getSettings } from './settings.js';
import { scanQueue } from './queues.js';
import { budgetStatus } from './usage.js';

/** Counts older than this are checked again (versions may be deleted in Confluence). */
export const RECHECK_AFTER_MS = 90 * 24 * 60 * 60 * 1000;
const BATCH = 50;
const JOB_KEY = 'versions:job';

/**
 * Checks up to `limit` files that may have several versions, largest first.
 * Stops at `deadline` (ms). Rate limits are thrown to the caller.
 * Returns { checked, corrected, done } (done: nothing left to check).
 */
export async function checkVersionCounts({ limit, deadline, now = Date.now() }) {
  let checked = 0;
  let corrected = 0;
  const staleBefore = now - RECHECK_AFTER_MS;
  while (checked < limit && Date.now() < deadline) {
    const rows = await query(
      `SELECT id, version_number, api_version FROM attachments
       WHERE status IN ('current', 'archived') AND version_number > 1
         AND (versions_checked_at IS NULL OR versions_checked_at < ?)
       ORDER BY stored_bytes DESC LIMIT ${Math.min(BATCH, limit - checked)}`,
      [staleBefore],
    );
    if (!rows.length) return { checked, corrected, done: true };

    const results = [];
    for (const r of rows) {
      if (Date.now() >= deadline) break;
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
    if (results.length < rows.length) break; // deadline reached mid-batch
  }
  return { checked, corrected, done: false };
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

// ------------------------------------------------------------------ on-demand job

export async function getVersionCheckJob() {
  return (await getState(JOB_KEY)) || null;
}

/** Starts a background check of up to `limit` files (largest first). */
export async function startVersionCheck({ actor, limit = 2000 }) {
  const job = await getVersionCheckJob();
  if (job?.status === 'running') return job;
  const next = { status: 'running', startedAt: new Date().toISOString(), startedBy: actor, limit, checked: 0, corrected: 0 };
  await setState(JOB_KEY, next);
  await scanQueue.push({ body: { checkVersions: true } });
  return next;
}

/** Queue consumer for the on-demand job (runs on the scan queue). */
export async function runVersionCheckJob(deadline) {
  const job = await getVersionCheckJob();
  if (!job || job.status !== 'running') return;
  if ((await budgetStatus(await getSettings())).blocked) {
    await setState(JOB_KEY, { ...job, status: 'stopped', reason: 'Monthly usage limit reached', finishedAt: new Date().toISOString() });
    return;
  }
  let res;
  try {
    res = await checkVersionCounts({ limit: Math.max(0, job.limit - job.checked), deadline });
  } catch (err) {
    if (err.rateLimited) {
      await scanQueue.push({ body: { checkVersions: true }, delayInSeconds: Math.min(Math.max(60, err.retryAfterSec || 300), 900) });
      return;
    }
    await setState(JOB_KEY, { ...job, status: 'failed', error: String(err.message).slice(0, 300), finishedAt: new Date().toISOString() });
    return;
  }
  const next = { ...job, checked: job.checked + res.checked, corrected: job.corrected + res.corrected };
  if (res.done || next.checked >= job.limit) {
    await setState(JOB_KEY, { ...next, status: 'done', finishedAt: new Date().toISOString() });
    await setState('summary:stale', true);
    await setState('summary:epoch', Date.now());
    return;
  }
  await setState(JOB_KEY, next);
  await scanQueue.push({ body: { checkVersions: true } });
}

