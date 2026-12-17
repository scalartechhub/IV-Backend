import { db } from '../../config/firebase';
import { DocumentSnapshot, Query } from 'firebase-admin/firestore';
import { AppError } from '../../shared/utils';
import { resolveAdminActor } from './admin-accounts.service';

export interface PlatformUserListInput {
  actorUid: string;
  pageSize: number;
  cursor?: string | null;
  search?: string;
  onboarding?: string;
}

export interface PlatformUserRow {
  uid: string;
  email: string;
  displayName: string;
  photoURL: string | null;
  phone: string | null;
  provider: string;
  currentRole: string | null;
  targetRole: string | null;
  planTier: string;
  onboardingCompleted: boolean;
  verified: boolean;
  createdAt: string | null;
  lastLoginAt: string | null;
  lastLoginCountry: string | null;
  signupCountry: string | null;
}

export interface PlatformUserListResult {
  users: PlatformUserRow[];
  nextCursor: string | null;
  total: number | null;
}

const USERS_COLLECTION = 'users';

const USER_SELECT = [
  'uid',
  'email',
  'displayName',
  'photoURL',
  'phone',
  'provider',
  'currentRole',
  'targetRole',
  'planTier',
  'onboardingCompleted',
  'verified',
  'createdAt',
  'lastLoginAt',
  'lastLoginCountry',
  'lastLoginCountryCode',
  'signupCountry',
  'signupCountryCode',
] as const;

const SCAN_BATCH = 150;
const SCAN_MAX_BATCHES = 6;

export async function listPlatformUsers(
  input: PlatformUserListInput,
): Promise<PlatformUserListResult> {
  const actor = await resolveAdminActor(input.actorUid);
  if (actor.role !== 'super_admin') {
    throw new AppError(403, 'Only super admins can view all users.');
  }

  const pageSize = clampPageSize(input.pageSize);
  const search = (input.search || '').trim().toLowerCase();
  const onboarding = normalizeOnboardingFilter(input.onboarding);
  const cursor = input.cursor?.trim() || null;

  const baseQuery: Query = db
    .collection(USERS_COLLECTION)
    .select(...USER_SELECT)
    .orderBy('createdAt', 'desc');

  let startAfterSnap: DocumentSnapshot | null = null;
  if (cursor) {
    const snap = await db.collection(USERS_COLLECTION).doc(cursor).get();
    if (snap.exists) startAfterSnap = snap;
  }

  if (!search && onboarding === 'ALL') {
    let q = baseQuery;
    if (startAfterSnap) q = q.startAfter(startAfterSnap);

    const [snap, total] = await Promise.all([
      q.limit(pageSize + 1).get(),
      cursor ? Promise.resolve(null) : countAllUsers(),
    ]);

    const hasMore = snap.docs.length > pageSize;
    const pageDocs = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const users = pageDocs.map((d) => mapUserDoc(d));
    const nextCursor = hasMore ? pageDocs[pageDocs.length - 1].id : null;
    return { users, nextCursor, total };
  }

  // Filtered / searched server-side scan with cursor continuation
  const matched: PlatformUserRow[] = [];
  let scanCursor: DocumentSnapshot | null = startAfterSnap;
  let hasMore = false;
  let exhausted = false;

  for (let batch = 0; batch < SCAN_MAX_BATCHES; batch++) {
    let q = baseQuery.limit(SCAN_BATCH);
    if (scanCursor) q = q.startAfter(scanCursor);

    const snap = await q.get();
    if (snap.empty) {
      exhausted = true;
      break;
    }

    for (let i = 0; i < snap.docs.length; i++) {
      const docSnap = snap.docs[i];
      const row = mapUserDoc(docSnap);
      if (matchesOnboarding(row, onboarding) && matchesSearch(row, search)) {
        matched.push(row);
        if (matched.length === pageSize) {
          const moreInBatch = i + 1 < snap.docs.length;
          hasMore = moreInBatch || snap.docs.length === SCAN_BATCH;
          return {
            users: matched,
            nextCursor: hasMore ? docSnap.id : null,
            total: null,
          };
        }
      }
    }

    scanCursor = snap.docs[snap.docs.length - 1];
    if (snap.docs.length < SCAN_BATCH) {
      exhausted = true;
      break;
    }
  }

  const nextCursor = !exhausted && scanCursor && matched.length > 0 ? scanCursor.id : null;
  return { users: matched, nextCursor, total: null };
}

function clampPageSize(raw: number): number {
  if (!Number.isFinite(raw)) return 10;
  return Math.min(Math.max(Math.trunc(raw), 1), 50);
}

function normalizeOnboardingFilter(raw?: string): 'ALL' | 'completed' | 'pending' {
  const val = (raw || 'ALL').trim().toLowerCase();
  if (val === 'completed') return 'completed';
  if (val === 'pending') return 'pending';
  return 'ALL';
}

function matchesOnboarding(row: PlatformUserRow, filter: 'ALL' | 'completed' | 'pending'): boolean {
  if (filter === 'ALL') return true;
  return filter === 'completed' ? row.onboardingCompleted : !row.onboardingCompleted;
}

function matchesSearch(row: PlatformUserRow, search: string): boolean {
  if (!search) return true;
  const hay = [
    row.uid,
    row.displayName,
    row.email,
    row.phone || '',
    row.currentRole || '',
    row.targetRole || '',
    row.planTier,
    row.provider,
    row.lastLoginCountry || '',
    row.signupCountry || '',
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(search);
}

async function countAllUsers(): Promise<number | null> {
  try {
    const agg = await db.collection(USERS_COLLECTION).count().get();
    return agg.data().count;
  } catch {
    return null;
  }
}

function mapUserDoc(docSnap: DocumentSnapshot): PlatformUserRow {
  const data = (docSnap.data() || {}) as Record<string, unknown>;
  const email = String(data['email'] || '').trim();
  const displayName = String(data['displayName'] || email || 'User').trim();
  return {
    uid: String(data['uid'] || docSnap.id),
    email,
    displayName,
    photoURL: data['photoURL'] ? String(data['photoURL']) : null,
    phone: data['phone'] ? String(data['phone']) : null,
    provider: String(data['provider'] || 'email'),
    currentRole: data['currentRole'] ? String(data['currentRole']) : null,
    targetRole: data['targetRole'] ? String(data['targetRole']) : null,
    planTier: String(data['planTier'] || 'free'),
    onboardingCompleted: data['onboardingCompleted'] === true,
    verified: data['verified'] === true,
    createdAt: serializeDate(data['createdAt']),
    lastLoginAt: serializeDate(data['lastLoginAt']),
    lastLoginCountry: countryLabel(data['lastLoginCountry'], data['lastLoginCountryCode']),
    signupCountry: countryLabel(data['signupCountry'], data['signupCountryCode']),
  };
}

function countryLabel(name: unknown, code: unknown): string | null {
  const country = String(name || '').trim();
  if (country) return country;
  const iso = String(code || '').trim();
  return iso || null;
}

function serializeDate(value: unknown): string | null {
  if (!value) return null;
  if (typeof (value as { toDate?: () => Date }).toDate === 'function') {
    const d = (value as { toDate: () => Date }).toDate();
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const parsed = new Date(value as string | number);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}
