import express, { Application, Request, Router } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import morgan from "morgan";

import { errorMiddleware, notFoundMiddleware } from "../middleware/error.middleware";
import { logger } from "./logger";
import { RATE_LIMIT } from "./constants";
import { appConfig } from "../config/app.config";
import { firestoreConfigService } from "../config/firestore-config.service";

const parseCorsOrigin = (): cors.CorsOptions["origin"] => {
  const raw = appConfig.corsOrigin || process.env.CORS_ORIGIN;
  const configured = raw
    ? raw.split(",").map((origin) => origin.trim().replace(/\/+$/, "")).filter(Boolean)
    : [];

  const defaultAllowed = [
    "https://app.interviewup.ai",
    "https://www.app.interviewup.ai",
    "https://interview-prod-dd24f.web.app",
    "https://interview-prod-dd24f.firebaseapp.com",
    "https://voluble-cajeta-e8cba9.netlify.app",
    "http://localhost:4200",
    "http://localhost:5173",
    "http://localhost:3000",
    "http://127.0.0.1:4200",
  ];

  const allowedSet = new Set([...configured, ...defaultAllowed]);

  return (origin, callback) => {
    if (!origin) {
      return callback(null, true);
    }
    const cleanOrigin = origin.replace(/\/+$/, "");
    if (allowedSet.has(origin) || allowedSet.has(cleanOrigin)) {
      return callback(null, true);
    }
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin)) {
      return callback(null, true);
    }
    if (
      /\.interviewup\.ai$/.test(cleanOrigin) ||
      /\.web\.app$/.test(cleanOrigin) ||
      /\.firebaseapp\.com$/.test(cleanOrigin) ||
      /\.netlify\.app$/.test(cleanOrigin)
    ) {
      return callback(null, true);
    }

    logger.warn(`[CORS] Blocked request from unauthorized origin: ${origin}`);
    callback(null, false);
  };
};

export interface ServiceAppOptions {
  /** Routers already mounted at their resource paths (`/interviews`, `/profile`, …). */
  routes: Router;
  /** Paths that take the tighter AI limiter. Matched inside this function, with no `/v2`. */
  aiPaths?: string[];
  /** Skip the global limiter (Razorpay webhook, periodic quality snapshots). */
  skipGlobalLimit?: (req: Request) => boolean;
}

/**
 * Express app for one Cloud Function. Firebase puts the function name in the
 * public URL, so this app mounts routes at `/`, not under `/api` or `/v2`.
 */
export const createServiceApp = (options: ServiceAppOptions): Application => {
  const app = express();
  app.set("trust proxy", 1);

  app.use(helmet());
  app.use(cors({ origin: parseCorsOrigin(), credentials: true }));
  app.use(async (_req, _res, next) => {
    try {
      await firestoreConfigService.ensureFreshConfig();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn("[FirestoreConfigService] Periodic config refresh skipped", { error: message });
    }
    next();
  });
  app.use(morgan("combined"));
  app.use((req, res, next) => {
    const limit = req.path.includes("/ocr-jd") ? "15mb" : "1mb";
    express.json({
      limit,
      verify: (innerReq, _res, buf) => {
        (innerReq as Request).rawBody = buf;
      },
    })(req, res, next);
  });
  app.use(express.urlencoded({ extended: true, limit: "1mb" }));

  const globalLimiter = rateLimit({
    windowMs: RATE_LIMIT.WINDOW_MS,
    max: appConfig.isDevelopment ? 2000 : RATE_LIMIT.MAX_REQUESTS,
    skip: (req) => options.skipGlobalLimit?.(req) ?? false,
    standardHeaders: true,
    legacyHeaders: false,
    message: { success: false, message: "Too many requests. Please try again later." },
  });

  const aiLimiter = rateLimit({
    windowMs: RATE_LIMIT.AI_WINDOW_MS,
    max: appConfig.isDevelopment ? 200 : RATE_LIMIT.AI_MAX_REQUESTS,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      message: "AI rate limit exceeded. Please wait before making more AI-powered requests.",
    },
  });

  app.use(globalLimiter);
  for (const aiPath of options.aiPaths ?? []) {
    app.use(aiPath, aiLimiter);
  }

  app.use((req, _res, next) => {
    logger.info(`→ ${req.method} ${req.path}`);
    next();
  });

  app.use(options.routes);
  app.use(notFoundMiddleware);
  app.use(errorMiddleware);

  return app;
};
