import { db } from '../../config/firebase';
import { DocumentSnapshot, Query } from 'firebase-admin/firestore';
import type { InterviewDoc } from '../../interfaces/interview.interface';
import { resolveInterviewDurationSec } from './v2-live-interview.persistence';
import { resolveAdminActor } from './admin-accounts.service';

export type InterviewOriginFilter = 'ALL' | 'invited' | 'interview_link' | 'onboarded';

export interface AdminInterviewListInput {
  actorUid: string;
  pageSize: number;
  cursor?: string | null;
  sort?: string;
  search?: string;
  status?: string;
  origin?: string;
  userId?: string;
  interviewLinkId?: string;
  audience?: string;
  creatorId?: string;
}

export interface AdminInterviewListResult {
  interviews: Array<Record<string, unknown> & { id: string; origin: InterviewOrigin }>;
  nextCursor: string | null;
  total: number | null;
}

type InterviewOrigin = 'invited' | 'interview_link' | 'onboarded';
type InterviewRow = Record<string, unknown> & { id: string };

/** Only fields the admin list UI needs — never pull conversation / system prompt. */
const LIST_SELECT = [
  'userId',
  'mode',
  'status',
  'candidateName',
  'candidateEmail',
  'createdAt',
  'startedAt',
  'completedAt',
  'durationSec',
  'liveElapsedSec',
  'endReason',
  'inviteId',
  'interviewLinkId',
  'interviewOrigin',
  'isInterviewInvite',
  'isDeleted',
  'config',
  'results',
] as const;

const SCAN_BATCH = 150;
const SCAN_MAX_BATCHES = 4;

export async function listAdminInterviews(
  input: AdminInterviewListInput,
): Promise<AdminInterviewListResult> {
  const actor = await resolveAdminActor(input.actorUid);
  const audience = actor.role === 'staff' ? 'all' : normalizeAudience(input.audience);
  const creatorId = await resolveVisibleCreator(actor, input.creatorId);
  if (input.creatorId?.trim() && !creatorId) {
    return { interviews: [], nextCursor: null, total: 0 };
  }
  let scope = actor.role === 'super_admin'
    ? (audience === 'all' ? null : await loadSuperAdminAudienceScope(actor.uid, audience))
    : await loadAdminInterviewScope(
      actor.uid,
      actor.role === 'company' || actor.role === 'employer' ? actor.companyId : null,
      audience,
    );
  if (creatorId) {
    if (!scope) {
      scope = await loadAdminInterviewScope(creatorId, null, 'all');
    }
    scope = { ...scope, creatorUid: creatorId };
  }

  const pageSize = clampPageSize(input.pageSize);
  const direction = (input.sort || 'recent') === 'oldest' ? 'asc' : 'desc';
  const search = (input.search || '').trim().toLowerCase();
  const statusFilter = normalizeStatus(input.status);
  const originFilter = normalizeOrigin(input.origin);
  const userId = input.userId?.trim() || '';
  const interviewLinkId = input.interviewLinkId?.trim() || '';

  const cursor = input.cursor?.trim() || null;

  if (interviewLinkId) {
    return queryByLinkIdInMemory({
      pageSize,
      direction,
      search,
      statusFilter,
      originFilter,
      userId,
      interviewLinkId,
      cursor,
      scope,
    });
  }

  // Fast path for non-search source-filtered queries when composite index isn't deployed yet
  // or when scoped to an admin: single-field equality on interviewOrigin needs no composite index.
  if (!search && !userId && originFilter !== 'ALL') {
    if (scope) {
      return queryByOriginInMemory({
        pageSize,
        direction,
        statusFilter,
        originFilter,
        cursor,
        scope,
      });
    }
    try {
      return await queryPage({
        pageSize,
        direction,
        statusFilter,
        originFilter,
        userId,
        cursor,
        scope,
      });
    } catch (err) {
      if (!isRetryableQueryError(err)) throw err;
      return await queryByOriginInMemory({
        pageSize,
        direction,
        statusFilter,
        originFilter,
        cursor,
        scope,
      });
    }
  }

  // Search or admin-scoped listing uses projected scan so only owned records are returned.
  if (search || scope) {
    return scanForSearch({
      pageSize,
      direction,
      search,
      statusFilter,
      originFilter,
      userId,
      cursor,
      pushOriginToQuery: true,
      scope,
    });
  }

  try {
    // Fast path: one indexed page query (pageSize + 1 to detect next page).
    return await queryPage({
      pageSize,
      direction,
      statusFilter,
      originFilter,
      userId,
      cursor,
    });
  } catch (err) {
    // Indexes for status/origin may still be building — fall back to projected scan.
    if (!isRetryableQueryError(err)) throw err;
    return scanForSearch({
      pageSize,
      direction,
      search: '',
      statusFilter,
      originFilter,
      userId,
      cursor,
      pushOriginToQuery: false,
    });
  }
}

