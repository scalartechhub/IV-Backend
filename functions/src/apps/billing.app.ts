import { Router } from "express";
import subscriptionRoutes from "../modules/v2/subscription.routes";
import { createServiceApp } from "../shared/create-service-app";

const routes = Router();
routes.use("/", subscriptionRoutes);

const app = createServiceApp({
  routes,
  skipGlobalLimit: (req) => req.path.includes("/webhooks/razorpay"),
});

export default app;
