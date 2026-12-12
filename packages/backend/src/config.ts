export interface Config {
  nosanaApiKey: string | undefined;
  nosanaApiUrl: string;
  canaryIntervalMinutes: number;
  maxCanariesPerHour: number;
  canaryDeadlineSeconds: number;
  canaryImage: string;
  canaryMarkets: string[];
  databasePath: string;
  host: string;
  port: number;
  logLevel: "debug" | "info" | "warn" | "error";
  routerToken?: string | undefined;
  routerAttemptTimeoutSeconds?: number;
}

function parseEnvInt(
  val: string | undefined,
  defaultValue: number,
  min: number,
  varName: string,
  max?: number,
): number {
  if (val === undefined || val.trim() === "") return defaultValue;
  const num = Number(val.trim());
  if (!Number.isInteger(num) || num < min || (max !== undefined && num > max)) {
    throw new Error(`Invalid ${varName} value: ${val}`);
  }
  return num;
}

function parseLogLevel(val: string | undefined): Config["logLevel"] {
  if (val === undefined || val.trim() === "") return "info";
  const trimmed = val.trim();
  if (
    trimmed === "debug" ||
    trimmed === "info" ||
    trimmed === "warn" ||
    trimmed === "error"
  ) {
    return trimmed;
  }
  throw new Error(`Invalid LOG_LEVEL value: ${val}`);
}

const MIN_ROUTER_TOKEN_LENGTH = 16;

function parseRouterToken(val: string | undefined): string | undefined {
  const trimmed = val?.trim() || "";
  if (!trimmed) return undefined;
  if (trimmed.length < MIN_ROUTER_TOKEN_LENGTH) {
    throw new Error(
      `Invalid ROUTER_API_TOKEN value: must be at least ${MIN_ROUTER_TOKEN_LENGTH} characters`,
    );
  }
  return trimmed;
}

function parseNosanaApiUrl(val: string | undefined): string {
  const rawUrl = val?.trim() || "https://api.nosana.com";
  const nosanaApiUrl = rawUrl.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(nosanaApiUrl);
  } catch {
    throw new Error(`Invalid NOSANA_API_URL value: ${val}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid NOSANA_API_URL value: ${val ?? ""} (must be http or https)`);
  }
  return nosanaApiUrl;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const nosanaApiUrl = parseNosanaApiUrl(env.NOSANA_API_URL);

  return {
    nosanaApiKey: env.NOSANA_API_KEY?.trim() || undefined,
    nosanaApiUrl,
    canaryIntervalMinutes: parseEnvInt(
      env.CANARY_INTERVAL_MINUTES,
      10,
      1,
      "CANARY_INTERVAL_MINUTES",
      1440,
    ),
    maxCanariesPerHour: parseEnvInt(
      env.MAX_CANARIES_PER_HOUR,
      20,
      1,
      "MAX_CANARIES_PER_HOUR",
      120,
    ),
    canaryDeadlineSeconds: parseEnvInt(
      env.CANARY_DEADLINE_SECONDS,
      90,
      10,
      "CANARY_DEADLINE_SECONDS",
      900,
    ),
    canaryImage: env.CANARY_IMAGE?.trim() || "docker.io/library/alpine:3.20",
    canaryMarkets: env.CANARY_MARKETS
      ? env.CANARY_MARKETS.split(",").map((s) => s.trim()).filter(Boolean)
      : [],
    databasePath: env.DATABASE_PATH?.trim() || "./data/reliability.db",
    host: env.HOST?.trim() || "0.0.0.0",
    port: parseEnvInt(env.PORT, 3001, 1, "PORT", 65535),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    routerToken: parseRouterToken(env.ROUTER_API_TOKEN),
    routerAttemptTimeoutSeconds: parseEnvInt(
      env.ROUTER_ATTEMPT_TIMEOUT_SECONDS,
      600,
      30,
      "ROUTER_ATTEMPT_TIMEOUT_SECONDS",
      7200,
    ),
  };
}
