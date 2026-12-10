// End-to-end smoke test of the backend with in-memory stand-ins for Forge
// (see test/support). It runs a full scan against a fake Confluence site,
// then creates, approves and executes a cleanup request.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { createFakeDb } from './support/fake-db.js';

register('./support/forge-stub-loader.js', import.meta.url);
const forge = (await import('./support/stubs/state.js')).default;
const app = await import('../src/index.js');

const db = createFakeDb();
forge.sql = (q, p) => db.handle(q, p);

let currentUser = 'admin-1';
const BASE = 'https://example.atlassian.net/wiki';
const att = (id, title, pageId, extra = {}) => ({
  id, title, pageId, status: 'current', mediaType: 'application/pdf', fileSize: 1000,
  createdAt: '2024-01-01T00:00:00.000Z', version: { number: 2, createdAt: '2024-02-01T00:00:00.000Z', authorId: 'u9' },
  webuiLink: `/pages/viewpageattachments.action?pageId=${pageId}`, downloadLink: `/download/attachments/${pageId}/${title}`,
  ...extra,
});

const site = {
  spaces: [{ id: '100', key: 'ENG', name: 'Engineering', type: 'global', status: 'current' }],
  attachmentsPage1: [
    att('att1', 'used.png', '1', { mediaType: 'image/png' }),
    att('att2', 'unused.zip', '1', { mediaType: 'application/zip', fileSize: 5_000_000 }),
    att('att3', 'shared.pdf', '2'),
    att('att4', 'old.pdf', '1', { status: 'trashed' }),
  ],
  attachmentsPage2: [
    att('att5', 'lost.docx', '999'), att('att6', 'used.png', '2', { mediaType: 'image/png' }),
    att('att7', 'from-comment.pdf', '2', { fileSize: 777 }),
    // Latest version 45, but versions 1–44 were deleted earlier: only one exists.
    att('att8', 'PlanungsDB.accdb', '2', { fileSize: 18_000_000, version: { number: 45, createdAt: '2015-04-27T00:00:00.000Z', authorId: 'u9' } }),
  ],
  versions: { att8: [45] },
  footerComments: [
    // A reply: only the link says which page it belongs to.
    { id: 'c1', status: 'current', _links: { webui: '/spaces/ENG/pages/2/Two?focusedCommentId=c1' },
      body: { storage: { value: '<p>see <ac:link><ri:attachment ri:filename="from-comment.pdf" /></ac:link></p>' } } },
    { id: 'c2', status: 'current', pageId: '1', body: { storage: { value: '<p>no files here</p>' } } },
  ],
  pages: [
    {
      id: '1', title: 'One', spaceId: '100', status: 'current', createdAt: '2020-01-01T00:00:00Z',
      version: { number: 4, createdAt: '2021-01-01T00:00:00Z', authorId: 'u1' },
      body: {
        storage: {
          value:
            '<p><ac:image><ri:attachment ri:filename="used.png" /></ac:image></p>' +
            '<ac:link><ri:attachment ri:filename="shared.pdf"><ri:page ri:content-title="Two" /></ri:attachment></ac:link>',
        },
      },
    },
    {
      id: '2', title: 'Two', spaceId: '100', status: 'current', createdAt: '2020-01-01T00:00:00Z',
      version: { number: 1, createdAt: '2020-01-01T00:00:00Z', authorId: 'u1' }, body: { storage: { value: '<p>hi</p>' } },
    },
  ],
};

