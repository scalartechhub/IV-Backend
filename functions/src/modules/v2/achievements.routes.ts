/**
 * V2 achievements Express routes.
 */

import { Router } from 'express';
import { asyncHandler } from '../../middleware/async.middleware';
import { sendSuccess } from '../../shared/responses';
import * as achievementService from '../../services/achievement.service';

const router = Router();

router.get(
  '/',
  asyncHandler(async (req, res) => {
    // Re-evaluate all achievements on every page load so progress is always current.
    await achievementService.checkAchievements(req.user!.uid);
    const result = await achievementService.listAchievements(req.user!.uid);
    sendSuccess(res, result, 'Achievements fetched');
  }),
);

export default router;
