/**
 * V2 profile Express routes.
 */

import { Router } from 'express';
import { asyncHandler } from '../../middleware/async.middleware';
import { sendSuccess } from '../../shared/responses';
import { refreshCareerProgressForUser } from '../../services/career-progress.service';
import * as profileService from '../../services/profile.service';

const router = Router();

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const result = await profileService.getProfile(req.user!.uid);
    sendSuccess(res, result, 'Profile fetched');
  }),
);

router.post(
  '/career-progress/refresh',
  asyncHandler(async (req, res) => {
    const result = await refreshCareerProgressForUser(req.user!.uid);
    sendSuccess(res, result, 'Career progress refreshed');
  }),
);

export default router;