forge.confluence = async (path, options) => {
  const method = options.method || 'GET';
  const url = new URL(`https://x${path}`);
  const p = url.pathname;
  if (p === '/wiki/rest/api/user') {
    const id = url.searchParams.get('accountId') || '';
    return { status: 200, body: { accountId: id, operations: id.startsWith('admin') ? [{ operation: 'administer', targetType: 'application' }] : [{ operation: 'use', targetType: 'application' }] } };
  }
  if (p === '/wiki/rest/api/user/current') {
    return { status: 200, body: { operations: currentUser.startsWith('admin') ? [{ operation: 'administer', targetType: 'application' }] : [] } };
  }
  if (p === '/wiki/api/v2/spaces/100/operations') {
    return { status: 200, body: { operations: currentUser === 'spaceadmin-2' ? [{ operation: 'administer', targetType: 'space' }] : [{ operation: 'read', targetType: 'space' }] } };
  }
  if (p === '/wiki/rest/api/space/ENG') {
    return { status: 200, body: { operations: currentUser === 'spaceadmin-1' ? [{ operation: 'administer', targetType: 'space' }] : [] } };
  }
  if (p === '/wiki/api/v2/spaces') {
    const archived = url.searchParams.get('status') === 'archived';
    return { status: 200, body: { results: archived ? [] : [...site.spaces, ...(site.extraSpaces || [])], _links: { base: BASE } } };
  }
  if (p === '/wiki/api/v2/footer-comments') return { status: 200, body: { results: site.footerComments, _links: { base: BASE } } };
  if (p === '/wiki/api/v2/inline-comments') return { status: 404, body: { errors: [{ title: 'Not Found' }] } };
  {
    const m = /^\/wiki\/api\/v2\/attachments\/([^/]+)\/versions$/.exec(p);
    if (m && site.versions?.[m[1]]) return { status: 200, body: { results: site.versions[m[1]].map((n) => ({ number: n })), _links: {} } };
  }
  if (p === '/wiki/api/v2/attachments') {
    assert.equal(url.searchParams.get('status'), 'current,archived,trashed');
    if (url.searchParams.get('cursor') === 'abc') return { status: 200, body: { results: site.attachmentsPage2, _links: { base: BASE } } };
    return { status: 200, body: { results: site.attachmentsPage1, _links: { next: '/wiki/api/v2/attachments?cursor=abc&limit=250', base: BASE } } };
  }
  if (p === '/wiki/api/v2/spaces/100/pages') {
    const statuses = url.searchParams.get('status');
    if (statuses.includes('trashed')) return { status: 200, body: { results: [] } };
    assert.equal(url.searchParams.get('body-format'), 'storage');
    return { status: 200, body: { results: site.pages } };
  }
  if (p === '/wiki/api/v2/spaces/100/blogposts') return { status: 200, body: { results: [] } };
  if (p === '/wiki/api/v2/spaces/200/pages' || p === '/wiki/api/v2/spaces/200/blogposts') {
    return { status: 200, body: { results: [{ id: '201', title: 'Bad', spaceId: '200', status: 'current', body: { storage: { value: '' } } }] } };
  }
  if (p === '/wiki/api/v2/attachments/att2' && method === 'GET') {
    return { status: 200, body: { ...site.attachmentsPage1[1] } };
  }
  if (p === '/wiki/api/v2/attachments/att2' && method === 'DELETE') return { status: 204 };
  if (p === '/wiki/api/v2/attachments/att7' && method === 'GET') return { status: 200, body: { ...site.attachmentsPage2[2] } };
  if (p === '/wiki/api/v2/attachments/att7' && method === 'DELETE') return { status: 204 };
  return { status: 404, body: { message: `unexpected ${method} ${p}` } };
};

const call = (resolver, functionKey, payload = {}, context = {}) =>
  resolver({ call: { functionKey }, payload, context: { accountId: currentUser, ...context } });

async function drain(queue, worker) {
  for (let guard = 0; guard < 50; guard += 1) {
    const idx = forge.pushed.findIndex((e) => e.queue === queue);
    if (idx < 0) return;
    const [event] = forge.pushed.splice(idx, 1);
    await worker(event);
  }
  throw new Error(`queue ${queue} did not drain`);
}

test('database is set up on install', async () => {
  await app.lifecycle();
  await drain('coam-migrate', app.migrateWorker);
  assert.ok(forge.kv.get('schema'), 'schema version stored');
});

test('non-admins are refused by the admin console', async () => {
  currentUser = 'user-1';
  const res = await call(app.adminResolver, 'startScan');
  assert.equal(res.forbidden, true);
  currentUser = 'admin-1';
});

