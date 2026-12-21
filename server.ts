import "dotenv/config";
import express from "express";
import http from "http";
import https from "https";
import path from "path";
import fs from "fs";
import { pathToFileURL } from "url";
import inventoryRouter from "./server/src/routes/inventory.js";
import recipesRouter from "./server/src/routes/recipes.js";
import adminRouter from "./server/src/routes/admin.js";
import authFido2Router from "./server/src/routes/authFido2.js";
import { requireAuth } from "./server/src/services/sessionTokenService.js";

// Ensure DISABLE_HMR is set in development for AI Studio environment
if (process.env.DISABLE_HMR === undefined) {
  process.env.DISABLE_HMR = "true";
}

// Global crash and rejection handlers for robust container diagnostics
process.on("uncaughtException", (err: any) => {
  console.error("[Pantryo Server] Uncaught exception:", err);
  if (err?.code === "EADDRINUSE") {
    process.exit(1);
  }
});
process.on("unhandledRejection", (reason, promise) => {
  console.error("[Pantryo Server] Unhandled rejection at:", promise, "reason:", reason);
});

import child_process from "child_process";
import { getModelStatus } from "./server/src/services/groceryModelService.js";
import { getDataVersion } from "./server/src/services/dbStore.js";

const SERVER_BOOT_TIME = new Date().toISOString();
let cachedGitRev: string | null = null;

function getGitRev(): string {
  if (cachedGitRev) return cachedGitRev;
  try {
    const rev = child_process.execSync("git rev-parse --short HEAD 2>/dev/null", { encoding: "utf8" }).trim();
    if (rev) {
      cachedGitRev = rev;
      return rev;
    }
  } catch (_) {}
  cachedGitRev = "pantryo-latest";
  return cachedGitRev;
}

function getBuildId(): string {
  let assetMtime = 0;
  const distHtml = path.join(process.cwd(), "dist", "index.html");
  const distServer = path.join(process.cwd(), "dist", "server.cjs");
  const rootHtml = path.join(process.cwd(), "index.html");

  if (fs.existsSync(distHtml)) {
    assetMtime = Math.max(assetMtime, fs.statSync(distHtml).mtimeMs);
  }
  if (fs.existsSync(distServer)) {
    assetMtime = Math.max(assetMtime, fs.statSync(distServer).mtimeMs);
  }
  if (fs.existsSync(rootHtml)) {
    assetMtime = Math.max(assetMtime, fs.statSync(rootHtml).mtimeMs);
  }
  const git = getGitRev();
  return `${git}-${Math.round(assetMtime)}-${SERVER_BOOT_TIME}`;
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

/**
 * Creates either a native TLS 1.3 server with hybrid post-quantum key exchange (X25519MLKEM768)
 * when TLS_CERT_PATH & TLS_KEY_PATH are provided, or a standard HTTP server for reverse-proxy deployments.
 */
function createHttpOrPqcTlsServer(expressApp: express.Express): {
  server: http.Server | https.Server;
  protocol: "http" | "https";
  pqcHybridTls: boolean;
} {
  const certPath = process.env.TLS_CERT_PATH?.trim();
  const keyPath = process.env.TLS_KEY_PATH?.trim();

  if (certPath && keyPath && fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    const cert = fs.readFileSync(certPath);
    const key = fs.readFileSync(keyPath);
    const baseOpts: https.ServerOptions = {
      cert,
      key,
      minVersion: "TLSv1.3",
      ciphers: "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256",
    };

    try {
      // Enable hybrid post-quantum key exchange (NIST FIPS 203 ML-KEM-768 + X25519) when supported by OpenSSL
      const pqcServer = https.createServer(
        { ...baseOpts, ecdhCurve: "X25519MLKEM768:X25519:P-384:P-256" },
        expressApp
      );
      return { server: pqcServer, protocol: "https", pqcHybridTls: true };
    } catch (err: any) {
      console.warn(
        `[Pantryo TLS] Host OpenSSL does not yet support X25519MLKEM768 (${err?.message || err}); falling back to TLS 1.3 X25519/P-384.`
      );
      const classicalServer = https.createServer(
        { ...baseOpts, ecdhCurve: "X25519:P-384:P-256" },
        expressApp
      );
      return { server: classicalServer, protocol: "https", pqcHybridTls: false };
    }
  }

  return { server: http.createServer(expressApp), protocol: "http", pqcHybridTls: false };
}

const { server, protocol: SERVER_PROTOCOL, pqcHybridTls: PQC_HYBRID_TLS_ACTIVE } = createHttpOrPqcTlsServer(app);

// Security hardening: Prevent information disclosure of server framework (CWE-200)
app.disable("x-powered-by");

// Trust only the immediate reverse proxy hop (Cloudflare Tunnel / Nginx / Caddy) to prevent X-Forwarded-For spoofing (CWE-348)
app.set("trust proxy", 1);

// Baseline HTTP Protective Security Headers (SEC-05)
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "SAMEORIGIN");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("X-DNS-Prefetch-Control", "off");
  res.setHeader("X-Download-Options", "noopen");
  res.setHeader("X-Permitted-Cross-Domain-Policies", "none");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Permissions-Policy", "camera=(self), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin-allow-popups");
  const scriptCsp =
    process.env.NODE_ENV === "production"
      ? "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval';";
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; ${scriptCsp} style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https: ws: wss: data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self';`
  );

  if (req.secure || req.headers["x-forwarded-proto"] === "https") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  }
  next();
});

