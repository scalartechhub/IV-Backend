import { FieldValue } from 'firebase-admin/firestore';
import { auth, db } from '../../config/firebase';
import { AppError } from '../../shared/utils';

export type AdminRole = 'super_admin' | 'employer' | 'company' | 'staff';

export interface AdminActor {
  uid: string;
  email: string;
  displayName: string;
  role: AdminRole;
  companyId: string | null;
  companyName: string | null;
  isActive: boolean;
}

export interface AdminAccountRecord {
  uid: string;
  email: string;
  displayName: string;
  role: AdminRole;
  companyId: string | null;
  companyName: string | null;
  isActive: boolean;
  createdBy: string;
  createdByEmail?: string;
  createdByName?: string;
  createdAt?: string | null;
}

const ADMIN_COLLECTION = 'admin';
const COMPANIES_COLLECTION = 'companies';

const BOOTSTRAP_SUPER_ADMINS = new Set([
  'superadmin@interviewup.ai',
  'admin@interviewup.ai',
]);

export function normalizeAdminRole(raw: unknown): AdminRole {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'super_admin' || val === 'superadmin') return 'super_admin';
  if (val === 'employer') return 'employer';
  if (val === 'company') return 'company';
  if (val === 'staff' || val === 'admin') return 'staff';
  return 'staff';
}

export async function resolveAdminActor(uid: string): Promise<AdminActor> {
  const [docSnap, authUser] = await Promise.all([
    db.collection(ADMIN_COLLECTION).doc(uid).get(),
    auth.getUser(uid).catch(() => null),
  ]);

  const data = docSnap.exists ? (docSnap.data() as Record<string, unknown>) : undefined;
  const email = String(data?.['email'] || authUser?.email || '').trim().toLowerCase();
  const displayName = String(data?.['displayName'] || authUser?.displayName || email || 'Admin').trim();

  if (data) {
    const isActive = data['isActive'] !== false;
    if (!isActive) {
      throw new AppError(403, 'Your admin account has been deactivated.');
    }
    const role: AdminRole = BOOTSTRAP_SUPER_ADMINS.has(email)
      ? 'super_admin'
      : normalizeAdminRole(data['role']);
    const companyId = role === 'super_admin'
      ? null
      : (data['companyId'] ? String(data['companyId']).trim() : null);
    let companyName = role === 'super_admin'
      ? null
      : (data['companyName'] ? String(data['companyName']).trim() : null);
    if (companyId && !companyName) {
      const compSnap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get().catch(() => null);
      if (compSnap?.exists) {
        companyName = String(compSnap.data()?.['name'] || '').trim() || null;
      }
    }
    return { uid, email, displayName, role, companyId, companyName, isActive };
  }

  const claimRole = authUser?.customClaims?.['role'];
  if (
    claimRole === 'super_admin' ||
    claimRole === 'employer' ||
    claimRole === 'company' ||
    claimRole === 'staff' ||
    claimRole === 'admin'
  ) {
    const role = normalizeAdminRole(claimRole);
    const companyId = role === 'super_admin'
      ? null
      : (authUser?.customClaims?.['companyId'] ? String(authUser.customClaims['companyId']).trim() : null);
    let companyName: string | null = null;
    if (companyId) {
      const compSnap = await db.collection(COMPANIES_COLLECTION).doc(companyId).get().catch(() => null);
      if (compSnap?.exists) {
        companyName = String(compSnap.data()?.['name'] || '').trim() || null;
      }
    }
    return { uid, email, displayName, role, companyId, companyName, isActive: true };
  }

  if (BOOTSTRAP_SUPER_ADMINS.has(email)) {
    return { uid, email, displayName, role: 'super_admin', companyId: null, companyName: null, isActive: true };
  }

  throw new AppError(403, 'Admin access is required.');
}

