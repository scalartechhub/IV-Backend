import { DocumentSnapshot, Query } from 'firebase-admin/firestore';
import { db } from '../../config/firebase';
import { AdminActor, resolveAdminActor } from './admin-accounts.service';

export interface AdminCandidateListInput {
  actorUid: string;
  pageSize: number;
  cursor?: string | null;
  search?: string;
  status?: string;
  owner?: string;
  audience?: string;
  creatorId?: string;
  sort?: string;
}

export interface AdminCandidateRow {
  id: string;
  userId: string;
  email: string;
  name: string;
  status: string;
  jobTitle: string;
  linkName: string;
  score: number | null;
  invitedAt: string | null;
  photoURL: string | null;
  ownerUid: string;
  ownerName: string;
}

export interface AdminCandidateListResult {
  candidates: AdminCandidateRow[];
  nextCursor: string | null;
  total: number | null;
}

interface AdminLabel {
  name: string;
  email: string;
  role: string;
}

interface CandidateScope {
  actorUid: string;
  seesAll: boolean;
  companyWide: boolean;
  companyName: string;
  companyNameKey: string;
  memberIds: string[];
  workIds: Set<string>;
  admins: Map<string, AdminLabel>;
  /** Super admin reads the newest invites, capped, instead of one company's invites. */
  unscoped: boolean;
}

interface RawCandidate {
  id: string;
  userId: string;
  email: string;
  name: string;
  status: string;
  jobTitle: string;
  linkName: string;
  score: number | null;
  invitedAtMs: number;
  photoURL: string | null;
  ownerUid: string;
  companyName: string;
  jdId: string;
  linkId: string;
}

const BATCH = 300;
const MAX_UNSCOPED = 2500;
const CANDIDATE_FIELDS = [
  'userId',
  'email',
  'name',
  'sentBy',
  'interviewLinkId',
  'jdId',
  'status',
  'score',
  'jobTitle',
  'companyName',
  'interviewLinkName',
  'sentAt',
  'startedAt',
] as const;
const INTERVIEW_FIELDS = [
  'candidateEmail',
  'candidateName',
  'createdBy',
  'interviewLinkId',
  'jdId',
  'status',
  'score',
  'createdAt',
] as const;
const USER_FIELDS = [
  'email',
  'displayName',
  'name',
  'invitedBy',
  'photoURL',
  'targetRole',
  'currentRole',
  'createdAt',
] as const;

export async function listAdminCandidates(
  input: AdminCandidateListInput,
): Promise<AdminCandidateListResult> {
  const actor = await resolveAdminActor(input.actorUid);
  const pageSize = clampPageSize(input.pageSize);
  const offset = decodeOffset(input.cursor);
  const scope = await loadScope(actor);
  const creatorId = (input.creatorId || '').trim();
  if (creatorId && scope.seesAll && creatorId !== scope.actorUid && !scope.admins.has(creatorId)) {
    return { candidates: [], nextCursor: null, total: 0 };
  }
  const loaded = await loadRaw(scope);
  const visible = loaded.rows.filter((row) => inScope(row, scope));
  const merged = dedupe(visible, actor.uid);
  const filtered = merged.filter((row) => matchesRow(row, input, scope));
  const sorted = sortRows(filtered, input, scope);
  const page = sorted.slice(offset, offset + pageSize);
  await attachPhotos(page);
  const hasMore = offset + page.length < sorted.length;
  return {
    candidates: page.map((row) => toRow(row, scope)),
    nextCursor: hasMore ? String(offset + page.length) : null,
    total: loaded.exhausted ? sorted.length : null,
  };
}