test('a full scan indexes the site and analyses references', async () => {
  const started = await call(app.adminResolver, 'startScan');
  assert.equal(started.status, 'running');
  await drain('coam-scan', app.scanWorker);

  const state = forge.kv.get('scan:state');
  assert.equal(state.status, 'done', JSON.stringify(state));
  assert.equal(state.counters.attachments, 8);
  assert.equal(state.counters.comments, 2, 'footer comments read');
  assert.equal(state.counters.pages, 2);

  const atts = db.table('attachments');
  assert.equal(atts.get('att1').is_referenced, 1, 'image shown on its page is used');
  assert.equal(atts.get('att2').is_referenced, 0, 'zip not referenced anywhere is unused');
  assert.equal(atts.get('att7').is_referenced, 1, 'file shown only in a comment (reply) is used');
  const planung = atts.get('att8');
  assert.equal(planung.version_number, 1, 'real number of versions, not the latest version number');
  assert.equal(planung.api_version, 45);
  assert.equal(planung.stored_bytes, 18_000_000, 'size counts the one version that exists');
  assert.equal(atts.get('att3').is_referenced, 1, 'file linked from another page is used');
  assert.ok((state.skipped || []).some((x) => x.space === '(inline comments)'), 'unreadable inline comments are noted, scan still finishes');
  assert.equal(atts.get('att1').type_category, 'image');
  assert.ok(atts.get('att4').trashed_seen_at, 'trashed attachment gets a first-seen time');
  assert.equal(atts.get('att1').space_id, '100', 'space copied from the page');
  assert.equal(atts.get('att1').container_status, 'current', 'page status copied to the file');
  assert.equal(atts.get('att6').dup_count, 2, 'same name and size on two pages');
  assert.equal(atts.get('att1').dup_keep, 1, 'lowest id is the copy kept');
  assert.equal(atts.get('att6').dup_keep, 0, 'the other copy is an extra');
  const sqlText = forge.sqlLog.map((l) => l.query).join('\n');
  assert.ok(!/attachments a\s+LEFT JOIN contents/i.test(sqlText), 'no attachment-wide join with pages');
  assert.ok(!/GROUP BY d?\.?dup_key/i.test(sqlText), 'no GROUP BY over all duplicate keys');

  const refs = [...db.table('attachment_refs').values()].filter((r) => r.source_id !== 'c1');
  assert.equal(refs.length, 1);
  assert.equal(refs[0].target_title, 'Two');
  assert.equal(refs[0].target_space_key, 'ENG', 'missing space key defaults to the source space');

  assert.equal(forge.kv.get('baseUrl'), BASE);
  assert.ok(forge.kv.get('summary'), 'summary snapshot stored');
  const events = [...db.table('audit_log').values()].map((r) => r.event);
  assert.ok(events.includes('scan.started') && events.includes('scan.finished'));
});

test('a request is created, approved and executed with an audit trail', async () => {
  const created = await call(app.adminResolver, 'createRequest', {
    action: 'trash_attachment', selection: { ids: ['att2', 'att4'] }, note: 'cleanup',
  });
  assert.equal(created.error, undefined, created.error);
  assert.equal(created.itemCount, 1, 'trashed att4 is filtered out for a trash action');

  const decided = await call(app.adminResolver, 'decideRequest', { id: created.id, approve: true });
  assert.equal(decided.status, 'approved');
  await drain('coam-exec', app.execWorker);

  const req = db.table('requests').get(created.id);
  assert.equal(req.status, 'done');
  assert.equal(db.table('attachments').get('att2').status, 'trashed');
  const deletes = forge.confluenceLog.filter((c) => c.method === 'DELETE');
  assert.deepEqual(deletes.map((d) => d.path), ['/wiki/api/v2/attachments/att2']);
  assert.ok(deletes.every((d) => d.principal === 'app'));

  const events = [...db.table('audit_log').values()].map((r) => r.event);
  for (const e of ['request.created', 'request.approved', 'attachment.trashed', 'request.finished']) {
    assert.ok(events.includes(e), `audit has ${e}`);
  }
});