// Dedicated WebAssembly (.wasm) and ES Module (.mjs) Asset Handler
// Prevents SPA fallback from serving index.html as a response to WASM requests (which causes WebAssembly magic word errors)
app.use((req, res, next) => {
  const cleanPath = req.path.split("?")[0];
  if (cleanPath.endsWith(".wasm")) {
    res.setHeader("Content-Type", "application/wasm");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    const filename = path.basename(cleanPath);
    const candidateDirs = [
      path.join(process.cwd(), "public", "wasm"),
      path.join(process.cwd(), "public"),
      path.join(process.cwd(), "node_modules", "onnxruntime-web", "dist"),
    ];
    for (const dir of candidateDirs) {
      const fullPath = path.join(dir, filename);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        res.setHeader("Cache-Control", "public, max-age=604800, immutable");
        return res.sendFile(fullPath);
      }
    }
    // Return 404 rather than falling through to HTML index
    return res.status(404).type("text/plain").send("WASM binary not found");
  }

  if (cleanPath.endsWith(".mjs")) {
    res.setHeader("Content-Type", "application/javascript");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    const filename = path.basename(cleanPath);
    const candidateDirs = [
      path.join(process.cwd(), "public", "wasm"),
      path.join(process.cwd(), "public"),
      path.join(process.cwd(), "node_modules", "onnxruntime-web", "dist"),
    ];
    for (const dir of candidateDirs) {
      const fullPath = path.join(dir, filename);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        res.setHeader("Cache-Control", "public, max-age=604800, immutable");
        return res.sendFile(fullPath);
      }
    }
  }

  next();
});

// High-priority static asset handler for AI Studio uploaded files (including extensionless JPEG/PNG assets)
app.use(["/assets/aistudio", "/public/assets/aistudio"], (req, res, next) => {
  const safeFilename = path.basename(req.path);
  const filePath = path.join(process.cwd(), "public", "assets", "aistudio", safeFilename);
  if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    try {
      const buffer = Buffer.alloc(8);
      const fd = fs.openSync(filePath, "r");
      fs.readSync(fd, buffer, 0, 8, 0);
      fs.closeSync(fd);
      if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
        res.setHeader("Content-Type", "image/png");
      } else {
        res.setHeader("Content-Type", "image/jpeg");
      }
    } catch (_) {
      res.setHeader("Content-Type", "image/jpeg");
    }
    res.setHeader("Cache-Control", "public, max-age=86400");
    return res.sendFile(filePath);
  }
  next();
});

// Standard API parser (2MB max) to protect from memory-exhaustion Denial of Service (SEC-04)
const standardJsonParser = express.json({ limit: "2mb" });
const standardUrlParser = express.urlencoded({ extended: true, limit: "2mb" });

// High-capacity parser for image scans and database backup operations (50MB)
const highCapacityJsonParser = express.json({ limit: "50mb" });
const highCapacityUrlParser = express.urlencoded({ extended: true, limit: "50mb" });

// Apply high-capacity parser specifically to image/backup upload routes
const HIGH_CAPACITY_PREFIXES = [
  "/api/v1/inventory/upload-model",
  "/api/inventory/upload-model",
  "/api/v1/inventory/scan",
  "/api/inventory/scan",
  "/api/v1/inventory/scan-produce",
  "/api/inventory/scan-produce",
  "/api/v1/inventory/scan-receipt-photo",
  "/api/inventory/scan-receipt-photo",
  "/api/v1/inventory/scan-flyer",
  "/api/inventory/scan-flyer",
  "/api/v1/inventory/vision-classify",
  "/api/inventory/vision-classify",
  "/api/v1/inventory/ai-scan",
  "/api/inventory/ai-scan",
  "/api/v1/inventory/barcode/packaging",
  "/api/inventory/barcode/packaging",
  "/api/v1/recipes/parse",
  "/api/recipes/parse",
  "/api/v1/recipes/parse-photo",
  "/api/recipes/parse-photo",
  "/api/v1/recipes/parse-recipe-card",
  "/api/recipes/parse-recipe-card",
  "/api/v1/recipes/ai-parse",
  "/api/recipes/ai-parse",
  "/api/v1/recipes/custom",
  "/api/recipes/custom",
  "/api/v1/admin/backup/import",
  "/api/admin/backup/import",
  "/api/v1/admin/restore",
  "/api/admin/restore",
  "/api/v1/inventory/classify-produce-model",
  "/api/inventory/classify-produce-model",
  "/api/v1/inventory/gemini-validate",
  "/api/inventory/gemini-validate",
];

