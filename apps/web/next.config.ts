import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants.js";

export default function config(phase: string): NextConfig {
  if (phase !== PHASE_DEVELOPMENT_SERVER) return { output: "export", trailingSlash: true };

  return {
    trailingSlash: true,
    async rewrites() {
      const backend = process.env.CLADE_BACKEND_URL ?? "http://127.0.0.1:4021";
      return [
        { source: "/api/:path*", destination: `${backend}/api/:path*` },
        { source: "/a/:path*", destination: `${backend}/a/:path*` },
      ];
    },
  };
}