test('an "unused" clean-up skips files the latest scan found in use', async () => {
  const created = await call(app.adminResolver, 'createRequest', {
    action: 'trash_attachment', selection: { ids: ['att7'] }, params: { unused: true },
  });
  assert.equal(created.error, undefined, created.error);
  assert.deepEqual(JSON.parse(db.table('requests').get(created.id).params), { unused: true });
  await call(app.adminResolver, 'decideRequest', { id: created.id, approve: true });
  const before = forge.confluenceLog.length;
  await drain('coam-exec', app.execWorker);
  const item = db.table('request_items').get(`${created.id}|att7`);
  assert.equal(item.status, 'skipped');
  assert.match(item.message, /In use/);
  assert.ok(!forge.confluenceLog.slice(before).some((c) => c.method === 'DELETE'), 'nothing deleted');
});

test('dashboard figures are served from cache and recalculated in the background', async () => {
  currentUser = 'admin-1';
  // A cleanup job finished in the previous test, so the cached figures are stale.
  const first = await call(app.adminResolver, 'getSummary');
  assert.ok(first.totals, 'cached figures are returned at once');
  assert.equal(first.refreshing, true);
  assert.ok(forge.pushed.some((e) => e.queue === 'coam-scan' && e.body.summary === 'site'), 'recalculation queued');
  await drain('coam-scan', app.scanWorker);
  const second = await call(app.adminResolver, 'getSummary');
  assert.equal(second.refreshing, false);

  currentUser = 'spaceadmin-1';
  const ctx = { extension: { space: { key: 'ENG', id: '100' } } };
  const pending = await call(app.spaceResolver, 'getSpaceSummary', {}, ctx);
  assert.equal(pending.pending, true, 'no cached space figures yet');
  await drain('coam-scan', app.scanWorker);
  const ready = await call(app.spaceResolver, 'getSpaceSummary', {}, ctx);
  assert.ok(ready.totals);
  assert.equal(ready.refreshing, false);
  currentUser = 'admin-1';
});

test('a request cannot be approved twice', async () => {
  const created = await call(app.adminResolver, 'createRequest', { action: 'trash_attachment', selection: { ids: ['att1'] } });
  await call(app.adminResolver, 'decideRequest', { id: created.id, approve: false });
  const again = await call(app.adminResolver, 'decideRequest', { id: created.id, approve: true });
  assert.match(again.error, /already rejected/);
});

test('space admins are scoped to their space and cannot approve', async () => {
  currentUser = 'spaceadmin-1';
  const ctx = { extension: { space: { key: 'ENG', id: '100' } } };
  const status = await call(app.spaceResolver, 'getStatus', {}, ctx);
  assert.equal(status.scope.spaceKey, 'ENG');
  assert.equal(status.scope.isAdmin, false);
  const list = await call(app.spaceResolver, 'listAttachments', { filters: { spaceId: '999' } }, ctx);
  assert.equal(list.error, undefined);
  const listQuery = forge.sqlLog.filter((l) => l.query.startsWith('SELECT a.id, a.')).at(-1);
  assert.ok(listQuery && !/ORDER BY/.test(listQuery.query), 'few matches: IDs fetched unsorted and sorted in code');
  const lastSelect = forge.sqlLog.filter((l) => l.query.includes('FROM attachments a')).at(-1);
  assert.equal(lastSelect.params[0], '100', 'space scope comes from context, not from the payload');
  assert.equal(app.spaceResolver.defs.decideRequest, undefined, 'no approve endpoint in the space resolver');

  currentUser = 'spaceadmin-2'; // only the v2 permitted-operations endpoint reports admin
  const viaV2 = await call(app.spaceResolver, 'getStatus', {}, ctx);
  assert.equal(viaV2.error, undefined, viaV2.error);

  currentUser = 'user-2';
  const denied = await call(app.spaceResolver, 'getStatus', {}, ctx);
  assert.equal(denied.forbidden, true);
});

