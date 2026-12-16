import { Router } from "express";
import interviewRoutes from "../modules/v2/interview.routes";
import jobDescriptionAnalysisRoutes from "../modules/v2/job-description-analysis.routes";
import practiceRoutes from "../modules/v2/practice.routes";
import reportsRoutes from "../modules/v2/reports.routes";
import codingRoutes from "../modules/v2/coding.routes";
import inviteRoutes from "../modules/v2/invite.routes";
import interviewInvitesRoutes from "../modules/v2/interview-invites.routes";
import verifyToken from "../middleware/auth.middleware";
import { createServiceApp } from "../shared/create-service-app";

const routes = Router();

routes.use("/interview-invites", interviewInvitesRoutes);
routes.use("/invites", inviteRoutes);
routes.use(verifyToken);
routes.use("/interviews", interviewRoutes);
routes.use("/jobdescriptionanalysis", jobDescriptionAnalysisRoutes);
routes.use("/practice", practiceRoutes);
routes.use("/reports", reportsRoutes);
routes.use("/coding", codingRoutes);

const app = createServiceApp({
  routes,
  aiPaths: [
    "/interviews/start",
    "/interviews/analyze-jd",
    "/interviews/ocr-jd",
    "/interviews/:id/complete",
    "/coding/run",
    "/coding/submit",
  ],
  skipGlobalLimit: (req) => req.path.includes("/interview/monitoring/quality") || req.path.includes("/monitoring/quality"),
});

export default app;
