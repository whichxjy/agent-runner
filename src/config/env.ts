import { z } from "zod";

/**
 * Operator configuration, parsed and validated once from the process
 * environment at startup (see docs/design/architecture.md §6).
 *
 * Local paths (LocalProvider, LocalDeployAdapter) need no configuration.
 * Cloud paths are opt-in: their credentials are optional here and are only
 * required when the corresponding adapter is enabled — the adapter registry
 * is responsible for failing fast when an enabled cloud path lacks creds.
 */

const DEFAULT_PORT = 3000;
const DEFAULT_HOST = "0.0.0.0";
const DEFAULT_DATA_DIR = "./data";

/** Requirements §4: default 3600s, cap 86400s. */
const DEFAULT_RUN_TIMEOUT_SECONDS = 3600;
const MAX_RUN_TIMEOUT_SECONDS = 86400;

/**
 * Redaction minimum length (security §2.4 / plan resolved decision): only
 * register secret values at least this long to avoid pathological
 * over-redaction of short common substrings.
 */
const DEFAULT_REDACTION_MIN_LENGTH = 6;

/**
 * Coerce a possibly-undefined/empty env string into a positive integer with a
 * default. Missing/empty → fallback; a malformed value fails validation.
 */
const intWithDefault = (fallback: number) =>
  z.preprocess(
    (v) => (v === undefined || v === "" ? fallback : v),
    z.coerce.number().int().positive(),
  );

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),

  // ── HTTP server ──────────────────────────────────────────
  PORT: intWithDefault(DEFAULT_PORT),
  HOST: z.string().min(1).default(DEFAULT_HOST),

  /** Public base URL used to build local preview links (deploy adapter §3.1). */
  PUBLIC_BASE_URL: z.url().optional(),

  // ── Storage ──────────────────────────────────────────────
  /** Root for the SQLite file and artifact bytes (data/artifacts/<runId>/). */
  DATA_DIR: z.string().min(1).default(DEFAULT_DATA_DIR),

  // ── Run defaults ─────────────────────────────────────────
  RUN_TIMEOUT_SECONDS_DEFAULT: intWithDefault(DEFAULT_RUN_TIMEOUT_SECONDS).pipe(
    z.number().max(MAX_RUN_TIMEOUT_SECONDS),
  ),

  // ── Secrets / redaction ──────────────────────────────────
  REDACTION_MIN_LENGTH: intWithDefault(DEFAULT_REDACTION_MIN_LENGTH),

  // ── Agent templates (opt-in) ─────────────────────────────
  /**
   * JSON object of agent templates merged onto the built-ins, keyed by
   * agentType: add a new agent or replace a built-in without touching source.
   * Shape per entry: { command: string[], setupCommands?: string[][],
   * env?: Record<string, string> }. Structural validation happens in
   * `buildAgentTemplates` at startup; here only JSON syntax is checked.
   */
  AGENT_TEMPLATES_JSON: z
    .string()
    .min(1)
    .optional()
    .transform((raw, ctx): unknown => {
      if (raw === undefined) return undefined;
      try {
        return JSON.parse(raw);
      } catch {
        ctx.addIssue({ code: "custom", message: "must be valid JSON" });
        return z.NEVER;
      }
    }),

  // ── Cloud runtime: Daytona (opt-in) ──────────────────────
  DAYTONA_API_KEY: z.string().min(1).optional(),
  DAYTONA_IMAGE: z.string().min(1).optional(),

  // ── Cloud deploy: Cloudflare Pages (opt-in) ──────────────
  CF_API_TOKEN: z.string().min(1).optional(),
  CF_ACCOUNT_ID: z.string().min(1).optional(),
  CF_PAGES_PROJECT: z.string().min(1).optional(),
});

export type Env = z.infer<typeof envSchema>;

export interface Config {
  readonly env: Env["NODE_ENV"];
  readonly server: {
    readonly port: number;
    readonly host: string;
    readonly publicBaseUrl?: string;
  };
  readonly storage: {
    readonly dataDir: string;
  };
  readonly runs: {
    readonly defaultTimeoutSeconds: number;
    readonly maxTimeoutSeconds: number;
  };
  readonly redaction: {
    readonly minLength: number;
  };
  readonly agents: {
    /** Parsed AGENT_TEMPLATES_JSON, validated by `buildAgentTemplates`. */
    readonly templateOverrides?: unknown;
  };
  readonly daytona: {
    readonly apiKey?: string;
    readonly image?: string;
  };
  readonly cloudflarePages: {
    readonly apiToken?: string;
    readonly accountId?: string;
    readonly project?: string;
  };
}

/**
 * Parse and validate configuration from a raw environment map (defaults to
 * `process.env`). Throws a ZodError on invalid config so startup fails fast.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env = envSchema.parse(source);

  return {
    env: env.NODE_ENV,
    server: {
      port: env.PORT,
      host: env.HOST,
      publicBaseUrl: env.PUBLIC_BASE_URL,
    },
    storage: {
      dataDir: env.DATA_DIR,
    },
    runs: {
      defaultTimeoutSeconds: env.RUN_TIMEOUT_SECONDS_DEFAULT,
      maxTimeoutSeconds: MAX_RUN_TIMEOUT_SECONDS,
    },
    redaction: {
      minLength: env.REDACTION_MIN_LENGTH,
    },
    agents: {
      templateOverrides: env.AGENT_TEMPLATES_JSON,
    },
    daytona: {
      apiKey: env.DAYTONA_API_KEY,
      image: env.DAYTONA_IMAGE,
    },
    cloudflarePages: {
      apiToken: env.CF_API_TOKEN,
      accountId: env.CF_ACCOUNT_ID,
      project: env.CF_PAGES_PROJECT,
    },
  };
}