async function queryPage(args: {
  pageSize: number;
  direction: 'asc' | 'desc';
  statusFilter: string;
  originFilter: InterviewOriginFilter;
  userId: string;
  cursor: string | null;
  scope?: AdminInterviewScope | null;
}): Promise<AdminInterviewListResult> {
  const { pageSize, direction, statusFilter, originFilter, userId, cursor, scope } = args;

  let q: Query = db.collection('interviews');

  if (userId) {
    q = q.where('userId', '==', userId);
  }
  q = applyStatusQuery(q, statusFilter);
  // Prefer durable interviewOrigin for source filters (new sessions). Legacy docs without
  // the field are still classified in-memory when this equality is not applied.
  if (originFilter !== 'ALL') {
    q = q.where('interviewOrigin', '==', originFilter);
  }

  const fetchLimit = scope ? Math.max(pageSize * 5, 100) : pageSize + 1;
  q = q.orderBy('createdAt', direction).select(...LIST_SELECT).limit(fetchLimit);

  if (cursor) {
    const cursorSnap = await db.collection('interviews').doc(cursor).get();
    if (!cursorSnap.exists) {
      return { interviews: [], nextCursor: null, total: null };
    }
    q = q.startAfter(cursorSnap);
  }

  const [snap, total] = await Promise.all([
    q.get(),
    countVisibleInterviews({ statusFilter, originFilter, userId }),
  ]);
  const rows = snap.docs
    .map(toInterview)
    .filter(row => row.isDeleted !== true)
    .filter(row => statusMatches(row.status, statusFilter))
    // Defensive in-memory origin check if index returned unexpected rows
    .filter(row => originFilter === 'ALL' || resolveOrigin(row) === originFilter)
    .filter(row => !scope || matchesAdminScope(row, scope));

  const page = rows.slice(0, pageSize);
  const hasMore = rows.length > pageSize || (Boolean(scope) && snap.size === fetchLimit);
  const nextCursor = hasMore && page.length ? page[page.length - 1].id : null;

  return {
    interviews: await attachCandidatePhotos(page.map(serializeInterview)),
    nextCursor,
    total,
  };
}

/**
 * Single-field equality query on `interviewOrigin` (automatic Firestore index — no composite index needed).
 * Sorts and paginates in memory so source-filtered tabs stay fast even before composite indexes are deployed.
 */
async function queryByOriginInMemory(args: {
  pageSize: number;
  direction: 'asc' | 'desc';
  statusFilter: string;
  originFilter: InterviewOrigin;
  cursor: string | null;
  scope?: AdminInterviewScope | null;
}): Promise<AdminInterviewListResult> {
  const { pageSize, direction, statusFilter, originFilter, cursor, scope } = args;
  const snap = await db
    .collection('interviews')
    .where('interviewOrigin', '==', originFilter)
    .select(...LIST_SELECT)
    .get();

  const rows = snap.docs
    .map(toInterview)
    .filter((row) => row.isDeleted !== true)
    .filter((row) => statusMatches(row.status, statusFilter))
    .filter((row) => !scope || matchesAdminScope(row, scope))
    .sort((a, b) => {
      const ta = toMillis(a.createdAt);
      const tb = toMillis(b.createdAt);
      return direction === 'asc' ? ta - tb : tb - ta;
    });

  const startIdx = cursor ? Math.max(0, rows.findIndex((r) => r.id === cursor) + 1) : 0;
  const page = rows.slice(startIdx, startIdx + pageSize);
  const hasMore = startIdx + pageSize < rows.length;
  const nextCursor = hasMore && page.length ? page[page.length - 1].id : null;

  return {
    interviews: await attachCandidatePhotos(page.map(serializeInterview)),
    nextCursor,
    total: rows.length,
  };
}

