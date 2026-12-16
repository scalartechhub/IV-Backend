import { Router } from "express";
import authRoutes from "../modules/auth/auth.routes";
import profileRoutes from "../modules/v2/profile.routes";
import onboardingRoutes from "../modules/v2/onboarding.routes";
import achievementsRoutes from "../modules/v2/achievements.routes";
import companiesRoutes from "../modules/companies/companies.routes";
import verifyToken from "../middleware/auth.middleware";
import { createServiceApp } from "../shared/create-service-app";

const routes = Router();

routes.use("/auth", authRoutes);
routes.use(verifyToken);
routes.use("/profile", profileRoutes);
routes.use("/onboarding", onboardingRoutes);
routes.use("/achievements", achievementsRoutes);
routes.use("/companies", companiesRoutes);

const app = createServiceApp({
  routes,
  aiPaths: ["/onboarding/analyze-from-answers"],
});

export default app;
