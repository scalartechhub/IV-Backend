import { Router } from "express";
import adminUsersRoutes from "../modules/v2/admin-users.routes";
import verifyToken from "../middleware/auth.middleware";
import { createServiceApp } from "../shared/create-service-app";

const routes = Router();

routes.use(verifyToken);
routes.use("/", adminUsersRoutes);

const app = createServiceApp({ routes });

export default app;
