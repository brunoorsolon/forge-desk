import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from 'node:crypto';
import { isLoopbackHost, type ResolvedOidc } from '../config/schema.js';
import { safeEqual } from './auth.js';

/** Short-lived cookie binding an OIDC authorization transaction to the browser. */
export const OIDC_TX_COOKIE = 'ev_oidc_tx';
export const OIDC_TX_PATH = '/auth/oidc';
export const OIDC_TX_TTL_SECONDS = 10 * 60;

const DEFAULT_TIMEOUT_MS = 10_000;
const DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000;
const CLOCK_SKEW_SECONDS = 60;
const MAX_TRANSACTIONS = 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const TX_ID_RE = /^[A-Za-z0-9_-]{32,128}$/;

export interface OidcClientOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  now?: () => number;
}

export interface OidcIdentity {
  sub: string;
  email: string | null;
}

export interface OidcDiscovery {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
}

interface PendingTransaction {
  state: string;
  nonce: string;
  codeVerifier: string;
  expires: number;
}

interface StoredJwk {
  kid?: string;
  alg?: string;
  use?: string;
  kty: string;
  crv?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
}

export class OidcError extends Error {
  constructor(
    public readonly status: 401 | 502,
    message: string,
  ) {
    super(message);
    this.name = 'OidcError';
  }
}

export function oidcTxCookie(value: string, maxAge: number, secure: boolean): string {
  return `${OIDC_TX_COOKIE}=${value}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax; Path=${OIDC_TX_PATH}${secure ? '; Secure' : ''}`;
}

function readTxCookie(cookieHeader: string | undefined): string | null {
  const match = /(?:^|;\s*)ev_oidc_tx=([A-Za-z0-9_-]+)/.exec(cookieHeader ?? '');
  if (match === null) return null;
  const value = match[1] as string;
  return TX_ID_RE.test(value) ? value : null;
}

/** RFC 6749 section 2.3.1 application/x-www-form-urlencoded encoding for client_secret_basic. */
function formUrlEncode(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%20/g, '+');
}

