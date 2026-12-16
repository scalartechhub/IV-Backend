import express, { Application } from "express";
import userApp from "./apps/user.app";
import interviewApp from "./apps/interview.app";
import resumeApp from "./apps/resume.app";
import learningApp from "./apps/learning.app";
import billingApp from "./apps/billing.app";
import adminApp from "./apps/admin.app";
import { errorMiddleware, notFoundMiddleware } from "./middleware/error.middleware";

/**
 * Long-running host (local dev and the WebSocket server).
 * Each Cloud Function is mounted under its own name so a local URL matches
 * production: `http://localhost:5000/interview/interviews/start`.
 */
const app: Application = express();

app.set("trust proxy", 1);
app.use("/user", userApp);
app.use("/interview", interviewApp);
app.use("/resume", resumeApp);
app.use("/learning", learningApp);
app.use("/billing", billingApp);
app.use("/admin", adminApp);
app.use(notFoundMiddleware);
app.use(errorMiddleware);

export default app;
