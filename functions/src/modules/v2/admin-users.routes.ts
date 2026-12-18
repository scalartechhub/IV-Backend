import { Router } from 'express';
import { asyncHandler } from '../../middleware/async.middleware';
import { sendCreated, sendSuccess } from '../../shared/responses';
import { createAdminAccount, deleteAdminAccount } from './admin-accounts.service';
import { listAdminCandidates } from './admin-candidates.service';
import { listAdminInterviews } from './admin-interviews.service';
import { listPlatformUsers } from './admin-platform-users.service';

const router = Router();

router.post(
  '/admins',
  asyncHandler(async (req, res) => {
    const body = (req.body || {}) as {
      email?: string;
      password?: string;
      displayName?: string;
      role?: string;
      companyId?: string | null;
    };
    const admin = await createAdminAccount(req.user!.uid, {
      email: String(body.email || ''),
      password: String(body.password || ''),
      displayName: String(body.displayName || ''),
      role: body.role,
      companyId: body.companyId ?? null,
    });
    sendCreated(res, { admin }, 'Admin account created');
  }),
);

router.delete(
  '/admins/:uid',
  asyncHandler(async (req, res) => {
    const result = await deleteAdminAccount(req.user!.uid, String(req.params.uid || ''));
    sendSuccess(res, result, 'Admin account deleted');
  }),
);

router.get(
  '/users',
  asyncHandler(async (req, res) => {
    const pageSize = Number(req.query.pageSize ?? 10);
    const result = await listPlatformUsers({
      actorUid: req.user!.uid,
      pageSize: Number.isFinite(pageSize) ? pageSize : 10,
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : null,
      search: typeof req.query.search === 'string' ? req.query.search : '',
      onboarding: typeof req.query.onboarding === 'string' ? req.query.onboarding : 'ALL',
    });
    sendSuccess(res, result, 'Users page loaded');
  }),
);

router.get(
  '/candidates',
  asyncHandler(async (req, res) => {
    const pageSize = Number(req.query.pageSize ?? 10);
    const result = await listAdminCandidates({
      actorUid: req.user!.uid,
      pageSize: Number.isFinite(pageSize) ? pageSize : 10,
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : null,
      search: typeof req.query.search === 'string' ? req.query.search : '',
      status: typeof req.query.status === 'string' ? req.query.status : 'ALL',
      owner: typeof req.query.owner === 'string' ? req.query.owner : 'all',
      audience: typeof req.query.audience === 'string' ? req.query.audience : 'all',
      creatorId: typeof req.query.creatorId === 'string' ? req.query.creatorId : '',
      sort: typeof req.query.sort === 'string' ? req.query.sort : 'invited:desc',
    });
    sendSuccess(res, result, 'Candidates page loaded');
  }),
);

router.get(
  '/interviews',
  asyncHandler(async (req, res) => {
    const pageSize = Number(req.query.pageSize ?? 10);
    const result = await listAdminInterviews({
      actorUid: req.user!.uid,
      pageSize: Number.isFinite(pageSize) ? pageSize : 10,
      cursor: typeof req.query.cursor === 'string' ? req.query.cursor : null,
      sort: typeof req.query.sort === 'string' ? req.query.sort : 'recent',
      search: typeof req.query.search === 'string' ? req.query.search : '',
      status: typeof req.query.status === 'string' ? req.query.status : 'ALL',
      origin: typeof req.query.origin === 'string' ? req.query.origin : 'ALL',
      userId: typeof req.query.userId === 'string' ? req.query.userId : '',
      interviewLinkId: typeof req.query.interviewLinkId === 'string' ? req.query.interviewLinkId : '',
      audience: typeof req.query.audience === 'string' ? req.query.audience : 'all',
      creatorId: typeof req.query.creatorId === 'string' ? req.query.creatorId : '',
    });
    sendSuccess(res, result, 'Interviews page loaded');
  }),
);

export default router;
