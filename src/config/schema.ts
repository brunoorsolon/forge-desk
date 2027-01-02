import { z } from 'zod';
import { DEFAULT_KEYWORDS, type KeywordConfig } from '../core/parser.js';
import type { OrderingMode, ProviderKind, RepoRef } from '../core/types.js';
import type { CatalogResponse } from '../core/scope.js';

export { DEFAULT_KEYWORDS };
export type { KeywordConfig };

// ---------------------------------------------------------------------------
// Resolved (output) types, as specified in docs/ARCHITECTURE.md section 11.
// ---------------------------------------------------------------------------

export interface ResolvedSource {
  id: string;
  title?: string;
  kind: ProviderKind;
  baseUrl: string;
  webUrl: string;
  token: string | null;
  path: string | null;
  /** Resolved source-wide policy, or null when no views need it or views conflict. */
  planning: ResolvedPlanningPolicy | null;
}

export interface ResolvedPlanningPolicy {
  dependencies: {
    native: boolean;
    body: boolean | 'strict';
    subIssues: boolean;
    keywords: KeywordConfig;
  };
  ordering: { priorityLabels: string[]; mode: OrderingMode };
}

export interface ResolvedView extends ResolvedPlanningPolicy {
  id: string;
  title: string;
  source: string;
  repos: RepoRef[];
  scope: { labels: string[]; excludeLabels: string[]; milestones: string[] };
}

/** How a release repository's dedicated API token is supplied. Exactly one route, never a fallback. */
export type ReleaseTokenSelector = { kind: 'file'; path: string } | { kind: 'env'; name: string };

/** One explicitly allowlisted Gitea repository, resolved from the `releases` block. */
export interface ResolvedReleaseRepository {
  id: string;
  /** Id of the existing Gitea source this repository belongs to. */
  source: string;
  repo: RepoRef;
  /** `ssh://` origin used for tag pushes; never a scp-style or option-bearing string. */
  origin: string;
  /** Dedicated release token, separate from the planning source token. */
  token: ReleaseTokenSelector;
  expectedApiUser: string;
  ci: { workflowPath: string };
  ssh: { privateKeyFile: string; knownHostsFile: string };
  tagger: { name: string; email: string };
}

/** Releases are off unless the operator explicitly enables and completes the block. */
export type ResolvedReleases =
  | { enabled: false }
  | {
      enabled: true;
      publicOrigin: string;
      stateDir: string;
      repositories: ResolvedReleaseRepository[];
    };

/** Opt-in native OIDC SSO configuration, resolved alongside the required application login. */
export interface ResolvedOidc {
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowedEmails: string[];
  allowedSubjects: string[];
  scopes: string[];
}

export interface AppConfig {
  server: {
    host: string;
    port: number;
    publicOrigin: string | null;
    basicAuth: { username: string; password: string } | null;
    oidc: ResolvedOidc | null;
  };
  cache: { ttlSeconds: number };
  /** Admission pace and opt-in sweeps for project browsing (not named views). */
  refresh: { sweepHours: number; requestsPerMinute: number; concurrency: number };
  /** Optional persistent application-account preferences. */
  preferences: { dir: string | null };
  /** How often the web UI refreshes the open view; 0 turns the timer off. */
  ui: { refreshMinutes: number };
  /** The webhook endpoints are enabled when a secret is configured; null otherwise. */
  webhooks: { secret: string } | null;
  /** Computed once at load time, in source configuration order; contains no credentials. */
  catalog: CatalogResponse;
  sources: ResolvedSource[];
  views: ResolvedView[];
  /** Opt-in release publication; disabled by default so planning-only setups need nothing new. */
  releases: ResolvedReleases;
  /** Non-fatal problems found while loading (for example a tokenEnv naming an unset variable). */
  warnings?: string[];
}

// ---------------------------------------------------------------------------
// Raw YAML schema
// ---------------------------------------------------------------------------

/** A day. Also keeps the UI timer far below setInterval's ~24.8-day limit, past which it fires at once. */
export const MAX_REFRESH_MINUTES = 1440;
export const ID_PATTERN = /^[a-z0-9][a-z0-9-_]*$/;
export const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HTTP_URL_PATTERN = /^https?:\/\/\S+$/i;

