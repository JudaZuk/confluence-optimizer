// A deliberately small fake of Forge SQL for the smoke test. It stores rows
// written with INSERT and answers the handful of queries the scan and the
// review queue depend on. Every other statement is accepted and returns
// nothing, which is enough to execute (and type-check) the code paths.

export function createFakeDb() {
  const tables = new Map();
  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const keyOf = (name, row) => (name === 'request_items' ? `${row.request_id}|${row.item_id}` : String(row.id));

  function insert(query, params) {
    const m = /INSERT INTO (\w+) \(([^)]+)\) VALUES/.exec(query);
    const name = m[1];
    const cols = m[2].split(',').map((c) => c.trim());
    const literalStatus = /'pending', \?, \?\)$/m.test(query.trim()) && name === 'requests';
    const per = literalStatus ? cols.length - 1 : cols.length;
    const t = table(name);
    for (let i = 0; i < params.length; i += per) {
      const values = params.slice(i, i + per);
      const row = {};
      let vi = 0;
      for (const c of cols) {
        if (literalStatus && c === 'status') row[c] = 'pending';
        else row[c] = values[vi++];
      }
      const existing = t.get(keyOf(name, row));
      if (!existing) {
        t.set(keyOf(name, row), row);
        continue;
      }
      // Version count kept once checked (VERSION_COUNT_SQL in scan.js).
      if (name === 'attachments' && 'api_version' in row && query.includes('versions_checked_at IS NULL OR api_version IS NULL')) {
        const known = existing.versions_checked_at != null && existing.api_version != null;
        const count = Math.max(1, known ? existing.version_number + row.api_version - existing.api_version : row.version_number);
        existing.version_number = count;
        existing.stored_bytes = row.file_size * count;
      }
      // Like MySQL: on a duplicate key only the listed columns change.
      const updates = [...query.matchAll(/(\w+) = VALUES\(\1\)/g)].map((x) => x[1]);
      for (const c of updates) existing[c] = row[c];
      if ('trashed_seen_at' in row) {
        existing.trashed_seen_at = row.status === 'trashed' ? existing.trashed_seen_at || row.trashed_seen_at : null;
      }
    }
    return { rows: { affectedRows: params.length / per } };
  }

  async function handle(query, params) {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q.startsWith('INSERT INTO')) return insert(q, params);

    if (q.startsWith('SELECT id, space_key FROM spaces WHERE scan_id = ? ORDER BY id')) {
      const rows = [...table('spaces').values()]
        .filter((r) => r.scan_id === params[0])
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return { rows };
    }
    if (q.startsWith('SELECT id, space_key FROM spaces WHERE scan_id = ? AND id > ?')) {
      const rows = [...table('spaces').values()]
        .filter((r) => r.scan_id === params[0] && String(r.id) > String(params[1]))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return { rows: rows.slice(0, 1) };
    }
    if (q.startsWith('SELECT id, title, container_id, is_referenced, space_id, container_status, container_modified_at FROM attachments WHERE container_id IN')) {
      const after = params[params.length - 1];
      const ids = params.slice(0, -1);
      const rows = [...table('attachments').values()]
        .filter((r) => ids.includes(r.container_id) && String(r.id) > String(after))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return { rows: rows.slice(0, 1000) };
    }
    if (q.startsWith('UPDATE attachments SET space_id = ?, container_status = ?, container_modified_at = ?, is_referenced = ?')) {
      const [spaceId, status, modified, referenced, ...ids] = params;
      for (const r of table('attachments').values()) {
        if (ids.includes(r.id)) Object.assign(r, { space_id: spaceId, container_status: status, container_modified_at: modified, is_referenced: referenced });
      }
      return { rows: { affectedRows: ids.length } };
    }
    if (q.startsWith('SELECT id, dup_key, status, dup_count, dup_keep FROM attachments')) {
      const rows = [...table('attachments').values()]
        .filter((r) => String(r.dup_key) > String(params[0]))
        .sort((a, b) => String(a.dup_key).localeCompare(String(b.dup_key)));
      return { rows: rows.slice(0, 2000) };
    }
    if (q.startsWith('UPDATE attachments SET dup_count = ?, dup_keep = ?')) {
      const [count, keep, ...ids] = params;
      for (const r of table('attachments').values()) if (ids.includes(r.id)) Object.assign(r, { dup_count: count, dup_keep: keep });
      return { rows: { affectedRows: ids.length } };
    }
    if (q.startsWith('SELECT id, title, container_id FROM attachments WHERE container_id IN')) {
      return { rows: [...table('attachments').values()].filter((r) => params.includes(r.container_id)) };
    }
    if (q.startsWith('UPDATE attachments SET is_referenced = 0 WHERE container_id IN')) {
      for (const r of table('attachments').values()) if (params.includes(r.container_id)) r.is_referenced = 0;
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith('UPDATE attachments SET is_referenced = 1 WHERE id IN')) {
      for (const r of table('attachments').values()) if (params.includes(r.id)) r.is_referenced = 1;
      return { rows: { affectedRows: 1 } };
    }
    // Finalize: references, 200 at a time, and the files they mark as used.
    if (q.startsWith('SELECT id FROM attachment_refs WHERE scan_id = ? AND id > ?')) {
      const rows = [...table('attachment_refs').values()]
        .filter((r) => r.scan_id === params[0] && String(r.id) > String(params[1]))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      return { rows: rows.slice(0, 200).map((r) => ({ id: r.id })) };
    }
    if (q.startsWith('UPDATE attachment_refs r JOIN spaces s ON s.space_key = r.target_space_key')) {
      for (const r of table('attachment_refs').values()) {
        if (!params.includes(r.id) || !['page', 'blogpost'].includes(r.target_kind)) continue;
        const space = [...table('spaces').values()].find((x) => x.space_key === r.target_space_key);
        const c = space && [...table('contents').values()].find((x) => x.space_id === space.id && x.title === r.target_title && x.kind === r.target_kind);
        if (c) r.resolved_target_id = c.id;
      }
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith('UPDATE attachment_refs SET resolved_target_id = target_content_id')) {
      for (const r of table('attachment_refs').values()) if (params.includes(r.id) && r.target_kind === 'id') r.resolved_target_id = r.target_content_id;
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith('UPDATE attachments a JOIN attachment_refs r ON r.resolved_target_id = a.container_id')) {
      const refs = [...table('attachment_refs').values()].filter((r) => params.includes(r.id) && r.resolved_target_id);
      for (const a of table('attachments').values()) {
        if (refs.some((r) => r.resolved_target_id === a.container_id && (r.filename === a.title || r.filename === '*'))) a.is_referenced = 1;
      }
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith('SELECT id, stored_bytes, version_number, api_version, versions_checked_at, status FROM attachments USE INDEX (idx_att_stored)')) {
      const limit = Number(/LIMIT (\d+)/.exec(q)[1]);
      const [min, ...rest] = params;
      const max = q.includes('stored_bytes <= ?') ? rest.shift() : null;
      const exclude = new Set(rest);
      const rows = [...table('attachments').values()]
        .filter((r) => r.stored_bytes >= min && (max == null || r.stored_bytes <= max) && !exclude.has(r.id))
        .sort((a, b) => b.stored_bytes - a.stored_bytes)
        .slice(0, limit);
      return { rows: rows.map((r) => ({ id: r.id, stored_bytes: r.stored_bytes, version_number: r.version_number, api_version: r.api_version ?? null, versions_checked_at: r.versions_checked_at ?? null, status: r.status })) };
    }
    if (q.startsWith('UPDATE attachments SET version_number = CASE id')) {
      const n = (params.length - 1) / 7;
      const pairs = (from) => new Map(Array.from({ length: n }, (_, i) => [params[from + i * 2], params[from + i * 2 + 1]]));
      const counts = pairs(0);
      const latest = pairs(2 * n);
      const now = params[6 * n];
      for (const id of params.slice(6 * n + 1)) {
        const r = table('attachments').get(id);
        if (!r) continue;
        r.version_number = counts.get(id);
        r.api_version = latest.get(id);
        r.stored_bytes = r.file_size * Math.max(1, counts.get(id));
        r.versions_checked_at = now;
      }
      return { rows: { affectedRows: n } };
    }
    if (q.startsWith('SELECT is_referenced FROM attachments WHERE id = ?')) {
      const r = table('attachments').get(params[0]);
      return { rows: r ? [{ is_referenced: r.is_referenced }] : [] };
    }
    if (q.startsWith('SELECT id, space_id FROM contents WHERE id IN')) {
      return { rows: [...table('contents').values()].filter((r) => params.includes(r.id)).map((r) => ({ id: r.id, space_id: r.space_id })) };
    }
    if (q.startsWith('SELECT a.id, a.title, a.space_id, COALESCE(a.api_version, a.version_number) AS api_version')) {
      // Review queue item resolution (selection by ids).
      return {
        rows: [...table('attachments').values()]
          .filter((r) => params.includes(r.id) && ['current', 'archived'].includes(r.status))
          .map((r) => ({ ...r, api_version: r.api_version ?? r.version_number, bytes: r.file_size * r.version_number })),
      };
    }
    if (q.startsWith('SELECT * FROM requests WHERE id = ?') || q.startsWith('SELECT status FROM requests WHERE id = ?') ||
        q.startsWith('SELECT freed_bytes FROM requests WHERE id = ?')) {
      const r = table('requests').get(params[0]);
      return { rows: r ? [r] : [] };
    }
    if (q.startsWith('UPDATE requests SET status = ?, decided_by')) {
      const r = table('requests').get(params[4]);
      if (!r || r.status !== 'pending') return { rows: { affectedRows: 0 } };
      Object.assign(r, { status: params[0], decided_by: params[1] });
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith("UPDATE requests SET status = 'running'")) {
      const r = table('requests').get(params[2]);
      if (!r || !['approved', 'running'].includes(r.status)) return { rows: { affectedRows: 0 } };
      r.status = 'running';
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith('UPDATE requests SET status = ?, finished_at')) {
      const r = table('requests').get(params[2]);
      r.status = params[0];
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith("SELECT item_id FROM request_items WHERE request_id = ? AND status = 'failed'")) {
      return { rows: [...table('request_items').values()].filter((i) => i.request_id === params[0] && i.status === 'failed') };
    }
    if (q.startsWith("SELECT * FROM request_items WHERE request_id = ? AND status = 'pending'")) {
      return { rows: [...table('request_items').values()].filter((i) => i.request_id === params[0] && i.status === 'pending') };
    }
    if (q.startsWith('UPDATE request_items SET status = ?')) {
      const item = table('request_items').get(`${params[3]}|${params[4]}`);
      Object.assign(item, { status: params[0], message: params[1] });
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith("SELECT SUM(status = 'done')")) {
      const items = [...table('request_items').values()].filter((i) => i.request_id === params[0]);
      const count = (s) => items.filter((i) => i.status === s).length;
      return { rows: [{ done: count('done'), failed: count('failed'), skipped: count('skipped') }] };
    }
    if (q.startsWith("UPDATE attachments SET status = 'trashed'")) {
      const r = table('attachments').get(params[1]);
      if (r) r.status = 'trashed';
      return { rows: { affectedRows: 1 } };
    }
    if (q.startsWith('SELECT')) return { rows: q.includes('COUNT(*)') ? [{ n: 0 }] : [] };
    return { rows: { affectedRows: 0 } };
  }

  return { tables, table, handle };
}