app.use((req, res, next) => {
  const isHighCap = HIGH_CAPACITY_PREFIXES.some((prefix) => req.path.startsWith(prefix));

  if (isHighCap) {
    highCapacityJsonParser(req, res, (err) => {
      if (err) return next(err);
      highCapacityUrlParser(req, res, next);
    });
  } else {
    standardJsonParser(req, res, (err) => {
      if (err) return next(err);
      standardUrlParser(req, res, next);
    });
  }
});

// Mount the Kitchen Komrade Backend APIs (supports both /api/v1/* and /api/*)
app.use(["/api/v1/inventory", "/api/inventory"], inventoryRouter);
app.use(["/api/v1/recipes", "/api/recipes"], recipesRouter);
app.use(["/api/v1/admin", "/api/admin"], adminRouter);
app.use(["/api/v1/auth/fido2", "/api/auth/fido2"], authFido2Router);
app.use(["/api/v1/auth", "/api/auth"], adminRouter);

// Model diagnostic endpoint (authenticated)
app.get(["/api/v1/model/status", "/api/model/status"], requireAuth, async (req, res) => {
  try {
    const status = await getModelStatus();
    res.json(status);
  } catch (err: any) {
    res.status(500).json({ success: false, error: "Failed to retrieve model status" });
  }
});

// Health check endpoint
app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    service: "Kitchen Komrade API Server",
    timestamp: new Date().toISOString(),
  });
});

// App Version & Auto-Update status endpoint (no-cache so client always sees freshest server state)
app.get(["/api/v1/system/version", "/api/version"], (req, res) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.json({
    status: "ok",
    service: "Pantryo",
    version: process.env.npm_package_version || "1.0.0",
    buildId: getBuildId(),
    gitCommit: getGitRev(),
    serverStartTime: SERVER_BOOT_TIME,
    dataVersion: getDataVersion(),
    timestamp: new Date().toISOString(),
  });
});

// Explicit 404 handler for API routes to prevent fallback to index.html
app.use("/api", (req, res) => {
  res.status(404).json({
    error: `API endpoint not found: ${req.method} ${req.path}`,
    status: 404,
  });
});

// Explicit JSON error-handling middleware for API requests (never send HTML error pages for /api/*)
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error("[Pantryo Server API Error]", err?.message || err);
  if (req.path.startsWith("/api") || req.originalUrl?.startsWith("/api")) {
    const statusCode = err.status || err.statusCode || (err.type === "entity.too.large" ? 413 : 500);
    const isProd = process.env.NODE_ENV === "production";
    return res.status(statusCode).json({
      success: false,
      error: err.type === "entity.too.large"
        ? "Photo payload exceeds allowable size (50MB). Please select a compressed photo."
        : isProd && statusCode >= 500
        ? "Internal server error occurred"
        : (err.message || "Internal server error occurred"),
      status: statusCode,
      ...(isProd ? {} : { details: err.message }),
    });
  }
  next(err);
});

// Universal install scripts & docs (disabled in production by default to reduce stack fingerprinting)
if (process.env.NODE_ENV !== "production" || process.env.EXPOSE_INSTALL_SCRIPTS === "true") {
  app.get(["/install.sh", "/install"], (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.sendFile(path.join(process.cwd(), "install.sh"));
  });

  app.get(["/install-proxmox.sh", "/proxmox"], (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.sendFile(path.join(process.cwd(), "install-proxmox.sh"));
  });

  app.get("/proxmox-lxc.sh", (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.sendFile(path.join(process.cwd(), "proxmox-lxc.sh"));
  });

  app.get(["/README.md", "/readme"], (req, res) => {
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.sendFile(path.join(process.cwd(), "README.md"));
  });

  app.get(["/INSTALLATION.md", "/installation", "/install-guide"], (req, res) => {
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.sendFile(path.join(process.cwd(), "INSTALLATION.md"));
  });

  app.get(["/FEATURES.md", "/features", "/feature-guide"], (req, res) => {
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.sendFile(path.join(process.cwd(), "FEATURES.md"));
  });
}

// Universal PWA manifest and service worker headers for installability (dev & prod)
app.get("/sw.js", (req, res, next) => {
  res.setHeader("Content-Type", "text/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Service-Worker-Allowed", "/");
  const targetDir = process.env.NODE_ENV === "production" ? "dist" : "public";
  const swPath = path.join(process.cwd(), targetDir, "sw.js");
  res.sendFile(swPath, (err) => {
    if (err) {
      res.sendFile(path.join(process.cwd(), "public", "sw.js"), (err2) => {
        if (err2) next();
      });
    }
  });
});