async function loadScope(actor: AdminActor): Promise<CandidateScope> {
  const companyWide = actor.role === 'company' || actor.role === 'employer';
  const unscoped = actor.role === 'super_admin';
  const admins = new Map<string, AdminLabel>();

  let memberIds: string[] = [actor.uid];
  if (unscoped) {
    const snap = await db.collection('admin').select('displayName', 'email', 'role').limit(1000).get();
    memberIds = [];
    for (const doc of snap.docs) {
      memberIds.push(doc.id);
      admins.set(doc.id, labelFrom(doc.data() || {}));
    }
    if (!memberIds.includes(actor.uid)) memberIds.push(actor.uid);
  } else if (companyWide && actor.companyId) {
    const snap = await db.collection('admin').where('companyId', '==', actor.companyId).select('displayName', 'email', 'role').get();
    memberIds = [actor.uid];
    for (const doc of snap.docs) {
      if (!memberIds.includes(doc.id)) memberIds.push(doc.id);
      admins.set(doc.id, labelFrom(doc.data() || {}));
    }
  } else {
    const snap = await db.collection('admin').doc(actor.uid).get();
    if (snap.exists) admins.set(actor.uid, labelFrom(snap.data() || {}));
  }
  if (!admins.has(actor.uid)) {
    admins.set(actor.uid, { name: actor.displayName, email: actor.email, role: actor.role });
  }

  const workIds = new Set<string>();
  if (companyWide) {
    const jobQueries = [
      ...chunked(memberIds, 30).map((chunk) =>
        db.collection('jobDescription').where('createdBy', 'in', chunk).select('companyId').get(),
      ),
    ];
    if (actor.companyId) {
      jobQueries.push(
        db.collection('jobDescription').where('companyId', '==', actor.companyId).select('companyId').get(),
      );
    }
    const linkQueries = [
      ...chunked(memberIds, 30).map((chunk) =>
        db.collection('InterviewLinks').where('createdBy', 'in', chunk).select('jdId').get(),
      ),
    ];
    if (actor.companyId) {
      linkQueries.push(
        db.collection('InterviewLinks').where('companyId', '==', actor.companyId).select('jdId').get(),
      );
    }
    const [jobSnaps, linkSnaps] = await Promise.all([
      Promise.all(jobQueries),
      Promise.all(linkQueries),
    ]);
    for (const snap of jobSnaps) {
      for (const doc of snap.docs) workIds.add(doc.id);
    }
    for (const snap of linkSnaps) {
      for (const doc of snap.docs) {
        workIds.add(doc.id);
        const jdId = String(doc.data()['jdId'] || '').trim();
        if (jdId) workIds.add(jdId);
      }
    }
    if (workIds.size > 0) {
      const extraLinkSnaps = await Promise.all(
        chunked([...workIds], 30).map((chunk) =>
          db.collection('InterviewLinks').where('jdId', 'in', chunk).select('jdId').get(),
        ),
      );
      for (const snap of extraLinkSnaps) {
        for (const doc of snap.docs) workIds.add(doc.id);
      }
    }
  }

  return {
    actorUid: actor.uid,
    seesAll: actor.role !== 'staff',
    companyWide,
    companyName: (actor.companyName || '').trim(),
    companyNameKey: (actor.companyName || '').trim().toLowerCase(),
    memberIds,
    workIds,
    admins,
    unscoped,
  };
}

