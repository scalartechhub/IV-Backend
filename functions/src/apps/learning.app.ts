import { Router } from "express";
import learningRoadmapRoutes from "../modules/v2/learning-roadmap.routes";
import verifyToken from "../middleware/auth.middleware";
import { createServiceApp } from "../shared/create-service-app";

const routes = Router();

routes.use(verifyToken);
routes.use("/learning-roadmap", learningRoadmapRoutes);

const app = createServiceApp({
  routes,
  aiPaths: ["/learning-roadmap/generate", "/roadmap/regenerate"],
});

export default app;
