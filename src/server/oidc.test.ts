import {
  createHash,
  createHmac,
  generateKeyPairSync,
  sign,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../config/load.js';
import type { ResolvedOidc } from '../config/schema.js';
import type { ReleaseMount } from './releaseRoutes.js';
import { createScopeRuntime } from '../service/scopeRuntime.js';
import { openPreferenceRuntime, type PreferenceRuntime } from '../service/preferenceRuntime.js';
import { SweepScheduler } from '../service/sweepScheduler.js';
import {
  RELEASE_CONTRACT_VERSION,
  RELEASE_STATE_SCHEMA_VERSION,
  type ReleasePlanPayload,
} from '../core/release.js';
import { createReleaseNotes, releasePlanDigest } from '../core/releaseDigest.js';
import { ReleaseStateStore } from '../service/releaseState.js';
import { buildApp } from './app.js';

const DEMO = path.resolve(import.meta.dirname, '../../config.demo.yaml');
const ISSUER = 'https://auth.example.com';
const CLIENT_ID = 'forge-desk';
const CLIENT_SECRET = 'sec:ret/with+chars';
const REDIRECT_URI = 'https://desk.example.com/auth/oidc/callback';
const BASIC_HEADER = `Basic ${Buffer.from('operator:local-pw').toString('base64')}`;

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const rsaRotated = generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ed = generateKeyPairSync('ed25519');

function jwkOf(
  key: KeyObject,
  kid: string,
  alg?: string,
): JsonWebKey & { kid: string; alg?: string; use: string } {
  const pub = key.export({ format: 'jwk' });
  return { ...pub, kid, use: 'sig', ...(alg !== undefined ? { alg } : {}) };
}

function b64u(input: string | Buffer): string {
  return Buffer.from(input).toString('base64url');
}

function signJwt(
  payload: Record<string, unknown>,
  opts: {
    alg?: 'RS256' | 'ES256' | 'EdDSA' | 'HS256' | 'none';
    kid?: string;
    key?: KeyObject;
    headerExtra?: Record<string, unknown>;
  } = {},
): string {
  const alg = opts.alg ?? 'RS256';
  const header: Record<string, unknown> = {
    typ: 'JWT',
    alg,
    ...(opts.kid !== undefined ? { kid: opts.kid } : {}),
    ...(opts.headerExtra ?? {}),
  };
  const h = b64u(JSON.stringify(header));
  const p = b64u(JSON.stringify(payload));
  const input = `${h}.${p}`;
  if (alg === 'none') return `${input}.`;
  if (alg === 'HS256')
    return `${input}.${createHmac('sha256', CLIENT_SECRET).update(input).digest('base64url')}`;
  if (alg === 'ES256') {
    const sig = sign('sha256', Buffer.from(input), {
      key: opts.key ?? ec.privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `${input}.${sig.toString('base64url')}`;
  }
  if (alg === 'EdDSA') {
    const sig = sign(null, Buffer.from(input), opts.key ?? ed.privateKey);
    return `${input}.${sig.toString('base64url')}`;
  }
  const sig = sign('sha256', Buffer.from(input), opts.key ?? rsa.privateKey);
  return `${input}.${sig.toString('base64url')}`;
}

function oidcConfig(overrides: Partial<ResolvedOidc> = {}): ResolvedOidc {
  return {
    issuer: ISSUER,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    redirectUri: REDIRECT_URI,
    allowedEmails: ['alice@example.com'],
    allowedSubjects: ['allowed-sub'],
    scopes: ['openid', 'profile', 'email'],
    ...overrides,
  };
}

interface MockIdpState {
  issuer?: string;
  jwks: JsonWebKey[];
  userinfoEndpoint?: string | null;
  discoveryOverride?: () => Response;
  tokenOverride?: (body: URLSearchParams, headers: Headers) => Response | Promise<Response>;
  jwksOverride?: () => Response;
  userinfoOverride?: (headers: Headers) => Response | Promise<Response>;
  idTokenClaims?: (nonce: string) => Record<string, unknown>;
  idTokenSigner?: (claims: Record<string, unknown>) => string;
  seenTokenRequests: { auth: string | null; body: URLSearchParams }[];
  jwksFetchCount: number;
  discoveryFetchCount: number;
  userinfoFetchCount: number;
}

function createMockIdp(initial: Partial<MockIdpState> = {}) {
  const state: MockIdpState = {
    jwks: [jwkOf(rsa.publicKey, 'rsa-1', 'RS256')],
    seenTokenRequests: [],
    jwksFetchCount: 0,
    discoveryFetchCount: 0,
    userinfoFetchCount: 0,
    ...initial,
  };
  let lastNonce = '';
  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const baseIssuer = state.issuer ?? ISSUER;
    if (url.endsWith('/.well-known/openid-configuration')) {
      state.discoveryFetchCount += 1;
      if (state.discoveryOverride) return state.discoveryOverride();
      const userinfoEndpoint =
        state.userinfoEndpoint === undefined
          ? `${baseIssuer}/oauth/userinfo`
          : state.userinfoEndpoint;
      return Response.json({
        issuer: baseIssuer,
        authorization_endpoint: `${baseIssuer}/oauth/authorize`,
        token_endpoint: `${baseIssuer}/oauth/token`,
        jwks_uri: `${baseIssuer}/oauth/jwks`,
        ...(userinfoEndpoint !== null ? { userinfo_endpoint: userinfoEndpoint } : {}),
      });
    }
    if (url.endsWith('/oauth/jwks')) {
      state.jwksFetchCount += 1;
      if (state.jwksOverride) return state.jwksOverride();
      return Response.json({ keys: state.jwks });
    }
    if (url.endsWith('/oauth/userinfo')) {
      state.userinfoFetchCount += 1;
      if (state.userinfoOverride) return state.userinfoOverride(new Headers(init?.headers));
      return Response.json({
        sub: 'user-1',
        email: 'Alice@Example.com',
        email_verified: true,
      });
    }
    if (url.endsWith('/oauth/token')) {
      const headers = new Headers(init?.headers);
      const body = new URLSearchParams(String(init?.body ?? ''));
      state.seenTokenRequests.push({ auth: headers.get('authorization'), body });
      if (state.tokenOverride) return state.tokenOverride(body, headers);
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = state.idTokenClaims
        ? state.idTokenClaims(lastNonce)
        : {
            iss: baseIssuer,
            aud: CLIENT_ID,
            sub: 'user-1',
            email: 'Alice@Example.com',
            email_verified: true,
            nonce: lastNonce,
            iat: nowSec,
            exp: nowSec + 300,
          };
      const idToken = state.idTokenSigner
        ? state.idTokenSigner(claims)
        : signJwt(claims, { kid: 'rsa-1', key: rsa.privateKey });
      return Response.json({ id_token: idToken, token_type: 'Bearer', access_token: 'unused' });
    }
    return new Response('not found', { status: 404 });
  };
  return {
    state,
    fetch: fetchFn,
    setNonce(nonce: string) {
      lastNonce = nonce;
    },
  };
}

function cookiePair(setCookie: string | string[] | undefined, name: string): string | null {
  const list = setCookie === undefined ? [] : Array.isArray(setCookie) ? setCookie : [setCookie];
  const hit = list.find((entry) => entry.startsWith(`${name}=`));
  return hit === undefined ? null : (hit.split(';')[0] as string);
}

const tempDirs: string[] = [];
const closeCallbacks: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (closeCallbacks.length > 0) await closeCallbacks.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fd-oidc-'));
  tempDirs.push(dir);
  return dir;
}

async function setupApp(opts: {
  oidc?: ResolvedOidc | null;
  idp?: ReturnType<typeof createMockIdp>;
  withPreferences?: boolean;
  withWebhooks?: boolean;
  withReleaseStub?: boolean;
  timeoutMs?: number;
  now?: () => number;
}) {
  const prefDir = opts.withPreferences ? makeTempDir() : undefined;
  const config = loadConfig({
    path: DEMO,
    env: {
      FD_BASIC_AUTH: 'operator:local-pw',
      FD_PUBLIC_ORIGIN: 'https://desk.example.com',
      ...(prefDir !== undefined ? { FD_PREFERENCES_DIR: prefDir } : {}),
      ...(opts.withWebhooks ? { FD_WEBHOOK_SECRET: 'wh-secret' } : {}),
    },
  });
  config.server.oidc = opts.oidc === undefined ? oidcConfig() : opts.oidc;
  const scopes = createScopeRuntime(config);
  const sweeps = new SweepScheduler({
    sources: config.catalog.sources,
    jobs: scopes.jobs,
    store: scopes.store,
    sweepHours: 0,
    ttlSeconds: 300,
  });
  let preferences: PreferenceRuntime | undefined;
  if (prefDir !== undefined) {
    preferences = await openPreferenceRuntime(config);
    closeCallbacks.push(() => preferences!.close());
  }
  let approvedOperator: string | null = null;
  let planDigest = 'a'.repeat(64);
  let releases: ReleaseMount | undefined;
  if (opts.withReleaseStub) {
    const stateDir = makeTempDir();
    config.sources.push({
      id: 'gt',
      kind: 'gitea',
      baseUrl: 'https://gitea.example.com',
      webUrl: 'https://gitea.example.com',
      token: null,
      path: null,
      planning: null,
    });
    config.releases = {
      enabled: true,
      publicOrigin: 'https://desk.example.com',
      stateDir,
      repositories: [
        {
          id: 'app',
          source: 'gt',
          repo: { owner: 'acme', repo: 'app' },
          origin: 'ssh://git@gitea.example.com/acme/app.git',
          token: { kind: 'env', name: 'REL_TOKEN' },
          expectedApiUser: 'release-bot',
          ci: { workflowPath: '.gitea/workflows/ci.yml' },
          ssh: { privateKeyFile: '/tmp/key', knownHostsFile: '/tmp/kh' },
          tagger: { name: 'Bot', email: 'bot@example.com' },
        },
      ],
    };
    const store = new ReleaseStateStore({ stateDir });
    const payload: ReleasePlanPayload = {
      contractVersion: RELEASE_CONTRACT_VERSION,
      stateSchemaVersion: RELEASE_STATE_SCHEMA_VERSION,
      repository: {
        repositoryId: 'app',
        forge: 'gitea',
        baseUrl: 'https://gitea.example.com',
        owner: 'acme',
        repo: 'app',
        forgeRepositoryId: 42,
        defaultBranch: 'main',
      },
      account: {
        forge: 'gitea',
        baseUrl: 'https://gitea.example.com',
        login: 'release-bot',
        forgeUserId: 7,
      },
      tagger: { name: 'Bot', email: 'bot@example.com' },
      candidate: { commit: 'a'.repeat(40), branch: 'main' },
      baseline: { tag: null, commit: null, stableTags: [] },
      ci: {
        workflowPath: '.gitea/workflows/ci.yml',
        runId: 123,
        headCommit: 'a'.repeat(40),
        branch: 'main',
        event: 'push',
        status: 'completed',
        conclusion: 'success',
      },
      notes: createReleaseNotes('Release v1.0.1\n', 'file'),
      title: 'v1.0.1',
      tagName: 'v1.0.1',
      actions: [
        { kind: 'create-tag', tag: 'v1.0.1' },
        { kind: 'create-release', tag: 'v1.0.1' },
      ],
      warnings: [],
      tag: { state: 'absent', name: 'v1.0.1', commit: null, objectId: null, tagger: null },
      release: {
        state: 'absent',
        tag: null,
        title: null,
        notesDigest: null,
        draft: null,
        prerelease: null,
        author: null,
        assets: null,
      },
    };
    planDigest = releasePlanDigest(payload);
    store.writePlan({
      planId: 'plan-1',
      digest: planDigest,
      approvalDeadline: '2027-01-03T00:00:00.000Z',
      payload,
    });
    releases = {
      runtime: {
        publicOrigin: 'https://desk.example.com',
        stateDir,
        repositories: [
          {
            config: config.releases.repositories[0]!,
            token: 'rel-token',
          },
        ],
      },
      gate: { accepting: true },
      store,
      preparation: {} as never,
      approval: {
        async approve(request: unknown, operator: string | null) {
          approvedOperator = operator;
          return {
            jobId: 'job-1',
            kind: 'publish' as const,
            planId: (request as { planId: string }).planId,
            planDigest: (request as { digest: string }).digest,
            state: 'queued' as const,
            step: null,
            remote: { tag: 'absent' as const, release: 'absent' as const },
            errorCode: null,
          };
        },
      } as never,
    };
  }
  const app = buildApp(config, scopes.plans, {
    scopes,
    sweeps,
    ...(preferences !== undefined ? { preferences } : {}),
    ...(releases !== undefined ? { releases } : {}),
    ...(opts.idp !== undefined
      ? {
          oidc: {
            fetch: opts.idp.fetch,
            ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
            ...(opts.now !== undefined ? { now: opts.now } : {}),
          },
        }
      : {}),
  });
  closeCallbacks.push(() => app.close());
  closeCallbacks.push(() => scopes.close());
  return { app, config, planDigest, getApprovedOperator: () => approvedOperator };
}

async function startOidc(app: ReturnType<typeof buildApp>, headers: Record<string, string> = {}) {
  const loginRes = await app.inject({ method: 'GET', url: '/auth/oidc/login', headers });
  const txCookie = cookiePair(loginRes.headers['set-cookie'], 'ev_oidc_tx');
  const authUrl = loginRes.statusCode === 302 ? new URL(String(loginRes.headers.location)) : null;
  return { loginRes, txCookie, authUrl };
}

describe('OIDC SSO', () => {
  it('shows Sign in with SSO only when server.oidc is enabled', async () => {
    const off = await setupApp({ oidc: null });
    const offPage = await off.app.inject('/login');
    expect(offPage.body).not.toContain('Sign in with SSO');
    expect((await off.app.inject('/auth/oidc/login')).statusCode).toBe(401);
    expect((await off.app.inject('/auth/oidc/callback?code=x&state=y')).statusCode).toBe(401);

    const on = await setupApp({ idp: createMockIdp() });
    const onPage = await on.app.inject('/login');
    expect(onPage.body).toContain('href="/auth/oidc/login"');
    expect(onPage.body).toContain('Sign in with SSO');
    expect((await on.app.inject({ method: 'POST', url: '/auth/oidc/login' })).statusCode).toBe(401);
  });

  it('throws ConfigError if buildApp receives oidc without basicAuth', () => {
    const config = loadConfig({ path: DEMO, env: {} });
    config.server.oidc = oidcConfig();
    const scopes = createScopeRuntime(config);
    expect(() => buildApp(config, scopes.plans)).toThrow(ConfigError);
    void scopes.close();
  });

  it('completes OIDC login with PKCE S256 + client_secret_basic and grants full operator access', async () => {
    const idp = createMockIdp();
    const { app, config, planDigest, getApprovedOperator } = await setupApp({
      idp,
      withPreferences: true,
      withReleaseStub: true,
    });
    const { loginRes, txCookie, authUrl } = await startOidc(app, {
      'x-forwarded-proto': 'https',
    });
    expect(loginRes.statusCode).toBe(302);
    expect(loginRes.headers['cache-control']).toBe('no-store');
    expect(String(loginRes.headers['set-cookie'])).toContain('HttpOnly');
    expect(String(loginRes.headers['set-cookie'])).toContain('SameSite=Lax');
    expect(String(loginRes.headers['set-cookie'])).toContain('Path=/auth/oidc');
    expect(String(loginRes.headers['set-cookie'])).toContain('Secure');
    expect(authUrl!.searchParams.get('response_type')).toBe('code');
    expect(authUrl!.searchParams.get('client_id')).toBe(CLIENT_ID);
    expect(authUrl!.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(authUrl!.searchParams.get('code_challenge_method')).toBe('S256');
    const state = authUrl!.searchParams.get('state')!;
    const nonce = authUrl!.searchParams.get('nonce')!;
    const challenge = authUrl!.searchParams.get('code_challenge')!;
    idp.setNonce(nonce);

    const callbackRes = await app.inject({
      method: 'GET',
      url: `/auth/oidc/callback?code=auth-code-1&state=${encodeURIComponent(state)}`,
      headers: { cookie: txCookie!, 'x-forwarded-proto': 'https' },
    });
    expect(callbackRes.statusCode).toBe(303);
    expect(callbackRes.headers.location).toBe('/');
    expect(callbackRes.headers['cache-control']).toBe('no-store');
    const setCookies = callbackRes.headers['set-cookie'] as string[];
    expect(setCookies.some((c) => c.startsWith('ev_oidc_tx=; Max-Age=0'))).toBe(true);
    const sessionHeader = setCookies.find((c) => c.startsWith('ev_session='))!;
    expect(sessionHeader).toContain('HttpOnly');
    expect(sessionHeader).toContain('SameSite=Lax');
    expect(sessionHeader).toContain('Path=/');
    expect(sessionHeader).toContain('Secure');
    const sessionCookie = cookiePair(setCookies, 'ev_session')!;

    // Verify token exchange used RFC 6749 client_secret_basic + matching PKCE verifier.
    const tok = idp.state.seenTokenRequests[0]!;
    expect(tok.auth).toBe(
      `Basic ${Buffer.from(`${encodeURIComponent(CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`).toString('base64')}`,
    );
    const verifier = tok.body.get('code_verifier')!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge);
    expect(tok.body.get('grant_type')).toBe('authorization_code');
    expect(tok.body.get('redirect_uri')).toBe(REDIRECT_URI);

    // Planning + /api/session
    expect(
      (await app.inject({ url: '/api/views', headers: { cookie: sessionCookie } })).statusCode,
    ).toBe(200);
    const sessionRes = await app.inject({
      url: '/api/session',
      headers: { cookie: sessionCookie },
    });
    expect(sessionRes.statusCode).toBe(200);
    const { username, csrfToken } = sessionRes.json() as { username: string; csrfToken: string };
    expect(username).toBe('operator');
    expect(csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);

    // Preferences mutation works with OIDC-minted session + CSRF.
    const source = config.catalog.sources[0]!;
    const project = source.projects[0]!;
    const prefRes = await app.inject({
      method: 'POST',
      url: '/api/preferences/favorites',
      headers: {
        cookie: sessionCookie,
        host: 'desk.example.com',
        origin: 'https://desk.example.com',
        'x-csrf-token': csrfToken,
      },
      payload: { source: source.id, repo: project.repo },
    });
    expect(prefRes.statusCode).toBe(200);

    // Sweep refresh launch works.
    const sweepRes = await app.inject({
      method: 'POST',
      url: '/api/refresh',
      headers: {
        cookie: sessionCookie,
        host: 'desk.example.com',
        origin: 'https://desk.example.com',
        'x-csrf-token': csrfToken,
        'x-forge-desk-request': '1',
      },
    });
    expect(sweepRes.statusCode).toBe(200);

    // Release approval runs under config.server.basicAuth.username.
    const relRes = await app.inject({
      method: 'POST',
      url: '/api/releases/plans/plan-1/publish',
      headers: {
        cookie: sessionCookie,
        host: 'desk.example.com',
        origin: 'https://desk.example.com',
        'x-csrf-token': csrfToken,
      },
      payload: { digest: planDigest },
    });
    expect(relRes.statusCode, relRes.body).toBe(202);
    expect(getApprovedOperator()).toBe('operator');

    // Mixed credentials stay rejected with 403 mixed-credentials.
    const mixed = await app.inject({
      method: 'POST',
      url: '/api/refresh',
      headers: {
        cookie: sessionCookie,
        authorization: BASIC_HEADER,
        host: 'desk.example.com',
        origin: 'https://desk.example.com',
        'x-forge-desk-request': '1',
      },
    });
    expect(mixed.statusCode).toBe(403);
    expect(mixed.json().code).toBe('mixed-credentials');

    // Replay of consumed state/cookie is rejected.
    const replay = await app.inject({
      method: 'GET',
      url: `/auth/oidc/callback?code=auth-code-1&state=${encodeURIComponent(state)}`,
      headers: { cookie: txCookie! },
    });
    expect(replay.statusCode).toBe(401);

    // Logout clears ev_session and invalidates it server-side.
    const logoutRes = await app.inject({
      method: 'POST',
      url: '/logout',
      headers: { cookie: sessionCookie },
    });
    expect(logoutRes.statusCode).toBe(303);
    expect(String(logoutRes.headers['set-cookie'])).toContain('ev_session=; Max-Age=0');
    expect(
      (await app.inject({ url: '/api/views', headers: { cookie: sessionCookie } })).statusCode,
    ).toBe(401);
  });

  it('supports ES256, EdDSA, subject allow-list, trailing-slash issuer, and JWKS key rotation', async () => {
    const cases: {
      name: string;
      issuer: string;
      jwks: JsonWebKey[];
      claims: (nonce: string) => Record<string, unknown>;
      signer: (claims: Record<string, unknown>) => string;
    }[] = [
      {
        name: 'ES256 + subject allow-list',
        issuer: `${ISSUER}/application/o/fd/`,
        jwks: [jwkOf(ec.publicKey, 'ec-1', 'ES256')],
        claims: (nonce) => ({
          iss: `${ISSUER}/application/o/fd/`,
          aud: [CLIENT_ID],
          azp: CLIENT_ID,
          sub: 'allowed-sub',
          email: 'unlisted@example.com',
          email_verified: false,
          nonce,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
        signer: (c) => signJwt(c, { alg: 'ES256', kid: 'ec-1', key: ec.privateKey }),
      },
      {
        name: 'EdDSA',
        issuer: ISSUER,
        jwks: [jwkOf(ed.publicKey, 'ed-1', 'EdDSA')],
        claims: (nonce) => ({
          iss: ISSUER,
          aud: CLIENT_ID,
          sub: 'allowed-sub',
          nonce,
          iat: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 300,
        }),
        signer: (c) => signJwt(c, { alg: 'EdDSA', kid: 'ed-1', key: ed.privateKey }),
      },
    ];
    for (const tc of cases) {
      const idp = createMockIdp({
        issuer: tc.issuer,
        jwks: tc.jwks,
        idTokenClaims: tc.claims,
        idTokenSigner: tc.signer,
      });
      const { app } = await setupApp({ idp, oidc: oidcConfig({ issuer: tc.issuer }) });
      const { txCookie, authUrl } = await startOidc(app);
      idp.setNonce(authUrl!.searchParams.get('nonce')!);
      const res = await app.inject({
        method: 'GET',
        url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(authUrl!.searchParams.get('state')!)}`,
        headers: { cookie: txCookie! },
      });
      expect(res.statusCode, tc.name).toBe(303);
    }

    // JWKS key rotation: cache starts with old key; callback presents new kid.
    let rotated = false;
    const rotIdp = createMockIdp({
      jwks: [jwkOf(rsa.publicKey, 'old', 'RS256')],
      jwksOverride: () =>
        Response.json({
          keys: rotated
            ? [jwkOf(rsaRotated.publicKey, 'new', 'RS256')]
            : [jwkOf(rsa.publicKey, 'old', 'RS256')],
        }),
      idTokenSigner: (c) => signJwt(c, { kid: 'new', key: rsaRotated.privateKey }),
    });
    let clock = Date.now();
    const rot = await setupApp({ idp: rotIdp, now: () => clock });
    const first = await startOidc(rot.app);
    rotIdp.setNonce(first.authUrl!.searchParams.get('nonce')!);
    expect(
      (
        await rot.app.inject({
          method: 'GET',
          url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(first.authUrl!.searchParams.get('state')!)}`,
          headers: { cookie: first.txCookie! },
        })
      ).statusCode,
    ).toBe(401);
    rotated = true;
    clock += 31_000;
    const second = await startOidc(rot.app);
    rotIdp.setNonce(second.authUrl!.searchParams.get('nonce')!);
    expect(
      (
        await rot.app.inject({
          method: 'GET',
          url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(second.authUrl!.searchParams.get('state')!)}`,
          headers: { cookie: second.txCookie! },
        })
      ).statusCode,
    ).toBe(303);
    expect(rotIdp.state.jwksFetchCount).toBeGreaterThanOrEqual(2);
  });

  it('rejects bad state, nonce, tokens, claims, allow-list mismatches, and spoofed proxy headers', async () => {
    const idp = createMockIdp();
    const { app } = await setupApp({ idp, withPreferences: true });

    // Forwarded identity headers alone never grant access.
    for (const url of ['/api/views', '/api/preferences', '/api/session']) {
      const spoofed = await app.inject({
        url,
        headers: { 'remote-user': 'operator', 'remote-email': 'alice@example.com' },
      });
      expect(spoofed.statusCode, url).toBe(401);
    }

    // Missing cookie, wrong state, provider error (no HTML injection).
    expect((await app.inject('/auth/oidc/callback?code=c&state=s')).statusCode).toBe(401);
    const badState = await startOidc(app);
    expect(
      (
        await app.inject({
          url: '/auth/oidc/callback?code=c&state=wrong',
          headers: { cookie: badState.txCookie! },
        })
      ).statusCode,
    ).toBe(401);
    const errCb = await startOidc(app);
    const errRes = await app.inject({
      url: '/auth/oidc/callback?error=%3Cscript%3Ealert(1)%3C/script%3E&state=x',
      headers: { cookie: errCb.txCookie! },
    });
    expect(errRes.statusCode).toBe(401);
    expect(errRes.body).not.toContain('<script>alert(1)</script>');

    const nowSec = Math.floor(Date.now() / 1000);
    const base = (nonce: string) => ({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: 'user-1',
      email: 'alice@example.com',
      email_verified: true,
      nonce,
      iat: nowSec,
      exp: nowSec + 300,
    });
    const rejects: {
      name: string;
      claims: (n: string) => Record<string, unknown>;
      signer?: (c: Record<string, unknown>) => string;
    }[] = [
      { name: 'bad nonce', claims: () => base('wrong-nonce') },
      {
        name: 'bad signature',
        claims: base,
        signer: (c) => signJwt(c, { kid: 'rsa-1', key: rsaRotated.privateKey }),
      },
      { name: 'alg none', claims: base, signer: (c) => signJwt(c, { alg: 'none' }) },
      { name: 'HS256 downgrade', claims: base, signer: (c) => signJwt(c, { alg: 'HS256' }) },
      {
        name: 'crit header',
        claims: base,
        signer: (c) => signJwt(c, { kid: 'rsa-1', headerExtra: { crit: ['exp'] } }),
      },
      { name: 'wrong iss', claims: (n) => ({ ...base(n), iss: 'https://evil.example.com' }) },
      { name: 'wrong aud', claims: (n) => ({ ...base(n), aud: 'other-client' }) },
      {
        name: 'multi-aud untrusted extra audience',
        claims: (n) => ({ ...base(n), aud: [CLIENT_ID, 'other'], azp: CLIENT_ID }),
      },
      {
        name: 'multi-aud wrong azp',
        claims: (n) => ({ ...base(n), aud: [CLIENT_ID, 'other'], azp: 'other' }),
      },
      {
        name: 'missing iat',
        claims: (n) => {
          const c = base(n);
          delete (c as { iat?: number }).iat;
          return c;
        },
      },
      { name: 'non-numeric iat', claims: (n) => ({ ...base(n), iat: String(nowSec) }) },
      { name: 'expired', claims: (n) => ({ ...base(n), iat: nowSec - 600, exp: nowSec - 120 }) },
      { name: 'future nbf', claims: (n) => ({ ...base(n), nbf: nowSec + 600 }) },
      { name: 'missing sub', claims: (n) => ({ ...base(n), sub: '' }) },
      { name: 'disallowed email', claims: (n) => ({ ...base(n), email: 'mallory@example.com' }) },
      { name: 'padded email', claims: (n) => ({ ...base(n), email: ' alice@example.com ' }) },
      { name: 'unverified email', claims: (n) => ({ ...base(n), email_verified: false }) },
      { name: 'string email_verified', claims: (n) => ({ ...base(n), email_verified: 'true' }) },
    ];
    for (const tc of rejects) {
      idp.state.idTokenClaims = tc.claims;
      idp.state.idTokenSigner = tc.signer;
      const { txCookie, authUrl } = await startOidc(app);
      idp.setNonce(authUrl!.searchParams.get('nonce')!);
      const res = await app.inject({
        url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(authUrl!.searchParams.get('state')!)}`,
        headers: { cookie: txCookie! },
      });
      expect(res.statusCode, tc.name).toBe(401);
      expect(res.headers['set-cookie']).not.toEqual(expect.stringContaining('ev_session='));
    }
  });

  it('fails cleanly on discovery/token/JWKS outages while password login, Basic Auth, healthz, and webhooks keep working', async () => {
    const idp = createMockIdp({
      discoveryOverride: () => new Response('down', { status: 500 }),
    });
    const { app } = await setupApp({ idp, withWebhooks: true });

    const failLogin = await app.inject('/auth/oidc/login');
    expect(failLogin.statusCode).toBe(502);
    expect(failLogin.body).toContain('temporarily unavailable');
    expect(failLogin.body).toContain('<form method="post" action="/login">');

    // Fallbacks keep working.
    expect((await app.inject('/healthz')).statusCode).toBe(200);
    expect(
      (await app.inject({ url: '/api/views', headers: { authorization: BASIC_HEADER } }))
        .statusCode,
    ).toBe(200);
    const pwLogin = await app.inject({
      method: 'POST',
      url: '/login',
      payload: 'username=operator&password=local-pw',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    expect(pwLogin.statusCode).toBe(303);
    const whBody = JSON.stringify({ repository: { full_name: 'acme/app' } });
    const whSig = `sha256=${createHmac('sha256', 'wh-secret').update(whBody).digest('hex')}`;
    const whRes = await app.inject({
      method: 'POST',
      url: '/api/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-hub-signature-256': whSig,
      },
      payload: whBody,
    });
    expect(whRes.statusCode).toBe(202);

    // Discovery failure was not cached: recovery succeeds immediately, then token error returns 502.
    idp.state.discoveryOverride = undefined;
    idp.state.tokenOverride = () => new Response('bad gateway', { status: 502 });
    const recovered = await startOidc(app);
    expect(recovered.loginRes.statusCode).toBe(302);
    const tokFail = await app.inject({
      url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(recovered.authUrl!.searchParams.get('state')!)}`,
      headers: { cookie: recovered.txCookie! },
    });
    expect(tokFail.statusCode).toBe(502);
    expect(tokFail.body).toContain('temporarily unavailable');
    expect(tokFail.body).toContain('<form method="post" action="/login">');

    // JWKS outage returns clean 502.
    const jwksIdp = createMockIdp({
      jwksOverride: () => new Response('jwks down', { status: 500 }),
    });
    const jwksFailApp = await setupApp({ idp: jwksIdp });
    const jwksStart = await startOidc(jwksFailApp.app);
    jwksIdp.setNonce(jwksStart.authUrl!.searchParams.get('nonce')!);
    const jwksFail = await jwksFailApp.app.inject({
      url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(jwksStart.authUrl!.searchParams.get('state')!)}`,
      headers: { cookie: jwksStart.txCookie! },
    });
    expect(jwksFail.statusCode).toBe(502);
    expect(jwksFail.body).toContain('<form method="post" action="/login">');

    // Standalone disallowed subject (allowedEmails empty) is rejected.
    const subOnlyIdp = createMockIdp({
      idTokenClaims: (nonce) => ({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'other-sub',
        email: 'alice@example.com',
        email_verified: true,
        nonce,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    });
    const subOnlyApp = await setupApp({
      idp: subOnlyIdp,
      oidc: oidcConfig({ allowedEmails: [], allowedSubjects: ['allowed-sub'] }),
    });
    const subStart = await startOidc(subOnlyApp.app);
    subOnlyIdp.setNonce(subStart.authUrl!.searchParams.get('nonce')!);
    const subRes = await subOnlyApp.app.inject({
      url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(subStart.authUrl!.searchParams.get('state')!)}`,
      headers: { cookie: subStart.txCookie! },
    });
    expect(subRes.statusCode).toBe(401);

    // Exact subject match does not trim configured subject whitespace.
    const paddedSubIdp = createMockIdp({
      idTokenClaims: (nonce) => ({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'sub-1',
        nonce,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    });
    const paddedSubApp = await setupApp({
      idp: paddedSubIdp,
      oidc: oidcConfig({ allowedEmails: [], allowedSubjects: [' sub-1 '] }),
    });
    const paddedStart = await startOidc(paddedSubApp.app);
    paddedSubIdp.setNonce(paddedStart.authUrl!.searchParams.get('nonce')!);
    expect(
      (
        await paddedSubApp.app.inject({
          url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(paddedStart.authUrl!.searchParams.get('state')!)}`,
          headers: { cookie: paddedStart.txCookie! },
        })
      ).statusCode,
    ).toBe(401);

    // UserInfo email fallback (e.g. Authelia default) and strict sub/verification checks.
    const infoIdp = createMockIdp({
      idTokenClaims: (nonce) => ({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'user-1',
        nonce,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
      userinfoOverride: (headers) => {
        expect(headers.get('authorization')).toBe('Bearer unused');
        return Response.json({ sub: 'user-1', email: 'Alice@Example.com', email_verified: true });
      },
    });
    const infoApp = await setupApp({
      idp: infoIdp,
      oidc: oidcConfig({ allowedSubjects: [] }),
    });
    const infoOk = await startOidc(infoApp.app);
    infoIdp.setNonce(infoOk.authUrl!.searchParams.get('nonce')!);
    expect(
      (
        await infoApp.app.inject({
          url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(infoOk.authUrl!.searchParams.get('state')!)}`,
          headers: { cookie: infoOk.txCookie! },
        })
      ).statusCode,
    ).toBe(303);
    expect(infoIdp.state.userinfoFetchCount).toBe(1);

    for (const [label, userinfoOverride, expectedStatus] of [
      [
        'sub mismatch',
        () => Response.json({ sub: 'other', email: 'alice@example.com', email_verified: true }),
        401,
      ],
      [
        'missing sub',
        () => Response.json({ email: 'alice@example.com', email_verified: true }),
        401,
      ],
      [
        'unverified',
        () => Response.json({ sub: 'user-1', email: 'alice@example.com', email_verified: false }),
        401,
      ],
      [
        'padded email',
        () => Response.json({ sub: 'user-1', email: ' alice@example.com ', email_verified: true }),
        401,
      ],
      ['outage', () => new Response('down', { status: 500 }), 502],
    ] as const) {
      infoIdp.state.userinfoOverride = userinfoOverride;
      const attempt = await startOidc(infoApp.app);
      infoIdp.setNonce(attempt.authUrl!.searchParams.get('nonce')!);
      const res = await infoApp.app.inject({
        url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(attempt.authUrl!.searchParams.get('state')!)}`,
        headers: { cookie: attempt.txCookie! },
      });
      expect(res.statusCode, label).toBe(expectedStatus);
    }

    // Explicit unverified email in ID token is not bypassed via UserInfo.
    const unverifiedCountBefore = infoIdp.state.userinfoFetchCount;
    infoIdp.state.userinfoOverride = () =>
      Response.json({ sub: 'user-1', email: 'alice@example.com', email_verified: true });
    infoIdp.state.idTokenClaims = (nonce) => ({
      iss: ISSUER,
      aud: CLIENT_ID,
      sub: 'user-1',
      email: 'alice@example.com',
      email_verified: false,
      nonce,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const noBypass = await startOidc(infoApp.app);
    infoIdp.setNonce(noBypass.authUrl!.searchParams.get('nonce')!);
    expect(
      (
        await infoApp.app.inject({
          url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(noBypass.authUrl!.searchParams.get('state')!)}`,
          headers: { cookie: noBypass.txCookie! },
        })
      ).statusCode,
    ).toBe(401);
    expect(infoIdp.state.userinfoFetchCount).toBe(unverifiedCountBefore);

    // Secure transaction cookie: required for HTTPS redirectUri (including uppercase scheme)
    // even without X-Forwarded-Proto, omitted for loopback HTTP without X-Forwarded-Proto.
    const httpsNoHeader = await startOidc(infoApp.app);
    expect(String(httpsNoHeader.loginRes.headers['set-cookie'])).toContain('; Secure');
    const upperIdp = createMockIdp({
      idTokenClaims: (nonce) => ({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'user-1',
        email: 'alice@example.com',
        email_verified: true,
        nonce,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    });
    const upperApp = await setupApp({
      idp: upperIdp,
      oidc: oidcConfig({ redirectUri: 'HTTPS://desk.example.com/auth/oidc/callback' }),
    });
    const upperStart = await startOidc(upperApp.app);
    expect(String(upperStart.loginRes.headers['set-cookie'])).toContain('; Secure');
    upperIdp.setNonce(upperStart.authUrl!.searchParams.get('nonce')!);
    const upperCb = await upperApp.app.inject({
      url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(upperStart.authUrl!.searchParams.get('state')!)}`,
      headers: { cookie: upperStart.txCookie! },
    });
    expect(upperCb.statusCode).toBe(303);
    for (const setCookie of upperCb.headers['set-cookie'] as string[]) {
      expect(setCookie).toContain('; Secure');
    }

    // Token type must be Bearer (case-insensitive) before sending access_token to UserInfo.
    const tokenTypeIdp = createMockIdp({
      idTokenClaims: (nonce) => ({
        iss: ISSUER,
        aud: CLIENT_ID,
        sub: 'user-1',
        nonce,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      }),
    });
    const tokenTypeApp = await setupApp({
      idp: tokenTypeIdp,
      oidc: oidcConfig({ allowedSubjects: [] }),
    });
    for (const [label, extra, expectedStatus, expectedInfoReads] of [
      ['missing token_type', {}, 401, 0],
      ['unsupported token_type', { token_type: 'DPoP' }, 401, 0],
      ['lowercase bearer', { token_type: 'bearer' }, 303, 1],
    ] as const) {
      tokenTypeIdp.state.userinfoFetchCount = 0;
      let issuedNonce = '';
      tokenTypeIdp.state.tokenOverride = () => {
        const idToken = signJwt(
          {
            iss: ISSUER,
            aud: CLIENT_ID,
            sub: 'user-1',
            nonce: issuedNonce,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
          },
          { kid: 'rsa-1', key: rsa.privateKey },
        );
        return Response.json({ id_token: idToken, access_token: 'unused', ...extra });
      };
      const attempt = await startOidc(tokenTypeApp.app);
      issuedNonce = attempt.authUrl!.searchParams.get('nonce')!;
      const res = await tokenTypeApp.app.inject({
        url: `/auth/oidc/callback?code=c&state=${encodeURIComponent(attempt.authUrl!.searchParams.get('state')!)}`,
        headers: { cookie: attempt.txCookie! },
      });
      expect(res.statusCode, label).toBe(expectedStatus);
      expect(tokenTypeIdp.state.userinfoFetchCount, label).toBe(expectedInfoReads);
    }

    const localIdp = createMockIdp({ issuer: 'http://127.0.0.1:9000' });
    const localApp = await setupApp({
      idp: localIdp,
      oidc: oidcConfig({
        issuer: 'http://127.0.0.1:9000',
        redirectUri: 'http://127.0.0.1:8080/auth/oidc/callback',
      }),
    });
    const localStart = await startOidc(localApp.app);
    expect(String(localStart.loginRes.headers['set-cookie'])).not.toContain('Secure');

    // Issuer mismatch in discovery fails closed.
    const mismatchIdp = createMockIdp({
      discoveryOverride: () =>
        Response.json({
          issuer: 'https://other.example.com',
          authorization_endpoint: `${ISSUER}/oauth/authorize`,
          token_endpoint: `${ISSUER}/oauth/token`,
          jwks_uri: `${ISSUER}/oauth/jwks`,
        }),
    });
    const mismatch = await setupApp({ idp: mismatchIdp });
    expect((await mismatch.app.inject('/auth/oidc/login')).statusCode).toBe(502);

    // Timeout returns clean 502.
    const slowIdp = createMockIdp({
      discoveryOverride: () => new Response('{}', { status: 200 }),
    });
    const slowFetch: typeof globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        );
      });
    const slow = await setupApp({ idp: { ...slowIdp, fetch: slowFetch }, timeoutMs: 25 });
    expect((await slow.app.inject('/auth/oidc/login')).statusCode).toBe(502);
  });
});