async function loadRaw(scope: CandidateScope): Promise<{ rows: RawCandidate[]; exhausted: boolean }> {
  if (scope.unscoped) {
    const [candidates, interviews, users] = await Promise.all([
      scanOrdered('candidateInvites', 'sentAt', CANDIDATE_FIELDS),
      scanOrdered('interviewInvites', 'createdAt', INTERVIEW_FIELDS),
      loadByChunks('users', 'invitedBy', scope.memberIds, USER_FIELDS),
    ]);
    return {
      rows: [
        ...candidates.docs.map(mapCandidateInvite),
        ...interviews.docs.map(mapInterviewInvite),
        ...users.map(mapReferredUser),
      ],
      exhausted: candidates.exhausted && interviews.exhausted,
    };
  }

  const candidateQueries = [
    ...chunked(scope.memberIds, 30).map((chunk) =>
      db.collection('candidateInvites').where('sentBy', 'in', chunk).select(...CANDIDATE_FIELDS).get(),
    ),
  ];
  if (scope.companyWide && scope.companyName) {
    candidateQueries.push(
      db.collection('candidateInvites').where('companyName', '==', scope.companyName).select(...CANDIDATE_FIELDS).get(),
    );
  }
  const interviewQueries = chunked(scope.memberIds, 30).map((chunk) =>
    db.collection('interviewInvites').where('createdBy', 'in', chunk).select(...INTERVIEW_FIELDS).get(),
  );
  for (const chunk of chunked([...scope.workIds], 30)) {
    interviewQueries.push(
      db.collection('interviewInvites').where('jdId', 'in', chunk).select(...INTERVIEW_FIELDS).get(),
      db.collection('interviewInvites').where('interviewLinkId', 'in', chunk).select(...INTERVIEW_FIELDS).get(),
    );
  }

  const [candidateSnaps, interviewSnaps, users] = await Promise.all([
    Promise.all(candidateQueries),
    Promise.all(interviewQueries),
    loadByChunks('users', 'invitedBy', scope.memberIds, USER_FIELDS),
  ]);

  const byId = new Map<string, RawCandidate>();
  for (const snap of candidateSnaps) {
    for (const doc of snap.docs) byId.set(`c:${doc.id}`, mapCandidateInvite(doc));
  }
  for (const snap of interviewSnaps) {
    for (const doc of snap.docs) byId.set(`i:${doc.id}`, mapInterviewInvite(doc));
  }
  for (const doc of users) byId.set(`u:${doc.id}`, mapReferredUser(doc));
  return { rows: [...byId.values()], exhausted: true };
}

async function scanOrdered(
  collectionName: string,
  orderField: string,
  fields: readonly string[],
): Promise<{ docs: DocumentSnapshot[]; exhausted: boolean }> {
  try {
    const docs: DocumentSnapshot[] = [];
    let cursor: DocumentSnapshot | null = null;
    while (docs.length < MAX_UNSCOPED) {
      let q: Query = db.collection(collectionName).orderBy(orderField, 'desc').select(...fields).limit(BATCH);
      if (cursor) q = q.startAfter(cursor);
      const snap = await q.get();
      if (snap.empty) return { docs, exhausted: true };
      docs.push(...snap.docs);
      cursor = snap.docs[snap.docs.length - 1];
      if (snap.size < BATCH) return { docs, exhausted: true };
    }
    return { docs: docs.slice(0, MAX_UNSCOPED), exhausted: false };
  } catch (err) {
    if (!isRetryableQueryError(err)) throw err;
    const snap = await db.collection(collectionName).select(...fields).limit(MAX_UNSCOPED).get();
    return { docs: snap.docs, exhausted: snap.size < MAX_UNSCOPED };
  }
}

async function loadByChunks(
  collectionName: string,
  field: string,
  ids: string[],
  fields: readonly string[],
  limit?: number,
): Promise<DocumentSnapshot[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  const snaps = await Promise.all(
    chunked(unique, 30).map((chunk) => {
      let q: Query = db.collection(collectionName).where(field, 'in', chunk).select(...fields);
      if (typeof limit === 'number' && limit > 0) q = q.limit(limit);
      return q.get();
    }),
  );
  const docs: DocumentSnapshot[] = [];
  const seen = new Set<string>();
  for (const snap of snaps) {
    for (const doc of snap.docs) {
      if (seen.has(doc.id)) continue;
      seen.add(doc.id);
      docs.push(doc);
    }
  }
  return docs;
}