const idSchema = z.string().refine((s) => ID_PATTERN.test(s), {
  error: (iss) => `invalid id "${iss.input as string}" (must match ${ID_PATTERN.source})`,
});

const urlSchema = z.string().refine((s) => HTTP_URL_PATTERN.test(s), {
  error: (iss) => `invalid URL "${iss.input as string}" (must start with http:// or https://)`,
});

const repoSchema = z.string().refine((s) => REPO_PATTERN.test(s), {
  error: (iss) => `invalid repo "${iss.input as string}" (expected owner/repo)`,
});

const keywordList = z.array(z.string().trim().min(1)).optional();
const stringList = z.array(z.string()).optional();

/** No control characters, so a value cannot smuggle a newline into a diagnostic or a subprocess argument. */
const printable = (s: string): boolean => !/[\x00-\x1f\x7f]/.test(s);

/** A normalized absolute path: no relative segments, no empty segment, not the root. */
function absolutePathProblem(s: string): string | null {
  if (!s.startsWith('/')) return 'must be an absolute path';
  if (!printable(s)) return 'must not contain control characters';
  const segments = s.split('/').slice(1);
  if (segments.length === 0 || segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return 'must be a normalized absolute path without ".", ".." or empty segments';
  }
  return null;
}

export const absolutePathSchema = z
  .string()
  .min(1)
  .refine((s) => absolutePathProblem(s) === null, {
    error: (iss) => `invalid path: ${absolutePathProblem(iss.input as string)}`,
  });

function publicOriginProblem(s: string): string | null {
  if (!printable(s) || /\s/.test(s)) return 'must not contain whitespace or control characters';
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return 'must be an http(s) URL';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must use http:// or https://';
  if (url.username !== '' || url.password !== '') return 'must not contain credentials';
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    return 'must be an origin without a path, query or fragment';
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return 'plain http is allowed only for an isolated loopback test deployment';
  }
  return null;
}

export function isLoopbackHost(hostname: string): boolean {
  if (hostname === 'localhost' || hostname === '::1' || hostname === '[::1]') return true;
  // A dotted prefix would also accept a public name such as 127.evil.com.
  const ipv4 = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  return ipv4 !== null && ipv4.slice(1).every((part) => Number(part) <= 255);
}

export const publicOriginSchema = z.string().refine((s) => publicOriginProblem(s) === null, {
  error: (iss) => `invalid publicOrigin: ${publicOriginProblem(iss.input as string)}`,
});

export function oidcIssuerProblem(s: string): string | null {
  if (!printable(s) || /\s/.test(s)) return 'must not contain whitespace or control characters';
  if (/[?#]/.test(s)) return 'must not contain a query or fragment';
  if (s.includes('\\')) return 'must not contain backslashes';
  if (!/^https?:\/\/[^/\\]/i.test(s))
    return 'must start with http:// or https:// followed by a host';
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return 'must be an http(s) URL';
  }
  if (url.hostname === '') return 'must name a host';
  if (url.username !== '' || url.password !== '') return 'must not contain credentials';
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return 'plain http is allowed only for an isolated loopback test deployment';
  }
  return null;
}

export function oidcRedirectUriProblem(s: string): string | null {
  if (!printable(s) || /\s/.test(s)) return 'must not contain whitespace or control characters';
  if (/[?#]/.test(s)) return 'must not contain a query or fragment';
  if (s.includes('\\')) return 'must not contain backslashes';
  if (!/^https?:\/\/[^/\\]/i.test(s))
    return 'must start with http:// or https:// followed by a host';
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return 'must be an http(s) URL';
  }
  if (url.hostname === '') return 'must name a host';
  if (url.username !== '' || url.password !== '') return 'must not contain credentials';
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    return 'plain http is allowed only for an isolated loopback test deployment';
  }
  if (url.pathname !== '/auth/oidc/callback') {
    return 'must have path /auth/oidc/callback';
  }
  return null;
}

