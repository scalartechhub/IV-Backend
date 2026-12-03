import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { FieldValue } from 'firebase-admin/firestore';
import { bootstrapApplication } from '../bootstrap';
import { auth, db } from '../config/firebase';
import { logger } from '../shared/logger';
import { withTeamsAlert } from '../shared/with-teams-alert';
import {
  sendEnterpriseAdminVerificationEmail,
  sendEnterpriseApprovalEmail,
  sendEnterpriseRejectionEmail,
  sendNewEnterpriseRegistrationEmail,
} from '../services/email.service';

function getSuperAdminAppUrl(): string {
  const configured = process.env.SUPER_ADMIN_URL?.trim();
  if (configured) return configured.replace(/\/+$/, '');
  return 'https://admin.interviewup.ai';
}

export const onCompanyRegistrationCreated = onDocumentCreated(
  {
    document: 'companies/{companyId}',
    region: 'us-central1',
  },
  withTeamsAlert('onCompanyRegistrationCreated', async (event) => {
    const snap = event.data;
    if (!snap) return;
    const data = snap.data() as Record<string, unknown>;

    if (
      data['status'] !== 'pending_review' ||
      data['registrationSource'] !== 'self_registration' ||
      data['adminNotificationSentAt']
    ) {
      return;
    }

    await bootstrapApplication();

    const companyId = event.params.companyId;
    const ownerUid = String(data['ownerUid'] || '').trim();
    let adminData: Record<string, unknown> = {};
    if (ownerUid) {
      const adminSnap = await db.collection('admin').doc(ownerUid).get();
      if (adminSnap.exists) {
        adminData = (adminSnap.data() || {}) as Record<string, unknown>;
      }
    }

    const adminEmail = String(adminData['email'] || data['createdByEmail'] || data['businessEmail'] || '').trim();
    const adminName = String(adminData['displayName'] || adminEmail || 'Company Admin').trim();
    const adminPhone = String(adminData['phone'] || '').trim();
    const adminDesignation = String(adminData['designation'] || '').trim();
    const hiring = (data['hiringRequirements'] || {}) as Record<string, unknown>;
    const interviewTypes = Array.isArray(hiring['interviewTypes'])
      ? hiring['interviewTypes'].map((t) => String(t))
      : [];

    if (adminEmail) {
      try {
        const verificationLink = await auth.generateEmailVerificationLink(adminEmail, {
          url: `${getSuperAdminAppUrl()}/login`,
        });
        await sendEnterpriseAdminVerificationEmail({
          adminEmail,
          adminName,
          companyName: String(data['name'] || ''),
          verificationLink,
        });
        await snap.ref.update({ verificationEmailSentAt: FieldValue.serverTimestamp() }).catch(() => undefined);
      } catch (verifyErr: unknown) {
        logger.warn('[onCompanyRegistrationCreated] Verification email failed', {
          companyId,
          error: (verifyErr as Error)?.message,
        });
      }
    }

    try {
      await sendNewEnterpriseRegistrationEmail({
        registrationId: companyId,
        companyName: String(data['name'] || ''),
        businessEmail: String(data['businessEmail'] || adminEmail),
        website: String(data['website'] || ''),
        industry: String(data['industry'] || ''),
        companySize: String(data['companySize'] || ''),
        country: String(data['country'] || ''),
        city: String(data['city'] || ''),
        adminName,
        adminEmail,
        adminPhone,
        adminDesignation,
        expectedMonthlyInterviews: String(hiring['expectedMonthlyInterviews'] || ''),
        recruiterCount: String(hiring['recruiterCount'] || ''),
        interviewTypes,
        registrationDate: new Date().toISOString(),
        reviewUrl: `${getSuperAdminAppUrl()}/company-registrations`,
      });
      await snap.ref.update({
        adminNotificationSentAt: FieldValue.serverTimestamp(),
        adminNotificationError: null,
      });
    } catch (err: unknown) {
      const msg = (err as Error)?.message || 'Failed to send Super Admin notification email';
      logger.error('[onCompanyRegistrationCreated] Notification email failed', {
        companyId,
        error: msg,
      });
      await snap.ref.update({ adminNotificationError: msg }).catch(() => undefined);
    }
  }),
);

export const onCompanyRegistrationStatusUpdated = onDocumentUpdated(
  {
    document: 'companies/{companyId}',
    region: 'us-central1',
  },
  withTeamsAlert('onCompanyRegistrationStatusUpdated', async (event) => {
    const before = event.data?.before?.data() as Record<string, unknown> | undefined;
    const after = event.data?.after?.data() as Record<string, unknown> | undefined;
    if (!before || !after) return;

    if (before['status'] !== 'pending_review' || after['status'] === 'pending_review') {
      return;
    }

    await bootstrapApplication();

    const companyId = event.params.companyId;
    const companyName = String(after['name'] || '').trim();
    const ownerUid = String(after['ownerUid'] || '').trim();
    let adminEmail = String(after['createdByEmail'] || after['businessEmail'] || '').trim();
    let adminName = adminEmail;

    if (ownerUid) {
      const adminSnap = await db.collection('admin').doc(ownerUid).get();
      if (adminSnap.exists) {
        const adm = (adminSnap.data() || {}) as Record<string, unknown>;
        if (adm['email']) adminEmail = String(adm['email']).trim();
        if (adm['displayName']) adminName = String(adm['displayName']).trim();
      }
    }

    if (after['status'] === 'active' && !after['approvalEmailSentAt']) {
      if (ownerUid) {
        await auth
          .setCustomUserClaims(ownerUid, {
            role: 'company',
            companyId,
            createdBy: String(after['reviewedBy'] || ''),
          })
          .catch(() => undefined);
      }

      if (adminEmail) {
        try {
          await sendEnterpriseApprovalEmail({
            adminEmail,
            adminName,
            companyName,
            loginUrl: `${getSuperAdminAppUrl()}/login`,
          });
          await event.data!.after.ref.update({
            approvalEmailSentAt: FieldValue.serverTimestamp(),
          });
        } catch (err: unknown) {
          logger.error('[onCompanyRegistrationStatusUpdated] Approval email failed', {
            companyId,
            error: (err as Error)?.message,
          });
        }
      }
    } else if (after['status'] === 'rejected' && !after['rejectionEmailSentAt']) {
      if (adminEmail) {
        try {
          await sendEnterpriseRejectionEmail({
            adminEmail,
            adminName,
            companyName,
            rejectionReason: String(after['rejectionReason'] || 'Registration did not meet approval criteria.'),
          });
          await event.data!.after.ref.update({
            rejectionEmailSentAt: FieldValue.serverTimestamp(),
          });
        } catch (err: unknown) {
          logger.error('[onCompanyRegistrationStatusUpdated] Rejection email failed', {
            companyId,
            error: (err as Error)?.message,
          });
        }
      }
    }
  }),
);