function dedupe(rows: RawCandidate[], actorUid: string): RawCandidate[] {
  const byKey = new Map<string, RawCandidate>();
  for (const row of rows) {
    const emailKey = row.email.trim().toLowerCase();
    const idKey = row.userId.trim();
    let key = '';
    for (const [existingKey, prev] of byKey) {
      const sameUser = Boolean(idKey) && (prev.userId === idKey || existingKey === idKey);
      const sameEmail = Boolean(emailKey) && prev.email.trim().toLowerCase() === emailKey;
      if (sameUser || sameEmail) {
        key = existingKey;
        break;
      }
    }
    if (!key) key = idKey || emailKey || row.id;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, row);
      continue;
    }
    byKey.set(key, {
      ...prev,
      userId: prev.userId || row.userId,
      email: prev.email || row.email,
      name: prev.name && prev.name !== 'Candidate' ? prev.name : row.name || prev.name,
      status: rankStatus(row.status) > rankStatus(prev.status) ? row.status : prev.status,
      jobTitle: prev.jobTitle || row.jobTitle,
      linkName: prev.linkName || row.linkName,
      score: prev.score ?? row.score,
      invitedAtMs: Math.max(prev.invitedAtMs, row.invitedAtMs),
      photoURL: prev.photoURL || row.photoURL,
      ownerUid: preferredOwner(prev.ownerUid, row.ownerUid, actorUid, prev.invitedAtMs, row.invitedAtMs),
    });
  }
  return [...byKey.values()];
}

function inScope(row: RawCandidate, scope: CandidateScope): boolean {
  if (!scope.seesAll && row.ownerUid !== scope.actorUid) return false;
  if (!scope.companyWide) return true;
  if (scope.memberIds.includes(row.ownerUid)) return true;
  if (scope.companyNameKey && row.companyName.trim().toLowerCase() === scope.companyNameKey) return true;
  if (row.jdId && scope.workIds.has(row.jdId)) return true;
  if (row.linkId && scope.workIds.has(row.linkId)) return true;
  return false;
}

function matchesRow(row: RawCandidate, input: AdminCandidateListInput, scope: CandidateScope): boolean {
  const owner = (input.owner || 'all').trim().toLowerCase();
  if (owner === 'mine' && row.ownerUid !== scope.actorUid) return false;
  if (owner === 'others' && row.ownerUid === scope.actorUid) return false;
  const creatorId = scope.seesAll ? (input.creatorId || '').trim() : '';
  if (creatorId && row.ownerUid !== creatorId) return false;
  const audience = scope.seesAll ? normalizeAudience(input.audience) : 'all';
  if (audience === 'mine' && row.ownerUid !== scope.actorUid) return false;
  if (audience === 'staff' && !isStaffRole(scope.admins.get(row.ownerUid)?.role)) return false;
  if (audience === 'admins' && (!row.ownerUid || isStaffRole(scope.admins.get(row.ownerUid)?.role))) return false;
  const status = (input.status || 'ALL').trim().toUpperCase();
  if (status === 'ACCOUNT') {
    if (!row.userId) return false;
  } else if (status !== 'ALL' && row.status !== status) {
    return false;
  }
  const search = (input.search || '').trim().toLowerCase();
  if (!search) return true;
  const ownerText = ownerSearch(row.ownerUid, scope);
  const hay = [row.name, row.email, row.jobTitle, row.linkName, ownerText].join(' ').toLowerCase();
  return hay.includes(search);
}

function sortRows(rows: RawCandidate[], input: AdminCandidateListInput, scope: CandidateScope): RawCandidate[] {
  const [keyRaw, dirRaw] = (input.sort || 'invited:desc').split(':');
  const key = keyRaw === 'name' || keyRaw === 'status' || keyRaw === 'score' ? keyRaw : 'invited';
  const dir = dirRaw === 'asc' ? 1 : -1;
  const audience = scope.seesAll ? normalizeAudience(input.audience) : 'all';
  const creatorId = scope.seesAll ? (input.creatorId || '').trim() : '';
  const pinOwnFirst = scope.seesAll && (input.owner || 'all').trim().toLowerCase() === 'all' && audience === 'all' && !creatorId;
  return [...rows].sort((a, b) => {
    if (pinOwnFirst) {
      const aOwn = a.ownerUid === scope.actorUid ? 0 : 1;
      const bOwn = b.ownerUid === scope.actorUid ? 0 : 1;
      if (aOwn !== bOwn) return aOwn - bOwn;
    }
    if (key === 'invited') return (a.invitedAtMs - b.invitedAtMs) * dir;
    if (key === 'name') return displayName(a).localeCompare(displayName(b)) * dir;
    if (key === 'status') return a.status.localeCompare(b.status) * dir;
    return ((a.score ?? -1) - (b.score ?? -1)) * dir;
  });
}

