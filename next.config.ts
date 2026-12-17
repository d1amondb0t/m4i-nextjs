import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // A self-contained server for the Docker image.
  output: "standalone",
  outputFileTracingIncludes: {
    "/api/indicators": ["./ontology-v2.json", "./prompts/*.txt"],
  },
  // pdfjs-dist loads its worker from its own package directory at runtime, so it
  // must not be bundled.
  serverExternalPackages: ["pdf-parse", "pdfjs-dist", "@napi-rs/canvas"],
};

export default nextConfig;
