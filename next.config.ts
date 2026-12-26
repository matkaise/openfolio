import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Only the Docker image needs the self-contained server; `next start` does not support it.
  output: process.env.BUILD_STANDALONE === "1" ? "standalone" : undefined,
  // PDF imports by agents run pdf.js under Node: loaded from node_modules, with the worker file it needs
  serverExternalPackages: ["pdfjs-dist"],
  outputFileTracingIncludes: { "/mcp": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"] },
};

export default nextConfig;