async function countVisibleInterviews(args: {
  statusFilter: string;
  originFilter: InterviewOriginFilter;
  userId: string;
}): Promise<number | null> {
  try {
    let q: Query = db.collection('interviews');
    if (args.userId) q = q.where('userId', '==', args.userId);
    q = applyStatusQuery(q, args.statusFilter);
    if (args.originFilter !== 'ALL') q = q.where('interviewOrigin', '==', args.originFilter);
    const [allSnap, deletedCount] = await Promise.all([
      q.count().get(),
      q.where('isDeleted', '==', true).count().get().then((s) => s.data().count).catch(() => 0),
    ]);
    return Math.max(0, allSnap.data().count - deletedCount);
  } catch (err) {
    if (!isRetryableQueryError(err)) return null;
    return null;
  }
}

function toMillis(value: unknown): number {
  const iso = toIso(value);
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

async function queryByLinkIdInMemory(args: {
  pageSize: number;
  direction: 'asc' | 'desc';
  search: string;
  statusFilter: string;
  originFilter: InterviewOriginFilter;
  userId: string;
  interviewLinkId: string;
  cursor: string | null;
  scope?: AdminInterviewScope | null;
}): Promise<AdminInterviewListResult> {
  const { pageSize, direction, search, statusFilter, originFilter, userId, interviewLinkId, cursor, scope } = args;
  const col = db.collection('interviews');
  const [topSnap, cfgSnap] = await Promise.all([
    col.where('interviewLinkId', '==', interviewLinkId).select(...LIST_SELECT).get(),
    col.where('config.interviewLinkId', '==', interviewLinkId).select(...LIST_SELECT).get(),
  ]);

  const byId = new Map<string, InterviewRow>();
  for (const doc of [...topSnap.docs, ...cfgSnap.docs]) {
    if (!byId.has(doc.id)) byId.set(doc.id, toInterview(doc));
  }

  const rows = Array.from(byId.values())
    .filter((row) => !userId || String(row['userId'] || '') === userId)
    .filter((row) => !scope || matchesAdminScope(row, scope))
    .filter((row) => matchesFilters(row, { search, statusFilter, originFilter }))
    .sort((a, b) => {
      const ta = toMillis(a.createdAt);
      const tb = toMillis(b.createdAt);
      return direction === 'asc' ? ta - tb : tb - ta;
    });

  const startIdx = cursor ? Math.max(0, rows.findIndex((r) => r.id === cursor) + 1) : 0;
  const page = rows.slice(startIdx, startIdx + pageSize);
  const hasMore = startIdx + pageSize < rows.length;
  const nextCursor = hasMore && page.length ? page[page.length - 1].id : null;

  return {
    interviews: await attachCandidatePhotos(page.map(serializeInterview)),
    nextCursor,
    total: rows.length,
  };
}

function isRetryableQueryError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code || '');
  const message = String((err as { message?: unknown })?.message || '').toLowerCase();
  return code === '9'
    || code === 'failed-precondition'
    || message.includes('requires an index')
    || message.includes('failed_precondition');
}

