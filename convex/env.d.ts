// Convex V8 runtime exposes `process.env` for deployment environment variables.
declare const process: {
  env: Record<string, string | undefined>;
};
