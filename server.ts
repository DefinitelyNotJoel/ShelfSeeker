import express from "express";
import path from "path";
import dotenv from "dotenv";
import { GEMINI_CONFIG } from "./server/config/geminiConfig";
import { SCANNER_CONFIG } from "./server/config/scannerConfig";
import { scanBookshelfInventory } from "./server/services/bookshelfScanner";
import { ScanDiagnosticsCollector } from "./server/services/diagnostics";
import { syncGoodreadsReadShelf } from "./server/services/goodreadsService";
import { generateRecommendationsForInventory } from "./server/services/recommendationService";
import type {
  ScanProgressEvent,
  ScanResponseMeta,
  UserReadingPreferencesInput,
} from "./server/types";

dotenv.config();

export function createApp() {
  const app = express();

  // Set body size limit to 50mb to allow high-resolution bookshelf photographs without client downscaling
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));

  // API Health Check
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      model: GEMINI_CONFIG.model,
      secondaryVerificationEnabled: SCANNER_CONFIG.secondaryScan.enabled,
    });
  });

  // Synchronize Goodreads Public Read Shelf across all paginated pages (zero hardcoded fallbacks)
  app.get("/api/goodreads-books", async (req, res) => {
    try {
      const userIdOrUrl =
        typeof req.query.userId === "string" ? req.query.userId : "";

      const result = await syncGoodreadsReadShelf({ userIdOrUrl });

      if (result.status === "failed") {
        const isValidationError = !result.normalizedUserId;
        return res.status(isValidationError ? 400 : 502).json(result);
      }

      return res.json(result);
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Unexpected error during Goodreads synchronization.";
      return res.status(500).json({
        status: "failed",
        statusLabel: "Failed synchronization",
        normalizedUserId: "",
        books: [],
        pagesRetrieved: 0,
        booksImported: 0,
        duplicatesRemoved: 0,
        message,
        error: message,
      });
    }
  });

  // Multi-Stage Bookshelf Scanning & Personalized Recommendation Endpoint
  app.post("/api/scan-bookshelf", async (req, res) => {
    const diagnostics = new ScanDiagnosticsCollector();
    const wantsStream =
      Boolean(req.body?.stream) ||
      Boolean(req.headers.accept?.includes("text/event-stream"));

    const sendSseEvent = (event: ScanProgressEvent) => {
      if (!wantsStream || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    try {
      const image = req.body?.image;
      const preferences = req.body?.preferences as
        | UserReadingPreferencesInput
        | undefined;

      if (!image || typeof image !== "string") {
        return res.status(400).json({ error: "Missing image data." });
      }

      const matches = image.match(
        /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/
      );
      if (!matches) {
        return res.status(400).json({
          error:
            "Invalid image format. Please upload a valid JPEG, PNG, or WEBP bookshelf photo.",
        });
      }

      const mimeType = matches[1];
      const base64Data = matches[2].replace(/[\r\n]/g, "");

      if (wantsStream) {
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();
      }

      // Stage 1 + Stage 2: Unbiased Full-Image Detection + High-Resolution Regional Verification
      const detectionOutcome = await scanBookshelfInventory({
        mimeType,
        base64Data,
        diagnostics,
        onProgress: wantsStream ? sendSseEvent : undefined,
      });

      // Stage 3: Deterministic Reading History Matching + Batched Personalized Recommendations
      const recommendationOutcome = await generateRecommendationsForInventory({
        detectedBooks: detectionOutcome.books,
        preferences,
        diagnostics,
        onProgress: wantsStream ? sendSseEvent : undefined,
      });

      // Final validation invariant: returned count must match finalized detection inventory
      if (recommendationOutcome.books.length !== detectionOutcome.books.length) {
        throw new Error(
          "Internal inventory validation mismatch between detected books and returned recommendations."
        );
      }

      const meta: ScanResponseMeta = {
        scanId: diagnostics.scanId,
        stage1DetectedCount: detectionOutcome.stage1DetectedCount,
        regionsAnalyzed: detectionOutcome.regionsAnalyzed,
        stage2RecoveredCount: detectionOutcome.stage2RecoveredCount,
        stage2UpgradedCount: detectionOutcome.stage2UpgradedCount,
        duplicatesReconciled: detectionOutcome.duplicatesReconciled,
        uncertainCount: detectionOutcome.uncertainCount,
        finalBookCount: recommendationOutcome.books.length,
        recommendationsGenerated:
          recommendationOutcome.recommendationsGenerated,
        recommendationsUnavailable:
          recommendationOutcome.recommendationsUnavailable,
        verificationIncomplete: detectionOutcome.verificationIncomplete,
        verificationWarning: detectionOutcome.verificationWarning,
        partialRecommendations: recommendationOutcome.partialRecommendations,
        recommendationWarning: recommendationOutcome.recommendationWarning,
      };

      diagnostics.emitLog();

      if (wantsStream) {
        sendSseEvent({
          type: "complete",
          books: recommendationOutcome.books,
          meta,
        });
        return res.end();
      }

      return res.json({
        books: recommendationOutcome.books,
        meta,
      });
    } catch (error) {
      diagnostics.emitLog();
      const message =
        error instanceof Error
          ? error.message
          : "An unexpected error occurred during bookshelf scanning.";
      console.error("[ShelfSeeker:ScanError]", message);

      if (wantsStream && res.headersSent) {
        sendSseEvent({
          type: "error",
          error: message,
        });
        return res.end();
      }

      return res.status(500).json({ error: message });
    }
  });

  return app;
}

const PORT = 3000;

async function initializeServer() {
  const app = createApp();

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist", "client");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

if (process.env.SHELFSEEKER_SKIP_LISTEN !== "true") {
  initializeServer().catch((err) => {
    console.error("Failed to start server:", err);
  });
}
