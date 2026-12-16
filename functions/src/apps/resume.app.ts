import { Router } from "express";
import resumeRoutes from "../modules/v2/resume.routes";
import verifyToken from "../middleware/auth.middleware";
import { createServiceApp } from "../shared/create-service-app";

const routes = Router();

routes.use(verifyToken);
routes.use("/resumes", resumeRoutes);

const app = createServiceApp({
  routes,
  aiPaths: ["/resumes/analyze"],
});

export default app;