async function scanForSearch(args: {
  pageSize: number;
  direction: 'asc' | 'desc';
  search: string;
  statusFilter: string;
  originFilter: InterviewOriginFilter;
  userId: string;
  cursor: string | null;
  pushOriginToQuery: boolean;
  scope?: AdminInterviewScope | null;
}): Promise<AdminInterviewListResult> {
  const { pageSize, direction, search, statusFilter, originFilter, userId, pushOriginToQuery, scope } = args;
  const matches: InterviewRow[] = [];
  let scanCursor = args.cursor;
  let nextCursor: string | null = null;
  let pushFilters = true;

  for (let batch = 0; batch < SCAN_MAX_BATCHES && matches.length < pageSize; batch += 1) {
    const buildQuery = (withWhere: boolean): Query => {
      let q: Query = db.collection('interviews');
      if (withWhere) {
        if (userId) q = q.where('userId', '==', userId);
        q = applyStatusQuery(q, statusFilter);
        if (pushOriginToQuery && originFilter !== 'ALL') {
          q = q.where('interviewOrigin', '==', originFilter);
        }
      }
      q = q.orderBy('createdAt', direction).select(...LIST_SELECT).limit(SCAN_BATCH);
      return q;
    };

    let q = buildQuery(pushFilters);
    let cursorDoc: DocumentSnapshot | null = null;
    if (scanCursor) {
      cursorDoc = await db.collection('interviews').doc(scanCursor).get();
      if (!cursorDoc.exists) break;
      q = q.startAfter(cursorDoc);
    }

    let snap;
    try {
      snap = await q.get();
    } catch (err) {
      if (!pushFilters || !isRetryableQueryError(err)) throw err;
      pushFilters = false;
      q = buildQuery(false);
      if (cursorDoc) q = q.startAfter(cursorDoc);
      snap = await q.get();
    }

    if (snap.empty) break;

    for (const doc of snap.docs) {
      const row = toInterview(doc);
      if (userId && String(row['userId'] || '') !== userId) continue;
      if (scope && !matchesAdminScope(row, scope)) continue;
      if (!matchesFilters(row, { search, statusFilter, originFilter })) continue;
      matches.push(row);
      if (matches.length >= pageSize) {
        const index = snap.docs.findIndex(d => d.id === row.id);
        const hasMoreInBatch = index < snap.docs.length - 1;
        nextCursor = hasMoreInBatch || snap.size === SCAN_BATCH ? row.id : null;
        break;
      }
    }

    if (matches.length >= pageSize) break;
    if (snap.size < SCAN_BATCH) {
      nextCursor = null;
      break;
    }
    scanCursor = snap.docs[snap.docs.length - 1].id;
  }

  return {
    interviews: matches.slice(0, pageSize).map(serializeInterview),
    nextCursor,
    total: null,
  };
}

type CreatorAudience = 'all' | 'mine' | 'staff' | 'admins';

interface AdminInterviewScope {
  adminUid: string;
  audience: CreatorAudience;
  creatorUid?: string | null;
  staffUids: Set<string>;
  linkIds: Set<string>;
  linkOwnerById: Map<string, string>;
  jdIds: Set<string>;
  jdOwnerById: Map<string, string>;
  inviteIds: Set<string>;
  inviteOwnerById: Map<string, string>;
  candidateEmails: Set<string>;
  emailOwnerById: Map<string, string>;
}

async function loadAdminInterviewScope(
  adminUid: string,
  companyId: string | null = null,
  audience: CreatorAudience = 'all',
): Promise<AdminInterviewScope> {
  const actorUids = [adminUid];
  const staffUids = new Set<string>();
  if (companyId) {
    const teamSnap = await db.collection('admin').where('companyId', '==', companyId).get();
    for (const doc of teamSnap.docs) {
      if (!actorUids.includes(doc.id)) actorUids.push(doc.id);
      const role = String(doc.data()['role'] || '').toLowerCase();
      if (role === 'staff' || role === 'admin') staffUids.add(doc.id);
    }
  }

  const jdQueries = actorUids.map((uid) =>
    db.collection('jobDescription').where('createdBy', '==', uid).select('createdBy').get(),
  );
  if (companyId) {
    jdQueries.push(
      db.collection('jobDescription').where('companyId', '==', companyId).select('createdBy').get(),
    );
  }

  const linkQueries = actorUids.map((uid) =>
    db.collection('InterviewLinks').where('createdBy', '==', uid).select('createdBy', 'jdId').get(),
  );
  if (companyId) {
    linkQueries.push(
      db.collection('InterviewLinks').where('companyId', '==', companyId).select('createdBy', 'jdId').get(),
    );
  }

  const candInviteQueries = actorUids.map((uid) =>
    db.collection('candidateInvites').where('sentBy', '==', uid).select('email', 'sentBy').get(),
  );
  const tokenInviteQueries = actorUids.map((uid) =>
    db.collection('interviewInvites').where('createdBy', '==', uid).select('candidateEmail', 'createdBy').get(),
  );

  const [jdSnaps, linkSnaps, candSnaps, tokenSnaps] = await Promise.all([
    Promise.all(jdQueries),
    Promise.all(linkQueries),
    Promise.all(candInviteQueries),
    Promise.all(tokenInviteQueries),
  ]);

  const jdIds = new Set<string>();
  const jdOwnerById = new Map<string, string>();
  for (const snap of jdSnaps) {
    for (const d of snap.docs) {
      jdIds.add(d.id);
      const owner = String(d.data()['createdBy'] || '').trim();
      if (owner) jdOwnerById.set(d.id, owner);
    }
  }

  const linkIds = new Set<string>();
  const linkOwnerById = new Map<string, string>();
  for (const snap of linkSnaps) {
    for (const d of snap.docs) {
      linkIds.add(d.id);
      const owner = String(d.data()['createdBy'] || '').trim();
      if (owner) linkOwnerById.set(d.id, owner);
      const jdId = String(d.data()['jdId'] || '').trim();
      if (jdId) {
        jdIds.add(jdId);
        if (owner && !jdOwnerById.has(jdId)) jdOwnerById.set(jdId, owner);
      }
    }
  }

  const inviteIds = new Set<string>();
  const inviteOwnerById = new Map<string, string>();
  const candidateEmails = new Set<string>();
  const emailOwnerById = new Map<string, string>();
  for (const snap of candSnaps) {
    for (const d of snap.docs) {
      inviteIds.add(d.id);
      const owner = String(d.data()['sentBy'] || '').trim();
      if (owner) inviteOwnerById.set(d.id, owner);
      const email = String(d.data()['email'] || '').trim().toLowerCase();
      if (email) {
        candidateEmails.add(email);
        if (owner) emailOwnerById.set(email, owner);
      }
    }
  }
  for (const snap of tokenSnaps) {
    for (const d of snap.docs) {
      inviteIds.add(d.id);
      const owner = String(d.data()['createdBy'] || '').trim();
      if (owner) inviteOwnerById.set(d.id, owner);
      const email = String(d.data()['candidateEmail'] || '').trim().toLowerCase();
      if (email) {
        candidateEmails.add(email);
        if (owner && !emailOwnerById.has(email)) emailOwnerById.set(email, owner);
      }
    }
  }

  return {
    adminUid,
    audience,
    staffUids,
    linkIds,
    linkOwnerById,
    jdIds,
    jdOwnerById,
    inviteIds,
    inviteOwnerById,
    candidateEmails,
    emailOwnerById,
  };
}

