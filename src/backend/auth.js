// Server-side permission checks. The UI hides what a user may not do, but the
// resolvers never trust the UI: every call is checked here, as the user.

import { queryOne } from './db/sql.js';
import { getCurrentUserOperations, getSpaceOperationsForUser, getSpacePermittedOperations, getUserOperationsAsApp } from './confluence.js';

export class ForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.forbidden = true;
  }
}

// Small per-instance cache; Forge reuses warm function instances.
const cache = new Map();
const TTL_MS = 60 * 1000;

async function cached(key, fn) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  const value = await fn();
  cache.set(key, { value, expires: Date.now() + TTL_MS });
  if (cache.size > 500) cache.delete(cache.keys().next().value);
  return value;
}

/**
 * True when Confluence refused a call made as the user because the user has not
 * (yet) allowed the app's current permissions, for example after an update that
 * added a permission. Such errors must reach Forge unchanged: Forge then shows
 * the user the "Allow access" prompt. Treating them as "not an admin" would hide
 * that prompt and lock everyone out.
 */
export function needsUserConsent(err) {
  return Boolean(
    err && (err.name === 'NeedsAuthenticationError' || err.constructor?.name === 'NeedsAuthenticationError' ||
      err.code === 'NEEDS_AUTHENTICATION_ERR' || err.needsAuthentication),
  );
}

function rethrowConsent(err) {
  if (needsUserConsent(err)) {
    console.warn('user has not yet allowed the app\'s current permissions; asking Forge to show "Allow access"');
    throw err;
  }
}

const hasOp = (ops, operation, targetType) =>
  Array.isArray(ops) && ops.some((o) => o?.operation === operation && o?.targetType === targetType);

/**
 * True when the request comes from the app's page in Confluence administration
 * (module coam-admin, type confluence:globalSettings). Forge sets the module in
 * the call's context; the browser cannot change it. Confluence itself only
 * shows its administration pages to Confluence administrators.
 */
export function fromAdminPage(context) {
  return context?.moduleKey === 'coam-admin' || context?.extension?.type === 'confluence:globalSettings';
}

/**
 * True when the signed-in user is a Confluence administrator.
 *
 * 1. Ask Confluence as the user. "Administrator" is final; outside the admin
 *    page, "not an administrator" is final too.
 * 2. Otherwise (the call failed, typically right after an update that added a
 *    permission the user has not allowed yet), ask as the app.
 * 3. If neither confirms it and the call comes from the app's page in
 *    Confluence administration, rely on Confluence's own check: it only shows
 *    that page to Confluence administrators.
 * 4. Otherwise pass a consent error on to Forge (it shows "Allow access").
 */
export async function isSiteAdmin(accountId, { adminPage = false } = {}) {
  if (!accountId) return false;
  const hit = cache.get(`site:${accountId}`);
  if (hit && hit.expires > Date.now()) return hit.value;
  const remember = (value) => {
    cache.set(`site:${accountId}`, { value, expires: Date.now() + TTL_MS });
    return value;
  };

  let userErr = null;
  try {
    const user = await getCurrentUserOperations();
    if (hasOp(user?.operations, 'administer', 'application')) return remember(true);
    if (Array.isArray(user?.operations) && !adminPage) return remember(false);
    console.warn(`site admin check as the user: ${Array.isArray(user?.operations) ? `no administer operation (${user.operations.length} operations)` : 'no operations returned'}`);
  } catch (err) {
    userErr = err;
    console.warn(`site admin check as the user failed (${err.status || err.code || err.name}: ${err.message})`);
  }

  try {
    const user = await getUserOperationsAsApp(accountId);
    if (hasOp(user?.operations, 'administer', 'application')) return remember(true);
    console.warn(`site admin check as the app: ${Array.isArray(user?.operations) ? `no administer operation (${user.operations.length} operations)` : 'no operations returned'}`);
  } catch (appErr) {
    console.warn(`site admin check as the app failed: ${appErr.status || ''} ${appErr.message}`);
  }

  if (adminPage) {
    console.warn('site admin check: no answer from Confluence; allowing because the call comes from the app page in Confluence administration');
    return true; // not cached: the next call asks Confluence again
  }
  if (userErr) rethrowConsent(userErr);
  return false;
}

/**
 * True when the signed-in user administers the given space (or the site).
 * Asks Confluence as the user: REST v2 permitted operations first, REST v1 as a
 * fallback. The outcome is logged (without personal data) to help diagnose
 * permission problems with `forge logs`.
 */
export async function isSpaceAdmin(accountId, spaceKey, spaceId) {
  if (!accountId || !spaceKey) return false;
  if (await isSiteAdmin(accountId)) return true;
  return cached(`space:${accountId}:${spaceKey}`, async () => {
    const attempts = [];
    if (spaceId) {
      try {
        const res = await getSpacePermittedOperations(spaceId);
        const ops = res?.operations || res?.results || [];
        attempts.push(`v2: ${ops.map((o) => `${o.operation}/${o.targetType}`).join(',') || 'none'}`);
        if (hasOp(ops, 'administer', 'space')) return true;
      } catch (err) {
        rethrowConsent(err);
        attempts.push(`v2 failed: ${err.status || ''} ${err.message}`);
      }
    }
    try {
      const space = await getSpaceOperationsForUser(spaceKey);
      const ops = space?.operations || [];
      attempts.push(`v1: ${ops.map((o) => `${o.operation}/${o.targetType}`).join(',') || 'none'}`);
      if (hasOp(ops, 'administer', 'space')) return true;
    } catch (err) {
      rethrowConsent(err);
      attempts.push(`v1 failed: ${err.status || ''} ${err.message}`);
    }
    console.warn(`space admin check denied for space ${spaceKey}: ${attempts.join(' | ')}`);
    return false;
  });
}

async function spaceIdForKey(spaceKey) {
  try {
    const row = await queryOne('SELECT id FROM spaces WHERE space_key = ?', [spaceKey]);
    return row ? String(row.id) : null;
  } catch {
    return null;
  }
}

export async function requireSiteAdmin(context) {
  if (!(await isSiteAdmin(context?.accountId, { adminPage: fromAdminPage(context) }))) {
    throw new ForbiddenError('Only Confluence administrators can use this page.');
  }
}

/** Returns the space from the module context after checking the user administers it. */
export async function requireSpaceAdmin(context) {
  const space = context?.extension?.space;
  if (!space?.key) throw new ForbiddenError('No space in context.');
  if (!(await isSpaceAdmin(context.accountId, space.key, space.id ? String(space.id) : await spaceIdForKey(space.key)))) {
    throw new ForbiddenError('Only space administrators can use storage cleanup for this space.');
  }
  return space;
}