async function attachPhotos(rows: RawCandidate[]): Promise<void> {
  const missingIds = [...new Set(rows.filter((row) => row.userId && !row.photoURL).map((row) => row.userId))];
  if (missingIds.length) {
    const refs = missingIds.slice(0, 50).map((id) => db.collection('users').doc(id));
    const snaps = await db.getAll(...refs);
    const photos = new Map<string, string>();
    for (const snap of snaps) {
      if (!snap.exists) continue;
      const photo = usablePhoto(snap.data()?.['photoURL']);
      if (photo) photos.set(snap.id, photo);
    }
    for (const row of rows) {
      if (!row.photoURL && row.userId && photos.has(row.userId)) row.photoURL = photos.get(row.userId) || null;
    }
  }
  const emails = [...new Set(rows.filter((row) => !row.photoURL && row.email.includes('@')).map((row) => row.email))];
  for (const chunk of chunked(emails, 10)) {
    const snap = await db.collection('users').where('email', 'in', chunk).select('email', 'photoURL').limit(10).get();
    for (const doc of snap.docs) {
      const data = doc.data() || {};
      const photo = usablePhoto(data['photoURL']);
      const email = String(data['email'] || '').trim().toLowerCase();
      if (!photo || !email) continue;
      for (const row of rows) {
        if (!row.photoURL && row.email === email) row.photoURL = photo;
      }
    }
  }
}

function toRow(row: RawCandidate, scope: CandidateScope): AdminCandidateRow {
  const admin = scope.admins.get(row.ownerUid);
  const name = admin?.name || admin?.email || 'Teammate';
  return {
    id: row.id,
    userId: row.userId,
    email: row.email,
    name: row.name,
    status: row.status,
    jobTitle: row.jobTitle,
    linkName: row.linkName,
    score: row.score,
    invitedAt: row.invitedAtMs ? new Date(row.invitedAtMs).toISOString() : null,
    photoURL: row.photoURL,
    ownerUid: row.ownerUid,
    ownerName: row.ownerUid === scope.actorUid ? 'You' : name,
  };
}

function mapCandidateInvite(doc: DocumentSnapshot): RawCandidate {
  const data = doc.data() || {};
  return {
    id: doc.id,
    userId: text(data['userId']),
    email: text(data['email']).toLowerCase(),
    name: text(data['name']),
    status: (text(data['status']) || 'SENT').toUpperCase(),
    jobTitle: text(data['jobTitle']),
    linkName: text(data['interviewLinkName']),
    score: scoreOf(data['score']),
    invitedAtMs: millisOf(data['sentAt']) || millisOf(data['startedAt']),
    photoURL: null,
    ownerUid: text(data['sentBy']),
    companyName: text(data['companyName']),
    jdId: text(data['jdId']),
    linkId: text(data['interviewLinkId']),
  };
}

function mapInterviewInvite(doc: DocumentSnapshot): RawCandidate {
  const data = doc.data() || {};
  return {
    id: doc.id,
    userId: '',
    email: text(data['candidateEmail']).toLowerCase(),
    name: text(data['candidateName']),
    status: (text(data['status']) || 'SENT').toUpperCase(),
    jobTitle: '',
    linkName: '',
    score: scoreOf(data['score']),
    invitedAtMs: millisOf(data['createdAt']),
    photoURL: null,
    ownerUid: text(data['createdBy']),
    companyName: '',
    jdId: text(data['jdId']),
    linkId: text(data['interviewLinkId']),
  };
}