test('a space whose content keeps failing is skipped with the real SQL reason, and the scan finishes', async () => {
  currentUser = 'admin-1';
  site.extraSpaces = [{ id: '200', key: 'BAD', name: 'Broken', type: 'global', status: 'current' }];
  const realSql = forge.sql;
  forge.sql = async (q, p) => {
    if (q.startsWith('INSERT INTO contents') && p.includes('201')) {
      const err = new Error('Unknown SQL execution error');
      err.code = 'SQL_EXECUTION_ERROR';
      err.context = { debug: { code: 'ER_DATA_TOO_LONG', message: "Data too long for column 'title' at row 1" } };
      throw err;
    }
    return realSql(q, p);
  };
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0); // skip retry back-off in the test
  try {
    await call(app.adminResolver, 'startScan');
    await drain('coam-scan', app.scanWorker);
  } finally {
    globalThis.setTimeout = realTimeout;
    forge.sql = realSql;
    site.extraSpaces = [];
  }
  const state = forge.kv.get('scan:state');
  assert.equal(state.status, 'done', JSON.stringify(state).slice(0, 500));
  assert.equal(state.counters.skippedSpaces, 1);
  assert.equal(state.skipped[0].space, 'BAD');
  assert.match(state.skipped[0].error, /ER_DATA_TOO_LONG: Data too long/);
});

test('an interrupted database setup is detected and repaired', async () => {
  currentUser = 'admin-1';
  const realSql = forge.sql;
  let columnsExist = false;
  forge.sql = async (q, p) => {
    if (q.startsWith('SELECT stored_bytes, dup_count') && !columnsExist) {
      const err = new Error('Unknown SQL execution error');
      err.context = { debug: { code: 'ER_BAD_FIELD_ERROR', message: "Unknown column 'stored_bytes' in 'field list'" } };
      throw err;
    }
    return realSql(q, p);
  };
  const { resetSchemaCheck } = await import('../src/backend/resolvers/common.js');
  resetSchemaCheck(); // as in a fresh function instance
  try {
    const status = await call(app.adminResolver, 'getStatus');
    assert.equal(status.ready, false, 'reports not ready instead of failing later');
    assert.ok(forge.pushed.some((e) => e.queue === 'coam-migrate'), 'setup is queued again');
    columnsExist = true; // the migration creates them
    await drain('coam-migrate', app.migrateWorker);
    const again = await call(app.adminResolver, 'getStatus');
    assert.equal(again.ready, true);
  } finally {
    forge.sql = realSql;
  }
});

test('database setup never runs twice at the same time', async () => {
  const { migrationRunner } = await import('./support/stubs/sql.js');
  const realRun = migrationRunner.run;
  let running = 0;
  let maxParallel = 0;
  migrationRunner.run = async function run() {
    running += 1;
    maxParallel = Math.max(maxParallel, running);
    await new Promise((r) => setTimeout(r, 200));
    running -= 1;
    return realRun.call(this);
  };
  try {
    forge.kv.delete('schema');
    await Promise.all([app.migrateWorker({ body: { reason: 'a' } }), app.migrateWorker({ body: { reason: 'b' } }), app.migrateWorker({ body: { reason: 'c' } })]);
  } finally {
    migrationRunner.run = realRun;
  }
  assert.equal(maxParallel, 1);
  assert.ok(forge.kv.get('schema'), 'schema marked ready by the run that held the lock');
});