function sshOriginProblem(s: string): string | null {
  if (!printable(s) || /\s/.test(s)) return 'must not contain whitespace or control characters';
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return 'must be an ssh:// URL';
  }
  if (url.protocol !== 'ssh:') return 'must start with ssh://';
  if (url.username !== '' && !/^[A-Za-z0-9_.-]+$/.test(url.username)) return 'has an unsafe user';
  if (url.password !== '') return 'must not contain a password';
  if (url.hostname === '' || url.hostname.startsWith('-')) return 'must name a host';
  if (url.port !== '' && !/^\d{1,5}$/.test(url.port)) return 'has an invalid port';
  if (url.search !== '' || url.hash !== '') return 'must not contain a query or fragment';
  if (url.pathname.split('/').length !== 3) return 'must name exactly /owner/repo(.git)';
  return null;
}

const sshOriginSchema = z.string().refine((s) => sshOriginProblem(s) === null, {
  error: (iss) => `invalid SSH origin: ${sshOriginProblem(iss.input as string)}`,
});

/** Why a configured designated CI workflow path is unusable, or null when it is a safe path. */
export function workflowPathProblem(s: string): string | null {
  if (s.startsWith('/') || s.includes('\\')) return 'must be a relative path inside the repository';
  if (!/^[A-Za-z0-9._/-]+$/.test(s))
    return 'may contain only letters, digits, ".", "_", "-" and "/"';
  if (!/\.ya?ml$/i.test(s)) return 'must name a .yml or .yaml workflow';
  if (s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return 'must not contain ".", ".." or empty segments';
  }
  return null;
}

const workflowPathSchema = z.string().refine((s) => workflowPathProblem(s) === null, {
  error: (iss) => `invalid workflow path: ${workflowPathProblem(iss.input as string)}`,
});

const envNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'must be an environment variable name');

const gitIdentitySchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .refine(
        (s) => printable(s) && !/[<>]/.test(s),
        'must not contain control characters, "<" or ">"',
      ),
    email: z
      .string()
      .trim()
      .refine(
        (s) => printable(s) && /^[^@<>\s]+@[^@<>\s]+$/.test(s),
        'must be a plain email address without control characters, "<" or ">"',
      ),
  })
  .strict();

const expectedApiUserSchema = z
  .string()
  .trim()
  .min(1)
  .refine((s) => printable(s), 'must not contain control characters');
const releaseCiSchema = z.object({ workflowPath: workflowPathSchema }).strict();
const releaseSshSchema = z
  .object({ privateKeyFile: absolutePathSchema, knownHostsFile: absolutePathSchema })
  .strict();

/** Defaults never add repositories to the allowlist or supply repository identities/origins. */
export const releaseDefaultsSchema = z
  .object({
    apiTokenFile: absolutePathSchema.optional(),
    apiTokenEnv: envNameSchema.optional(),
    expectedApiUser: expectedApiUserSchema.optional(),
    ci: releaseCiSchema.partial().optional(),
    ssh: releaseSshSchema.partial().optional(),
    tagger: gitIdentitySchema.partial().optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.apiTokenFile !== undefined && r.apiTokenEnv !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['apiTokenFile'],
        message: 'at most one of apiTokenFile or apiTokenEnv is allowed in source defaults',
      });
    }
  });

export type ReleaseDefaults = z.infer<typeof releaseDefaultsSchema>;

const releaseRepoSchema = z
  .object({
    id: idSchema,
    source: z.string().min(1),
    repo: repoSchema,
    origin: sshOriginSchema,
    apiTokenFile: absolutePathSchema.optional(),
    apiTokenEnv: envNameSchema.optional(),
    expectedApiUser: expectedApiUserSchema,
    ci: releaseCiSchema,
    ssh: releaseSshSchema,
    tagger: gitIdentitySchema,
  })
  .strict()
  .superRefine((r, ctx) => {
    if ((r.apiTokenFile === undefined) === (r.apiTokenEnv === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['apiTokenFile'],
        message: 'exactly one of apiTokenFile or apiTokenEnv is required',
      });
    }
  });

/**
 * The `releases` key is accepted structurally even while disabled, so a stale or partial release
 * block cannot stop a planning-only deployment from starting. The full allowlist is validated
 * only when `enabled: true`.
 */
const releasesSchema = z
  .object({
    enabled: z.boolean().optional(),
    publicOrigin: z.string().optional(),
    stateDir: z.string().optional(),
    repositories: z.array(z.unknown()).optional(),
  })
  .strict();

export const enabledReleasesSchema = z
  .object({
    enabled: z.literal(true),
    publicOrigin: publicOriginSchema,
    stateDir: absolutePathSchema,
    repositories: z.array(releaseRepoSchema).min(1, 'at least one release repository is required'),
  })
  .strict();