app.get(["/manifest.webmanifest", "/manifest.json"], (req, res, next) => {
  res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=3600");
  const targetDir = process.env.NODE_ENV === "production" ? "dist" : "public";
  const filename = req.path.endsWith("webmanifest") ? "manifest.webmanifest" : "manifest.json";
  const filePath = path.join(process.cwd(), targetDir, filename);
  res.sendFile(filePath, (err) => {
    if (err) {
      res.sendFile(path.join(process.cwd(), "public", "manifest.json"), (err2) => {
        if (err2) next();
      });
    }
  });
});

// Explicitly serve public static assets (icons, screenshots, logo, avatars)
app.use(express.static(path.join(process.cwd(), "public"), {
  dotfiles: "deny",
  maxAge: "1d",
  setHeaders: (res, filePath) => {
    if (filePath.endsWith(".webmanifest") || filePath.endsWith("manifest.json")) {
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
    } else if (filePath.endsWith(".png")) {
      res.setHeader("Content-Type", "image/png");
    } else if (filePath.endsWith(".svg")) {
      res.setHeader("Content-Type", "image/svg+xml");
    } else if (
      filePath.includes("assets/aistudio") ||
      filePath.includes("Image_October") ||
      filePath.includes("PXL_") ||
      filePath.endsWith(".jpg") ||
      filePath.endsWith(".jpeg")
    ) {
      res.setHeader("Content-Type", "image/jpeg");
    }
  }
}));

async function startServer() {
  // Vite middleware setup (development only)
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const isHmrDisabled = process.env.DISABLE_HMR === "true";
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        watch: isHmrDisabled ? null : undefined,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");

    // Security: Block direct downloads of compiled backend bundle, source maps, and dotfiles (CWE-200 / CWE-540)
    app.use((req, res, next) => {
      const lowerPath = req.path.toLowerCase();
      if (
        lowerPath.endsWith(".map") ||
        lowerPath.endsWith(".cjs") ||
        lowerPath === "/server.cjs" ||
        lowerPath.includes("/.") ||
        lowerPath.startsWith("/.")
      ) {
        return res.status(404).type("text/plain").send("Not Found");
      }
      return next();
    });

    app.use(express.static(distPath, { dotfiles: "deny" }));
    app.use((req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  server.listen(PORT, "0.0.0.0", () => {
    const tlsLabel =
      SERVER_PROTOCOL === "https"
        ? PQC_HYBRID_TLS_ACTIVE
          ? " (TLS 1.3 + X25519MLKEM768 Hybrid PQC)"
          : " (TLS 1.3)"
        : "";
    console.log(`[Pantryo] Server running on ${SERVER_PROTOCOL}://0.0.0.0:${PORT}${tlsLabel}`);
    if (process.env.NODE_ENV === "production") {
      initAutomatedUpdateScheduler();
    }
  });
}

/**
 * Automated Dependency & System Package Lifecycle Service
 * Runs on startup (with 24h debounce) and recurring daily (every 24h).
 */
function initAutomatedUpdateScheduler() {
  const statusFile = path.join(process.cwd(), "server", "data", "dependency-status.json");
  const DAY_IN_MS = 24 * 60 * 60 * 1000;

  async function checkAndUpdate() {
    try {
      let shouldRun = true;
      if (fs.existsSync(statusFile)) {
        try {
          const content = JSON.parse(fs.readFileSync(statusFile, "utf8"));
          if (content.timestamp) {
            const lastRun = new Date(content.timestamp).getTime();
            if (Date.now() - lastRun < DAY_IN_MS) {
              shouldRun = false;
            }
          }
        } catch (_) {}
      }

      if (shouldRun) {
        console.log("[Pantryo Auto-Update] Running scheduled background dependency & package check...");
        const updateScript = path.join(process.cwd(), "scripts", "auto-update-dependencies.js");
        if (fs.existsSync(updateScript)) {
          const { runAutoUpdate } = await import(pathToFileURL(updateScript).href);
          await runAutoUpdate({ skipBuild: true });
          console.log("[Pantryo Auto-Update] Background dependency check completed.");
        }
      }
    } catch (err: any) {
      console.warn("[Pantryo Auto-Update] Background check notice:", err?.message || err);
    }
  }

  // Delay startup check by 20s to allow server to boot and become responsive first
  setTimeout(() => {
    checkAndUpdate();
  }, 20000);

  // Recurring 24-hour interval
  setInterval(() => {
    checkAndUpdate();
  }, DAY_IN_MS);
}

startServer();