test('a Confluence rate limit pauses the scan instead of failing it', async () => {
  currentUser = 'admin-1';
  const realConfluence = forge.confluence;
  let limited = 0;
  forge.confluence = async (path, options, principal) => {
    if (path.startsWith('/wiki/api/v2/attachments?') && limited < 1) {
      limited += 1;
      return { status: 429, body: { message: 'Rate limited' }, headers: { 'Retry-After': '1800' } };
    }
    return realConfluence(path, options, principal);
  };
  try {
    await call(app.adminResolver, 'startScan');
    const ev = forge.pushed.find((e) => e.queue === 'coam-scan');
    forge.pushed.splice(forge.pushed.indexOf(ev), 1);
    await app.scanWorker(ev);
    let state = forge.kv.get('scan:state');
    assert.equal(state.status, 'running', 'not failed');
    assert.ok(state.pausedUntil, 'pause recorded for the UI');
    const next = forge.pushed.find((e) => e.queue === 'coam-scan');
    assert.equal(next.delayInSeconds, 900, 'resumes later (queue delay is capped at 15 minutes)');
    // Pretend the pause is over, then let the scan finish.
    state.pausedUntil = new Date(Date.now() - 1000).toISOString();
    forge.kv.set('scan:state', state);
    await drain('coam-scan', app.scanWorker);
    state = forge.kv.get('scan:state');
    assert.equal(state.status, 'done');
  } finally {
    forge.confluence = realConfluence;
  }
});

test('the usage guard refuses scans and resumes a paused scan when allowed', async () => {
  currentUser = 'admin-1';
  // The app counts its own SQL requests.
  const usage0 = await call(app.adminResolver, 'getUsage');
  assert.ok(usage0.used > 0, 'SQL requests are counted');

  const blocked = await call(app.adminResolver, 'correctUsage', { sqlRequests: 95000 });
  assert.equal(blocked.blocked, true);
  const refused = await call(app.adminResolver, 'startScan');
  assert.equal(refused.budget, true);
  assert.match(refused.error, /Scans are stopped for this month/);
  const status = await call(app.adminResolver, 'getStatus');
  assert.equal(status.usage.blocked, true, 'the UI is told');
  const summary = await call(app.adminResolver, 'getSummary', { refresh: true });
  assert.equal(summary.frozen, true, 'no background recalculation while blocked');
  assert.ok(!forge.pushed.some((e) => e.queue === 'coam-scan'), 'nothing queued');

  // A scan paused by the guard resumes once usage is below the limit again.
  forge.kv.set('scan:state', { ...forge.kv.get('scan:state'), status: 'paused', pauseReason: 'budget', phase: 'dups', dupCursor: '' });
  await app.daily();
  assert.equal(forge.kv.get('scan:state').status, 'paused', 'stays paused while blocked');
  await call(app.adminResolver, 'correctUsage', { sqlRequests: 0 });
  await app.daily();
  assert.equal(forge.kv.get('scan:state').status, 'running', 'resumed');
  await drain('coam-scan', app.scanWorker);
  assert.equal(forge.kv.get('scan:state').status, 'done');
});

