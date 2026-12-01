import { build as esbuild } from "esbuild";
import { build as viteBuild } from "vite";
import { rm, readFile, copyFile } from "fs/promises";

// server deps to bundle to reduce openat(2) syscalls
// which helps cold start times
const allowlist = [
  "@google/generative-ai",
  "axios",
  "connect-pg-simple",
  "cors",
  "date-fns",
  "drizzle-orm",
  "drizzle-zod",
  "express",
  "express-rate-limit",
  "express-session",
  "jsonwebtoken",
  "memorystore",
  "multer",
  "nanoid",
  "nodemailer",
  "@anthropic-ai/sdk",
  "passport",
  "passport-local",
  "pg",
  "p-retry", // ESM-only; must be bundled — external require() breaks CJS interop
  "stripe",
  "uuid",
  "ws",
  "xlsx",
  "zod",
  "zod-validation-error",
];

async function buildAll() {
  await rm("dist", { recursive: true, force: true });

  console.log("building client...");
  await viteBuild();

  console.log("building server...");
  const pkg = JSON.parse(await readFile("package.json", "utf-8"));
  const allDeps = [
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.devDependencies || {}),
  ];
  const externals = allDeps.filter((dep) => !allowlist.includes(dep));

  const shared = {
    platform: "node" as const,
    bundle: true,
    format: "cjs" as const,
    define: {
      "process.env.NODE_ENV": '"production"',
    },
    minify: true,
    external: externals,
    logLevel: "info" as const,
  };
  await esbuild({ ...shared, entryPoints: ["server/index.ts"], outfile: "dist/index.cjs" });
  // Run-once entrypoints for scheduled services (see replit.md, "Scheduled jobs").
  await esbuild({ ...shared, entryPoints: ["server/jobs/ingest-main.ts"], outfile: "dist/ingest-job.cjs" });
  await esbuild({ ...shared, entryPoints: ["server/jobs/brief-main.ts"], outfile: "dist/brief-job.cjs" });
  // Keep pdf-parse external: its CJS entry resolves its own PDF.js worker assets.
  // The parser runs in a bounded child process beside the production server bundle.
  await copyFile("server/pdf-worker.cjs", "dist/pdf-worker.cjs");
}

buildAll().catch((err) => {
  console.error(err);
  process.exit(1);
});