function mapReferredUser(doc: DocumentSnapshot): RawCandidate {
  const data = doc.data() || {};
  const email = text(data['email']).toLowerCase();
  return {
    id: doc.id,
    userId: doc.id,
    email,
    name: text(data['displayName']) || text(data['name']),
    status: 'ACCOUNT',
    jobTitle: text(data['targetRole']) || text(data['currentRole']),
    linkName: '',
    score: null,
    invitedAtMs: millisOf(data['createdAt']),
    photoURL: usablePhoto(data['photoURL']),
    ownerUid: text(data['invitedBy']),
    companyName: '',
    jdId: '',
    linkId: '',
  };
}

function ownerSearch(ownerUid: string, scope: CandidateScope): string {
  const admin = scope.admins.get(ownerUid);
  const name = admin?.name || '';
  const email = admin?.email || '';
  const you = ownerUid === scope.actorUid ? 'you' : '';
  return [you, name, email].join(' ');
}

function labelFrom(data: Record<string, unknown>): AdminLabel {
  const email = text(data['email']);
  return { name: text(data['displayName']) || email, email, role: text(data['role']).toLowerCase() };
}

function normalizeAudience(value?: string): 'all' | 'mine' | 'staff' | 'admins' {
  const audience = (value || 'all').trim().toLowerCase();
  if (audience === 'mine' || audience === 'staff' || audience === 'admins') return audience;
  return 'all';
}

function isStaffRole(role?: string): boolean {
  const value = (role || '').trim().toLowerCase();
  return value === 'staff' || value === 'admin';
}

function displayName(row: RawCandidate): string {
  const name = row.name.trim();
  if (name && !/^(candidate|user)$/i.test(name)) return name;
  if (row.email) {
    const prefix = row.email.split('@')[0].replace(/[._+-]+/g, ' ').trim();
    if (prefix) return prefix;
  }
  return 'Candidate';
}

function rankStatus(status: string): number {
  const value = status.toUpperCase();
  if (value === 'COMPLETED') return 5;
  if (value === 'IN_PROGRESS' || value === 'STARTED') return 4;
  if (value === 'OPENED') return 3;
  if (value === 'ACCOUNT') return 2;
  return 1;
}

function preferredOwner(current: string, incoming: string, uid: string, currentMs: number, incomingMs: number): string {
  if (current === uid || incoming === uid) return uid;
  if (!current) return incoming;
  if (!incoming) return current;
  return incomingMs > currentMs ? incoming : current;
}

function usablePhoto(value: unknown): string | null {
  const photo = text(value);
  if (!photo) return null;
  const lower = photo.toLowerCase();
  if (lower.includes('default-user') || lower.includes('ui-avatars.com') || lower.includes('dicebear.com')) return null;
  return photo;
}

function scoreOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function millisOf(value: unknown): number {
  if (!value) return 0;
  const stamp = value as { toMillis?: () => number; toDate?: () => Date; seconds?: number; _seconds?: number };
  if (typeof stamp.toMillis === 'function') return stamp.toMillis();
  if (typeof stamp.toDate === 'function') {
    const time = stamp.toDate().getTime();
    return Number.isNaN(time) ? 0 : time;
  }
  if (stamp.seconds || stamp._seconds) return (stamp.seconds || stamp._seconds || 0) * 1000;
  const parsed = new Date(value as string | number).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function chunked<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

function decodeOffset(cursor?: string | null): number {
  const value = Number(cursor);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function clampPageSize(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(50, Math.max(10, Math.floor(value)));
}

function isRetryableQueryError(err: unknown): boolean {
  const code = String((err as { code?: unknown })?.code || '');
  const message = String((err as { message?: unknown })?.message || '').toLowerCase();
  return code === '9'
    || code === 'failed-precondition'
    || message.includes('requires an index')
    || message.includes('failed_precondition');
}