test('old versions are deleted by their real numbers, permission errors are explained, failed items can be retried', async () => {
  currentUser = 'admin-1';
  // att1: versions 3,5,6,7 (gaps from earlier deletions). attX: the app has no permission.
  let versions = [3, 5, 6, 7];
  const deletedNumbers = [];
  const realConfluence = forge.confluence;
  forge.confluence = async (path, options, principal) => {
    const method = options.method || 'GET';
    if (path.startsWith('/wiki/api/v2/attachments/att1/versions')) {
      return { status: 200, body: { results: versions.map((n) => ({ number: n })) } };
    }
    if (path.startsWith('/wiki/api/v2/attachments/att1')) {
      return { status: 200, body: { id: 'att1', status: 'current', fileSize: 1000, version: { number: versions.at(-1) } } };
    }
    const del = /^\/wiki\/rest\/api\/content\/att1\/version\/(\d+)$/.exec(path);
    if (del && method === 'DELETE') {
      const n = Number(del[1]);
      if (!versions.includes(n)) return { status: 404, body: { message: 'Historical version number not found' } };
      versions = versions.filter((v) => v !== n);
      deletedNumbers.push(n);
      return { status: 204 };
    }
    if (path.startsWith('/wiki/api/v2/attachments/att3')) {
      if (path.includes('/versions')) return { status: 200, body: { results: [{ number: 1 }, { number: 2 }, { number: 3 }] } };
      return { status: 200, body: { id: 'att3', status: 'current', fileSize: 1000, version: { number: 3 } } };
    }
    if (/\/content\/att3\/version\//.test(path)) return { status: 403, body: { message: 'PermissionException' } };
    return realConfluence(path, options, principal);
  };
  try {
    const atts = db.table('attachments');
    atts.get('att1').version_number = 7;
    atts.get('att1').status = 'current';
    atts.get('att3').version_number = 3;
    const created = await call(app.adminResolver, 'createRequest', {
      action: 'prune_versions', selection: { ids: ['att1', 'att3'] }, params: { keep: 2 },
    });
    assert.equal(created.error, undefined, created.error);
    // Expected versions as Confluence reports them now.
    for (const item of db.table('request_items').values()) {
      if (item.request_id === created.id) item.expected_version = item.item_id === 'att1' ? 7 : 3;
    }
    await call(app.adminResolver, 'decideRequest', { id: created.id, approve: true });
    await drain('coam-exec', app.execWorker);

    assert.deepEqual(deletedNumbers, [3, 5], 'oldest existing versions, not version 1');
    assert.deepEqual(versions, [6, 7], 'newest two kept');
    const items = [...db.table('request_items').values()].filter((i) => i.request_id === created.id);
    assert.equal(items.find((i) => i.item_id === 'att1').status, 'done');
    const denied = items.find((i) => i.item_id === 'att3');
    assert.equal(denied.status, 'failed');
    assert.match(denied.message, /No permission/);

    const retry = await call(app.adminResolver, 'retryFailed', { id: created.id });
    assert.equal(retry.error, undefined, retry.error);
    assert.equal(retry.itemCount, 1, 'only the failed item');
  } finally {
    forge.confluence = realConfluence;
  }
});

test('after an update that added a permission, administrators are not locked out', async () => {
  const realConfluence = forge.confluence;
  class NeedsAuthenticationError extends Error {
    constructor() { super('Authentication Required'); this.name = 'NeedsAuthenticationError'; this.code = 'NEEDS_AUTHENTICATION_ERR'; }
  }
  // Calls made as the user fail until the user allows the new permission.
  forge.confluence = async (path, options, principal) => {
    if (principal === 'user') throw new NeedsAuthenticationError();
    return realConfluence(path, options, principal);
  };
  try {
    currentUser = 'admin-consent';
    const status = await call(app.adminResolver, 'getStatus');
    assert.equal(status.forbidden, undefined, 'administrator recognised by the check made as the app');
    assert.equal(status.error, undefined, status.error);

    currentUser = 'user-consent';
    await assert.rejects(call(app.adminResolver, 'getStatus'), /Authentication Required/,
      'a non-admin is not let in: Forge asks them to allow access first');

    // If the app cannot check either, the consent error reaches Forge (which
    // then shows "Allow access") instead of a silent "not an administrator".
    forge.confluence = async (path, options, principal) => {
      if (principal === 'user') throw new NeedsAuthenticationError();
      if (path.startsWith('/wiki/rest/api/user?')) return { status: 403, body: { message: 'Forbidden' } };
      return realConfluence(path, options, principal);
    };
    currentUser = 'admin-consent-2';
    await assert.rejects(call(app.adminResolver, 'getStatus'), /Authentication Required/);

    // From the app's page in Confluence administration (which Confluence only
    // shows to administrators), an administrator gets in even then.
    currentUser = 'admin-consent-3';
    const fromPage = await call(app.adminResolver, 'getStatus', {}, { moduleKey: 'coam-admin', extension: { type: 'confluence:globalSettings' } });
    assert.equal(fromPage.forbidden, undefined, 'admin page relies on Confluence\'s own check');
    assert.equal(fromPage.error, undefined, fromPage.error);
  } finally {
    forge.confluence = realConfluence;
    currentUser = 'admin-1';
  }
});

test('on the admin page, a "no" from the check made as the user does not lock an administrator out', async () => {
  const realConfluence = forge.confluence;
  // Confluence answers the user's check, but without the administer operation.
  forge.confluence = async (path, options, principal) => {
    if (principal === 'user' && path.startsWith('/wiki/rest/api/user/current')) return { status: 200, body: { operations: [] } };
    if (path.startsWith('/wiki/rest/api/user?')) return { status: 200, body: { operations: [] } };
    return realConfluence(path, options, principal);
  };
  try {
    currentUser = 'admin-odd-answer';
    const page = await call(app.adminResolver, 'getStatus', {}, { moduleKey: 'coam-admin', extension: { type: 'confluence:globalSettings' } });
    assert.equal(page.forbidden, undefined);
    currentUser = 'admin-odd-answer-2';
    const elsewhere = await call(app.adminResolver, 'getStatus');
    assert.equal(elsewhere.forbidden, true, 'outside the admin page the answer stands');
  } finally {
    forge.confluence = realConfluence;
    currentUser = 'admin-1';
  }
});

test('real version counts survive later scans, and can be checked on demand', async () => {
  currentUser = 'admin-1';
  const atts = db.table('attachments');
  assert.equal(atts.get('att8').version_number, 1);

  // A new version is uploaded: the checked count goes up by one, not to 46.
  const att8 = site.attachmentsPage2.find((a) => a.id === 'att8');
  att8.version = { ...att8.version, number: 46 };
  site.versions.att8 = [45, 46];
  await call(app.adminResolver, 'startScan');
  await drain('coam-scan', app.scanWorker);
  assert.equal(forge.kv.get('scan:state').status, 'done');
  assert.equal(atts.get('att8').version_number, 2);
  assert.equal(atts.get('att8').api_version, 46);
  assert.equal(atts.get('att8').stored_bytes, 36_000_000);

  // Someone deletes version 45 in Confluence: the on-demand check corrects it.
  site.versions.att8 = [46];
  atts.get('att8').versions_checked_at = null;
  // Opening the admin page starts the one-time check after the update.
  forge.kv.delete('versions:initial');
  forge.kv.delete('versions:job');
  const status = await call(app.adminResolver, 'getStatus');
  assert.equal(status.versionCheck?.status, 'running', 'progress shown in the status');
  await drain('coam-scan', app.scanWorker);
  const again = await call(app.adminResolver, 'getStatus');
  assert.equal(again.versionCheck, null, 'runs once; nothing shown when finished');
  const { job } = await call(app.adminResolver, 'getVersionCheck');
  assert.equal(job.status, 'done');
  assert.ok(job.corrected >= 1);
  assert.equal(atts.get('att8').version_number, 1);
  assert.equal(atts.get('att8').stored_bytes, 18_000_000);
});

test('the version check walks the size index in small steps, across files of equal size', async () => {
  const { checkVersionCounts } = await import('../src/backend/versions.js');
  const atts = db.table('attachments');
  const ids = [];
  for (let i = 0; i < 1100; i += 1) {
    const id = `big${String(i).padStart(4, '0')}`;
    ids.push(id);
    // 1,100 files of the same size: more ties than one step reads.
    atts.set(id, { id, title: `${id}.bin`, status: 'current', file_size: 2_000_000, version_number: 3, api_version: 3, stored_bytes: 6_000_000, versions_checked_at: null });
    site.versions[id] = [3];
  }
  try {
    let cursor = null;
    let total = 0;
    for (let round = 0; round < 20; round += 1) {
      const res = await checkVersionCounts({ limit: 400, deadline: Date.now() + 60_000, cursor });
      total += res.checked;
      cursor = res.cursor;
      if (res.done) break;
    }
    assert.equal(total, 1100, 'every file checked once, none skipped at step boundaries');
    assert.ok(ids.every((id) => atts.get(id).version_number === 1 && atts.get(id).stored_bytes === 2_000_000));
  } finally {
    for (const id of ids) {
      atts.delete(id);
      delete site.versions[id];
    }
  }
});