export async function createAdminAccount(
  actorUid: string,
  input: {
    email: string;
    password: string;
    displayName: string;
    role?: string;
    companyId?: string | null;
  },
): Promise<AdminAccountRecord> {
  const actor = await resolveAdminActor(actorUid);
  if (actor.role === 'staff') {
    throw new AppError(403, 'HR accounts cannot create portal users.');
  }

  const email = input.email.trim().toLowerCase();
  const displayName = input.displayName.trim();
  const requestedRole = normalizeAdminRole(input.role);

  if (actor.role === 'company' && requestedRole !== 'staff') {
    throw new AppError(403, 'Admins can only create HR accounts.');
  }
  if (actor.role === 'employer' && requestedRole !== 'company' && requestedRole !== 'staff') {
    throw new AppError(403, 'Employers can only create Admin and HR accounts.');
  }

  const role: AdminRole =
    actor.role === 'company'
      ? 'staff'
      : actor.role === 'employer'
        ? requestedRole === 'company'
          ? 'company'
          : 'staff'
        : requestedRole;

  if (!email || !email.includes('@')) {
    throw new AppError(400, 'A valid email address is required.');
  }
  if (!input.password || input.password.length < 6) {
    throw new AppError(400, 'Password must be at least 6 characters.');
  }

  let resolvedCompanyId: string | null = null;
  let resolvedCompanyName: string | null = null;

  if (role !== 'super_admin') {
    const targetCompanyId = actor.role === 'company' || actor.role === 'employer'
      ? (actor.companyId || '').trim()
      : String(input.companyId || '').trim();

    if (!targetCompanyId) {
      throw new AppError(400, 'Please select a company for this account.');
    }

    const companySnap = await db.collection(COMPANIES_COLLECTION).doc(targetCompanyId).get();
    if (!companySnap.exists) {
      throw new AppError(404, 'Selected company was not found. Create the company first.');
    }
    const companyData = companySnap.data() || {};
    resolvedCompanyId = companySnap.id;
    resolvedCompanyName = String(companyData['name'] || '').trim() || null;
  }

  if (role === 'employer' && resolvedCompanyId) {
    const existingEmployer = await db.collection(ADMIN_COLLECTION)
      .where('companyId', '==', resolvedCompanyId)
      .where('role', '==', 'employer')
      .limit(1)
      .get();
    if (!existingEmployer.empty) {
      throw new AppError(409, 'This company already has an Employer.');
    }
  }

  const storedDisplayName = role === 'employer' ? (resolvedCompanyName || '') : displayName;
  if (!storedDisplayName) {
    throw new AppError(400, role === 'employer'
      ? 'Company name is required for an employer account.'
      : 'Display name is required.');
  }

  let uid: string;
  try {
    const userRecord = await auth.createUser({
      email,
      password: input.password,
      displayName: storedDisplayName,
    });
    uid = userRecord.uid;
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === 'auth/email-already-exists') {
      throw new AppError(409, 'An account with this email already exists.');
    }
    throw err;
  }

  await auth.setCustomUserClaims(uid, {
    role,
    companyId: resolvedCompanyId,
    createdBy: actor.uid,
  });

  const docPayload = {
    uid,
    email,
    displayName: storedDisplayName,
    role,
    companyId: resolvedCompanyId,
    companyName: resolvedCompanyName,
    isActive: true,
    createdBy: actor.uid,
    createdByEmail: actor.email,
    createdByName: actor.displayName,
    createdAt: FieldValue.serverTimestamp(),
  };

  await db.collection(ADMIN_COLLECTION).doc(uid).set(docPayload);

  if ((role === 'company' || role === 'employer') && resolvedCompanyId) {
    const companyRef = db.collection(COMPANIES_COLLECTION).doc(resolvedCompanyId);
    const companySnap = await companyRef.get();
    if (companySnap.exists && !companySnap.data()?.['ownerUid']) {
      await companyRef.update({ ownerUid: uid, updatedAt: FieldValue.serverTimestamp() });
    }
  }

  return {
    uid,
    email,
    displayName: storedDisplayName,
    role,
    companyId: resolvedCompanyId,
    companyName: resolvedCompanyName,
    isActive: true,
    createdBy: actor.uid,
    createdByEmail: actor.email,
    createdByName: actor.displayName,
    createdAt: new Date().toISOString(),
  };
}

export async function deleteAdminAccount(
  actorUid: string,
  targetUid: string,
): Promise<{ uid: string }> {
  const actor = await resolveAdminActor(actorUid);
  if (actor.role !== 'super_admin') {
    throw new AppError(403, 'Only super admins can delete portal users.');
  }

  const uid = String(targetUid || '').trim();
  if (!uid) {
    throw new AppError(400, 'Target user ID is required.');
  }
  if (uid === actor.uid) {
    throw new AppError(400, 'You cannot delete your own account.');
  }

  const adminRef = db.collection(ADMIN_COLLECTION).doc(uid);
  const adminSnap = await adminRef.get();
  const targetEmail = String(adminSnap.data()?.['email'] || '').trim().toLowerCase();
  if (targetEmail && BOOTSTRAP_SUPER_ADMINS.has(targetEmail)) {
    throw new AppError(403, 'Bootstrap super admin accounts cannot be deleted.');
  }

  if (adminSnap.exists) {
    await adminRef.delete();
  }

  try {
    await auth.deleteUser(uid);
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code !== 'auth/user-not-found') {
      throw err;
    }
  }

  return { uid };
}