function validateEndpointUrl(raw: unknown, allowLoopbackHttp: boolean): string | null {
  if (typeof raw !== 'string' || raw === '' || /[\s\x00-\x1f\x7f]/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return raw;
  if (url.protocol === 'http:' && allowLoopbackHttp && isLoopbackHost(url.hostname)) return raw;
  return null;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  if (!BASE64URL_RE.test(segment)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function readLimitedText(response: Response, limit: number): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new OidcError(502, 'OIDC provider response exceeded size limit');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

type SupportedAlg = 'RS256' | 'RS384' | 'RS512' | 'ES256' | 'ES384' | 'ES512' | 'EdDSA';

const ALG_SPECS: Record<
  SupportedAlg,
  { kty: string; crv?: string; hash: string | null; ieeeSigBytes?: number }
> = {
  RS256: { kty: 'RSA', hash: 'sha256' },
  RS384: { kty: 'RSA', hash: 'sha384' },
  RS512: { kty: 'RSA', hash: 'sha512' },
  ES256: { kty: 'EC', crv: 'P-256', hash: 'sha256', ieeeSigBytes: 64 },
  ES384: { kty: 'EC', crv: 'P-384', hash: 'sha384', ieeeSigBytes: 96 },
  ES512: { kty: 'EC', crv: 'P-521', hash: 'sha512', ieeeSigBytes: 132 },
  EdDSA: { kty: 'OKP', crv: 'Ed25519', hash: null },
};

function parseJwk(raw: unknown): StoredJwk | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.kty !== 'string') return null;
  const jwk: StoredJwk = { kty: obj.kty };
  if (typeof obj.kid === 'string') jwk.kid = obj.kid;
  if (typeof obj.alg === 'string') jwk.alg = obj.alg;
  if (typeof obj.use === 'string') jwk.use = obj.use;
  if (typeof obj.crv === 'string') jwk.crv = obj.crv;
  if (typeof obj.n === 'string') jwk.n = obj.n;
  if (typeof obj.e === 'string') jwk.e = obj.e;
  if (typeof obj.x === 'string') jwk.x = obj.x;
  if (typeof obj.y === 'string') jwk.y = obj.y;
  return jwk;
}

function publicJwkOf(jwk: StoredJwk): JsonWebKey {
  if (jwk.kty === 'RSA') return { kty: 'RSA', n: jwk.n, e: jwk.e };
  if (jwk.kty === 'EC') return { kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y };
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
}

function isSingleNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

function verifySignatureWithKey(
  alg: SupportedAlg,
  signingInput: Buffer,
  signature: Buffer,
  jwk: StoredJwk,
): boolean {
  const spec = ALG_SPECS[alg];
  if (jwk.use !== undefined && jwk.use !== 'sig') return false;
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (jwk.kty !== spec.kty) return false;
  if (spec.crv !== undefined && jwk.crv !== spec.crv) return false;
  if (spec.ieeeSigBytes !== undefined && signature.length !== spec.ieeeSigBytes) return false;
  try {
    const publicKey = createPublicKey({ key: publicJwkOf(jwk), format: 'jwk' });
    if (spec.hash === null) {
      return verify(null, signingInput, publicKey, signature);
    }
    if (spec.ieeeSigBytes !== undefined) {
      return verify(
        spec.hash,
        signingInput,
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        signature,
      );
    }
    return verify(spec.hash, signingInput, publicKey, signature);
  } catch {
    return false;
  }
}

export interface OidcClient {
  beginLogin(): Promise<{ txId: string; authorizationUrl: string }>;
  completeLogin(input: {
    txCookie: string | undefined;
    query: Record<string, unknown>;
  }): Promise<OidcIdentity>;
}

export function createOidcClient(config: ResolvedOidc, opts: OidcClientOptions = {}): OidcClient {
  const fetchImpl = opts.fetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = opts.now ?? (() => Date.now());
  const allowLoopbackHttp = (() => {
    const url = new URL(config.issuer);
    return url.protocol === 'http:' && isLoopbackHost(url.hostname);
  })();

  const transactions = new Map<string, PendingTransaction>();
  let discoveryCache: { value: OidcDiscovery; expires: number } | null = null;
  let jwksCache: { keys: StoredJwk[]; expires: number; fetchedAt: number } | null = null;

  async function fetchJson(url: string, init: RequestInit, label: string): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new OidcError(502, `OIDC ${label} request failed`);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new OidcError(502, `OIDC ${label} returned HTTP ${response.status}`);
    }
    const text = await readLimitedText(response, MAX_RESPONSE_BYTES);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new OidcError(502, `OIDC ${label} returned invalid JSON`);
    }
  }

  async function getDiscovery(): Promise<OidcDiscovery> {
    const current = now();
    if (discoveryCache !== null && discoveryCache.expires > current) return discoveryCache.value;
    const base = config.issuer.endsWith('/') ? config.issuer : `${config.issuer}/`;
    const body = await fetchJson(
      `${base}.well-known/openid-configuration`,
      { method: 'GET', headers: { accept: 'application/json' } },
      'discovery',
    );
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new OidcError(502, 'OIDC discovery document must be a JSON object');
    }
    const doc = body as Record<string, unknown>;
    if (doc.issuer !== config.issuer) {
      throw new OidcError(502, 'OIDC discovery issuer does not match configured issuer');
    }
    const authorizationEndpoint = validateEndpointUrl(
      doc.authorization_endpoint,
      allowLoopbackHttp,
    );
    const tokenEndpoint = validateEndpointUrl(doc.token_endpoint, allowLoopbackHttp);
    const jwksUri = validateEndpointUrl(doc.jwks_uri, allowLoopbackHttp);
    const userinfoEndpoint =
      doc.userinfo_endpoint === undefined
        ? null
        : validateEndpointUrl(doc.userinfo_endpoint, allowLoopbackHttp);
    if (
      authorizationEndpoint === null ||
      tokenEndpoint === null ||
      jwksUri === null ||
      (doc.userinfo_endpoint !== undefined && userinfoEndpoint === null)
    ) {
      throw new OidcError(502, 'OIDC discovery document is missing valid endpoints');
    }
    const value: OidcDiscovery = {
      issuer: config.issuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      userinfoEndpoint,
    };
    discoveryCache = { value, expires: current + DISCOVERY_CACHE_TTL_MS };
    return value;
  }

  async function getJwks(jwksUri: string, forceRefresh = false): Promise<StoredJwk[]> {
    const current = now();
    if (jwksCache !== null) {
      if (!forceRefresh && jwksCache.expires > current) return jwksCache.keys;
      if (forceRefresh && current - jwksCache.fetchedAt < JWKS_REFRESH_COOLDOWN_MS) {
        return jwksCache.keys;
      }
    }
    const body = await fetchJson(
      jwksUri,
      { method: 'GET', headers: { accept: 'application/json' } },
      'JWKS',
    );
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !Array.isArray((body as Record<string, unknown>).keys)
    ) {
      throw new OidcError(502, 'OIDC JWKS response must contain a keys array');
    }
    const keys = ((body as Record<string, unknown>).keys as unknown[])
      .map(parseJwk)
      .filter((k): k is StoredJwk => k !== null);
    if (keys.length === 0) throw new OidcError(502, 'OIDC JWKS response contains no usable keys');
    jwksCache = { keys, expires: current + JWKS_CACHE_TTL_MS, fetchedAt: current };
    return keys;
  }

  async function exchangeCode(
    tokenEndpoint: string,
    code: string,
    codeVerifier: string,
  ): Promise<{ idToken: string; accessToken: string | null }> {
    const credentials = Buffer.from(
      `${formUrlEncode(config.clientId)}:${formUrlEncode(config.clientSecret)}`,
      'utf8',
    ).toString('base64');
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: config.redirectUri,
      code_verifier: codeVerifier,
    });
    const body = await fetchJson(
      tokenEndpoint,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${credentials}`,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: params.toString(),
      },
      'token',
    );
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      !isSingleNonEmptyString((body as Record<string, unknown>).id_token)
    ) {
      throw new OidcError(502, 'OIDC token response did not include an id_token');
    }
    const obj = body as Record<string, unknown>;
    const tokenType = typeof obj.token_type === 'string' ? obj.token_type.toLowerCase() : null;
    return {
      idToken: obj.id_token as string,
      accessToken:
        tokenType === 'bearer' && isSingleNonEmptyString(obj.access_token)
          ? obj.access_token
          : null,
    };
  }

  async function fetchUserInfo(
    userinfoEndpoint: string,
    accessToken: string,
    expectedSub: string,
  ): Promise<{ email: string | null; emailVerified: boolean }> {
    const body = await fetchJson(
      userinfoEndpoint,
      {
        method: 'GET',
        headers: {
          authorization: `Bearer ${accessToken}`,
          accept: 'application/json',
        },
      },
      'UserInfo',
    );
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new OidcError(502, 'OIDC UserInfo response must be a JSON object');
    }
    const info = body as Record<string, unknown>;
    if (info.sub !== expectedSub) {
      throw new OidcError(401, 'OIDC UserInfo subject mismatch');
    }
    const email = isSingleNonEmptyString(info.email) ? info.email.toLowerCase() : null;
    return { email, emailVerified: info.email_verified === true };
  }

  async function verifyIdToken(
    idToken: string,
    discovery: OidcDiscovery,
    expectedNonce: string,
    accessToken: string | null,
  ): Promise<OidcIdentity> {
    const { jwksUri } = discovery;
    const parts = idToken.split('.');
    if (parts.length !== 3 || parts.some((p) => p === '' || !BASE64URL_RE.test(p))) {
      throw new OidcError(401, 'OIDC ID token is malformed');
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson(headerB64);
    const claims = decodeBase64UrlJson(payloadB64);
    if (header === null || claims === null) {
      throw new OidcError(401, 'OIDC ID token contains invalid JSON');
    }
    if (header.crit !== undefined) {
      throw new OidcError(401, 'OIDC ID token uses unsupported critical headers');
    }
    const algRaw = header.alg;
    if (typeof algRaw !== 'string' || !Object.hasOwn(ALG_SPECS, algRaw)) {
      throw new OidcError(401, 'OIDC ID token uses an unsupported signature algorithm');
    }
    const alg = algRaw as SupportedAlg;
    const kid = header.kid;
    if (kid !== undefined && typeof kid !== 'string') {
      throw new OidcError(401, 'OIDC ID token kid header is invalid');
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, 'ascii');
    const signature = Buffer.from(sigB64, 'base64url');
    const matchKeys = (keys: StoredJwk[]): StoredJwk[] =>
      kid !== undefined ? keys.filter((k) => k.kid === kid) : keys;

    let keys = await getJwks(jwksUri, false);
    let candidates = matchKeys(keys);
    let verified = candidates.some((jwk) =>
      verifySignatureWithKey(alg, signingInput, signature, jwk),
    );
    if (!verified) {
      keys = await getJwks(jwksUri, true);
      candidates = matchKeys(keys);
      verified = candidates.some((jwk) =>
        verifySignatureWithKey(alg, signingInput, signature, jwk),
      );
    }
    if (!verified) {
      throw new OidcError(401, 'OIDC ID token signature verification failed');
    }

    // Claims validation (OIDC Core 1.0 section 3.1.3.7).
    if (claims.iss !== config.issuer) {
      throw new OidcError(401, 'OIDC ID token issuer mismatch');
    }
    const aud = claims.aud;
    const audValid =
      aud === config.clientId ||
      (Array.isArray(aud) && aud.length === 1 && aud[0] === config.clientId);
    if (!audValid) {
      throw new OidcError(401, 'OIDC ID token audience mismatch');
    }
    if (claims.azp !== undefined && claims.azp !== config.clientId) {
      throw new OidcError(401, 'OIDC ID token authorized party mismatch');
    }

    const nowSeconds = now() / 1000;
    if (
      typeof claims.exp !== 'number' ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS
    ) {
      throw new OidcError(401, 'OIDC ID token has expired');
    }
    if (
      typeof claims.iat !== 'number' ||
      !Number.isFinite(claims.iat) ||
      claims.iat > nowSeconds + CLOCK_SKEW_SECONDS
    ) {
      throw new OidcError(401, 'OIDC ID token issued-at claim is invalid');
    }
    if (claims.exp <= claims.iat) {
      throw new OidcError(401, 'OIDC ID token expiry precedes issued-at');
    }
    if (
      claims.nbf !== undefined &&
      (typeof claims.nbf !== 'number' ||
        !Number.isFinite(claims.nbf) ||
        claims.nbf > nowSeconds + CLOCK_SKEW_SECONDS)
    ) {
      throw new OidcError(401, 'OIDC ID token is not yet valid');
    }
    if (!isSingleNonEmptyString(claims.sub)) {
      throw new OidcError(401, 'OIDC ID token is missing sub');
    }
    if (typeof claims.nonce !== 'string' || !safeEqual(claims.nonce, expectedNonce)) {
      throw new OidcError(401, 'OIDC ID token nonce mismatch');
    }

    const sub = claims.sub;
    let email = isSingleNonEmptyString(claims.email) ? claims.email.toLowerCase() : null;
    let emailVerified = claims.email_verified === true;
    const subjectAllowed = config.allowedSubjects.includes(sub);
    let emailAllowed = emailVerified && email !== null && config.allowedEmails.includes(email);
    if (
      !subjectAllowed &&
      !emailAllowed &&
      config.allowedEmails.length > 0 &&
      claims.email === undefined &&
      discovery.userinfoEndpoint !== null &&
      accessToken !== null
    ) {
      const info = await fetchUserInfo(discovery.userinfoEndpoint, accessToken, sub);
      email = info.email;
      emailVerified = info.emailVerified;
      emailAllowed = emailVerified && email !== null && config.allowedEmails.includes(email);
    }
    if (!subjectAllowed && !emailAllowed) {
      throw new OidcError(401, 'OIDC account is not authorized');
    }
    return { sub, email };
  }

  return {
    async beginLogin() {
      const discovery = await getDiscovery();
      const current = now();
      for (const [id, entry] of transactions) {
        if (entry.expires <= current) transactions.delete(id);
      }
      while (transactions.size >= MAX_TRANSACTIONS) {
        const oldest = transactions.keys().next().value;
        if (oldest === undefined) break;
        transactions.delete(oldest);
      }
      const txId = randomBytes(32).toString('base64url');
      const state = randomBytes(32).toString('base64url');
      const nonce = randomBytes(32).toString('base64url');
      const codeVerifier = randomBytes(32).toString('base64url');
      const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
      transactions.set(txId, {
        state,
        nonce,
        codeVerifier,
        expires: current + OIDC_TX_TTL_SECONDS * 1000,
      });

      const authUrl = new URL(discovery.authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', config.clientId);
      authUrl.searchParams.set('redirect_uri', config.redirectUri);
      authUrl.searchParams.set('scope', config.scopes.join(' '));
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('nonce', nonce);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      return { txId, authorizationUrl: authUrl.toString() };
    },

    async completeLogin({ txCookie, query }) {
      const txId = readTxCookie(txCookie);
      if (txId === null) throw new OidcError(401, 'Missing OIDC transaction cookie');
      const tx = transactions.get(txId);
      // Single-use: consume immediately before any check or await to prevent replay.
      transactions.delete(txId);
      if (tx === undefined || tx.expires <= now()) {
        throw new OidcError(401, 'OIDC login session expired or invalid');
      }
      if (query.error !== undefined) {
        throw new OidcError(401, 'OIDC sign-in was rejected by the provider');
      }
      const code = query.code;
      const state = query.state;
      if (!isSingleNonEmptyString(code) || !isSingleNonEmptyString(state)) {
        throw new OidcError(401, 'OIDC callback is missing code or state');
      }
      if (!safeEqual(state, tx.state)) {
        throw new OidcError(401, 'OIDC state mismatch');
      }
      const discovery = await getDiscovery();
      const { idToken, accessToken } = await exchangeCode(
        discovery.tokenEndpoint,
        code,
        tx.codeVerifier,
      );
      return verifyIdToken(idToken, discovery, tx.nonce, accessToken);
    },
  };
}