async function loadSuperAdminAudienceScope(
  adminUid: string,
  audience: CreatorAudience,
): Promise<AdminInterviewScope> {
  if (audience === 'mine') {
    return loadAdminInterviewScope(adminUid, null, 'mine');
  }

  const [adminSnap, jdSnap, linkSnap, inviteSnap, tokenSnap] = await Promise.all([
    db.collection('admin').select('role').limit(1000).get(),
    db.collection('jobDescription').select('createdBy').get(),
    db.collection('InterviewLinks').select('createdBy').get(),
    db.collection('candidateInvites').select('email', 'sentBy').get(),
    db.collection('interviewInvites').select('candidateEmail', 'createdBy').get(),
  ]);

  const staffUids = new Set<string>();
  for (const doc of adminSnap.docs) {
    const role = String(doc.data()['role'] || '').toLowerCase();
    if (role === 'staff' || role === 'admin') staffUids.add(doc.id);
  }

  const jdIds = new Set<string>();
  const jdOwnerById = new Map<string, string>();
  for (const doc of jdSnap.docs) {
    jdIds.add(doc.id);
    const owner = String(doc.data()['createdBy'] || '').trim();
    if (owner) jdOwnerById.set(doc.id, owner);
  }

  const linkIds = new Set<string>();
  const linkOwnerById = new Map<string, string>();
  for (const doc of linkSnap.docs) {
    linkIds.add(doc.id);
    const owner = String(doc.data()['createdBy'] || '').trim();
    if (owner) linkOwnerById.set(doc.id, owner);
  }

  const inviteIds = new Set<string>();
  const inviteOwnerById = new Map<string, string>();
  const candidateEmails = new Set<string>();
  const emailOwnerById = new Map<string, string>();
  for (const doc of inviteSnap.docs) {
    inviteIds.add(doc.id);
    const owner = String(doc.data()['sentBy'] || '').trim();
    if (owner) inviteOwnerById.set(doc.id, owner);
    const email = String(doc.data()['email'] || '').trim().toLowerCase();
    if (email) {
      candidateEmails.add(email);
      if (owner) emailOwnerById.set(email, owner);
    }
  }
  for (const doc of tokenSnap.docs) {
    inviteIds.add(doc.id);
    const owner = String(doc.data()['createdBy'] || '').trim();
    if (owner) inviteOwnerById.set(doc.id, owner);
    const email = String(doc.data()['candidateEmail'] || '').trim().toLowerCase();
    if (email) {
      candidateEmails.add(email);
      if (owner && !emailOwnerById.has(email)) emailOwnerById.set(email, owner);
    }
  }

  return {
    adminUid,
    audience,
    staffUids,
    linkIds,
    linkOwnerById,
    jdIds,
    jdOwnerById,
    inviteIds,
    inviteOwnerById,
    candidateEmails,
    emailOwnerById,
  };
}