const dependenciesSchema = z
  .object({
    native: z.boolean().optional(),
    body: z.union([z.boolean(), z.literal('strict')]).optional(),
    subIssues: z.boolean().optional(),
    keywords: z.object({ blockedBy: keywordList, blocks: keywordList }).strict().optional(),
  })
  .strict();

const orderingSchema = z
  .object({ priorityLabels: stringList, mode: z.enum(['priority', 'waves']).optional() })
  .strict();

/** Views and explicit source policies use exactly the same validation and defaults. */
const planningSchema = z
  .object({ dependencies: dependenciesSchema.optional(), ordering: orderingSchema.optional() })
  .strict();

const sourceSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).optional(),
    kind: z.enum(['github', 'gitea', 'fixture']),
    baseUrl: urlSchema.optional(),
    webUrl: urlSchema.optional(),
    tokenEnv: z.string().min(1).optional(),
    token: z.string().optional(),
    path: z.string().min(1).optional(),
    planning: planningSchema.optional(),
    // Like the top-level release allowlist, validate defaults only when releases are enabled.
    releases: z.unknown().optional(),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (s.kind === 'gitea' && s.baseUrl === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'baseUrl is required for gitea sources',
      });
    }
    if (s.kind === 'fixture' && s.path === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['path'],
        message: 'path is required for fixture sources',
      });
    }
  });

const viewSchema = z
  .object({
    id: idSchema,
    title: z.string().min(1).optional(),
    source: z.string().min(1),
    repos: z.array(repoSchema).min(1, 'at least one repo is required'),
    dependencies: dependenciesSchema.optional(),
    scope: z
      .object({ labels: stringList, excludeLabels: stringList, milestones: stringList })
      .strict()
      .optional(),
    ordering: orderingSchema.optional(),
  })
  .strict();

const basicAuthSchema = z
  .object({
    username: z.string().min(1),
    password: z.string().min(1).optional(),
    passwordEnv: z.string().min(1).optional(),
  })
  .strict();

const oidcSchema = z
  .object({
    issuer: z.string().optional(),
    clientId: z.string().optional(),
    clientSecret: z.string().optional(),
    clientSecretEnv: envNameSchema.optional(),
    redirectUri: z.string().optional(),
    allowedEmails: z.array(z.string()).optional(),
    allowedSubjects: z.array(z.string()).optional(),
    scopes: z.array(z.string()).optional(),
  })
  .strict();

const webhooksSchema = z
  .object({
    secret: z.string().optional(),
    secretEnv: z.string().min(1).optional(),
  })
  .strict();

export const rawConfigSchema = z
  .object({
    server: z
      .object({
        host: z.string().min(1).optional(),
        port: z.number().int().min(1).max(65535).optional(),
        basicAuth: basicAuthSchema.optional(),
        oidc: oidcSchema.optional(),
        publicOrigin: publicOriginSchema.optional(),
      })
      .strict()
      .optional(),
    // Not .int(): Zod 4 caps it at 2^53 - 1, and a larger whole number was always accepted here.
    cache: z
      .object({
        ttlSeconds: z.number().refine(Number.isInteger, 'expected an integer').min(0).optional(),
      })
      .strict()
      .optional(),
    refresh: z
      .object({
        sweepHours: z.number().int().min(0).max(168).optional(),
        requestsPerMinute: z.number().int().positive().optional(),
        concurrency: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    preferences: z.object({ dir: absolutePathSchema.optional() }).strict().optional(),
    ui: z
      .object({ refreshMinutes: z.number().int().min(0).max(MAX_REFRESH_MINUTES).optional() })
      .strict()
      .optional(),
    webhooks: webhooksSchema.optional(),
    releases: releasesSchema.optional(),
    sources: z.array(sourceSchema).min(1, 'at least one source is required'),
    views: z.array(viewSchema).min(1, 'at least one view is required'),
  })
  .strict();

export type RawConfig = z.infer<typeof rawConfigSchema>;
export type RawSource = z.infer<typeof sourceSchema>;
export type RawView = z.infer<typeof viewSchema>;

export type RawPlanningPolicy = z.infer<typeof planningSchema>;