function matchesAdminScope(row: InterviewRow, scope: AdminInterviewScope): boolean {
  const cfg = (row['config'] || {}) as Record<string, unknown>;
  const linkId = String(row['interviewLinkId'] || cfg['interviewLinkId'] || '').trim();
  const jdId = String(row['jdId'] || cfg['jdId'] || '').trim();
  const inviteId = String(row['inviteId'] || cfg['inviteId'] || '').trim();
  const email = String(row['candidateEmail'] || '').trim().toLowerCase();

  let owner = '';
  let matched = false;
  if (linkId && scope.linkIds.has(linkId)) {
    matched = true;
    owner = scope.linkOwnerById.get(linkId) || '';
  } else if (inviteId && scope.inviteIds.has(inviteId)) {
    matched = true;
    owner = scope.inviteOwnerById.get(inviteId) || '';
  } else if (jdId && scope.jdIds.has(jdId)) {
    matched = true;
    owner = scope.jdOwnerById.get(jdId) || '';
  } else if (email && scope.candidateEmails.has(email)) {
    matched = true;
    owner = scope.emailOwnerById.get(email) || '';
  }
  if (!matched) return false;
  if (scope.creatorUid && owner !== scope.creatorUid) return false;
  if (scope.audience === 'all') return true;
  if (scope.audience === 'mine') return owner === scope.adminUid;
  if (scope.audience === 'staff') return scope.staffUids.has(owner);
  return Boolean(owner) && !scope.staffUids.has(owner);
}

function normalizeAudience(value?: string): CreatorAudience {
  if (value === 'mine' || value === 'staff' || value === 'admins') return value;
  return 'all';
}

function clampPageSize(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(50, Math.max(10, Math.floor(value)));
}

const VISIBLE_STATUSES = ['in_progress', 'completed'] as const;

function normalizeStatus(status?: string): 'ALL' | 'in_progress' | 'completed' {
  const value = (status || 'ALL').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (value === 'in_progress' || value === 'inprogress') return 'in_progress';
  if (value === 'completed') return 'completed';
  return 'ALL';
}

function statusMatches(status: unknown, filter: string): boolean {
  const wanted = normalizeStatus(filter);
  const value = String(status || '').trim().toLowerCase();
  if (wanted === 'ALL') return value === 'in_progress' || value === 'completed';
  return value === wanted;
}

function applyStatusQuery(q: Query, filter: string): Query {
  const wanted = normalizeStatus(filter);
  if (wanted === 'ALL') return q.where('status', 'in', [...VISIBLE_STATUSES]);
  return q.where('status', '==', wanted);
}

async function resolveVisibleCreator(actor: { uid: string; role: string; companyId: string | null }, raw?: string): Promise<string | null> {
  const creatorId = raw?.trim() || '';
  if (!creatorId || actor.role === 'staff') return null;
  if (creatorId === actor.uid) return creatorId;
  const snap = await db.collection('admin').doc(creatorId).get();
  if (!snap.exists) return null;
  if (actor.role === 'super_admin') return creatorId;
  const companyId = String(snap.data()?.['companyId'] || '').trim();
  if (actor.companyId && companyId === actor.companyId) return creatorId;
  return null;
}

function normalizeOrigin(origin?: string): InterviewOriginFilter {
  const value = (origin || 'ALL').trim();
  if (value === 'invited' || value === 'interview_link' || value === 'onboarded') return value;
  return 'ALL';
}

function toInterview(doc: DocumentSnapshot): InterviewRow {
  return { id: doc.id, ...(doc.data() || {}) };
}

function matchesFilters(
  row: InterviewRow,
  filters: { search: string; statusFilter: string; originFilter: InterviewOriginFilter },
): boolean {
  if (row.isDeleted === true) return false;
  if (!statusMatches(row.status, filters.statusFilter)) {
    return false;
  }
  if (filters.originFilter !== 'ALL' && resolveOrigin(row) !== filters.originFilter) {
    return false;
  }
  if (filters.search && !matchesSearch(row, filters.search)) return false;
  return true;
}

export function resolveOrigin(row: InterviewRow): InterviewOrigin {
  const stored = String(row.interviewOrigin || '').trim();
  if (stored === 'invited' || stored === 'interview_link' || stored === 'onboarded') {
    return stored;
  }

  const config = (row.config || {}) as Record<string, unknown>;
  const inviteId = String(row.inviteId || config.inviteId || '').trim();
  const linkId = String(row.interviewLinkId || config.interviewLinkId || '').trim();
  if (inviteId) return 'invited';
  if (linkId) return 'interview_link';
  return 'onboarded';
}

function matchesSearch(row: InterviewRow, search: string): boolean {
  const config = (row.config || {}) as Record<string, unknown>;
  const haystack = [
    row.id,
    row.userId,
    row.candidateName,
    row.candidateEmail,
    row.mode,
    row.status,
    row.endReason,
    config.topic,
    config.targetRole,
    config.company,
    config.jdId,
    config.interviewLinkId,
    row.interviewLinkId,
    row.inviteId,
    config.inviteId,
  ].map(value => String(value || '').toLowerCase());
  return haystack.some(value => value.includes(search));
}

/** Slim payload for the table — omit transcripts, prompts, full results blobs. */
function serializeInterview(
  row: InterviewRow,
): Record<string, unknown> & { id: string; origin: InterviewOrigin } {
  const config = (row.config || {}) as Record<string, unknown>;
  const results = (row.results || {}) as Record<string, unknown>;

  return {
    id: row.id,
    userId: row.userId ?? null,
    mode: row.mode ?? null,
    status: row.status ?? null,
    candidateName: row.candidateName ?? null,
    candidateEmail: row.candidateEmail ?? null,
    createdAt: toIso(row.createdAt),
    startedAt: toIso(row.startedAt),
    completedAt: toIso(row.completedAt),
    durationSec: resolveInterviewDurationSec(row as unknown as InterviewDoc) || row.durationSec || null,
    liveElapsedSec: row.liveElapsedSec ?? null,
    endReason: row.endReason ?? null,
    inviteId: row.inviteId ?? null,
    interviewLinkId: row.interviewLinkId ?? null,
    interviewOrigin: resolveOrigin(row),
    origin: resolveOrigin(row),
    config: {
      topic: config.topic ?? null,
      targetRole: config.targetRole ?? null,
      company: config.company ?? null,
      jdId: config.jdId ?? null,
      interviewLinkId: config.interviewLinkId ?? null,
      inviteId: config.inviteId ?? null,
    },
    results: {
      overallScore: typeof results.overallScore === 'number' ? results.overallScore : null,
    },
  };
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as { toDate: () => Date }).toDate === 'function') {
    return (value as { toDate: () => Date }).toDate().toISOString();
  }
  if (typeof value === 'object' && value !== null && ('_seconds' in value || 'seconds' in value)) {
    const seconds = Number((value as { _seconds?: number; seconds?: number })._seconds
      ?? (value as { seconds?: number }).seconds
      ?? 0);
    return new Date(seconds * 1000).toISOString();
  }
  return null;
}

async function attachCandidatePhotos(
  rows: Array<Record<string, unknown> & { id: string; origin: InterviewOrigin }>,
): Promise<Array<Record<string, unknown> & { id: string; origin: InterviewOrigin }>> {
  const userIds = Array.from(
    new Set(
      rows
        .filter((r) => !r['photoURL'] && typeof r['userId'] === 'string' && r['userId'].trim())
        .map((r) => String(r['userId']).trim()),
    ),
  );
  if (userIds.length === 0) return rows;

  try {
    const refs = userIds.map((uid) => db.collection('users').doc(uid));
    const snaps = await db.getAll(...refs, { fieldMask: ['photoURL'] });
    const photoByUid = new Map<string, string>();
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const photo = snap.data()?.['photoURL'];
      if (typeof photo === 'string' && photo.trim()) {
        photoByUid.set(snap.id, photo.trim());
      }
    }
    return rows.map((row) => {
      const uid = typeof row['userId'] === 'string' ? row['userId'].trim() : '';
      const photo = row['photoURL'] || (uid ? photoByUid.get(uid) : null) || null;
      return { ...row, photoURL: photo };
    });
  } catch {
    return rows;
  }
}
