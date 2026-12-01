import { createHmac, timingSafeEqual } from "node:crypto";
import { safeOutboundFetch } from "./safeOutboundUrl";

export interface JwtVerifyConfig {
  hs256Secret?: string | null;
  jwksUrl?: string | null;
  issuer?: string | null;
  audience?: string | null;
  jwksKeysOverride?: JsonWebKey[];
}

export interface VerifiedJwt {
  sub: string | null;
  claims: Record<string, unknown>;
}

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface JwkWithKid extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

interface JwksCacheEntry {
  keys: JwkWithKid[];
  fetchedAt: number;
}

const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_REFRESH_COOLDOWN_MS = 30 * 1000;
const jwksCache = new Map<string, JwksCacheEntry>();

function decodeBase64UrlToBuffer(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) {
    throw new Error("Invalid base64url encoding in JWT");
  }
  const padLen = (4 - (part.length % 4)) % 4;
  const normalized = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  return Buffer.from(normalized, "base64");
}

function parseJsonPart<T>(part: string, label: string): T {
  try {
    const json = decodeBase64UrlToBuffer(part).toString("utf8");
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid JWT ${label}`);
    }
    return parsed as T;
  } catch {
    throw new Error(`Invalid JWT ${label}`);
  }
}

async function fetchJwksKeys(jwksUrl: string, forceRefresh = false): Promise<JwkWithKid[]> {
  const now = Date.now();
  const cached = jwksCache.get(jwksUrl);
  if (cached && !forceRefresh && now - cached.fetchedAt < JWKS_TTL_MS) {
    return cached.keys;
  }
  if (cached && forceRefresh && now - cached.fetchedAt < JWKS_REFRESH_COOLDOWN_MS) {
    return cached.keys;
  }

  const res = await safeOutboundFetch(jwksUrl, {
    maxRedirects: 2,
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`JWKS fetch failed (${res.status})`);
  }
  const body = (await res.json()) as { keys?: unknown };
  if (!body || !Array.isArray(body.keys)) {
    throw new Error("Invalid JWKS response");
  }
  const keys = body.keys.filter((k): k is JwkWithKid => Boolean(k && typeof k === "object"));
  jwksCache.set(jwksUrl, { keys, fetchedAt: now });
  return keys;
}

function selectCandidateKeys(keys: JwkWithKid[], alg: string, kid?: string): JwkWithKid[] {
  const expectedKty = alg === "RS256" ? "RSA" : "EC";
  return keys.filter((k) => {
    if (k.kty !== expectedKty) return false;
    if (k.use && k.use !== "sig") return false;
    if (k.alg && k.alg !== alg) return false;
    if (kid && k.kid && k.kid !== kid) return false;
    return true;
  });
}

async function verifyWithJwk(
  jwk: JwkWithKid,
  alg: "RS256" | "ES256",
  signingInput: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>
): Promise<boolean> {
  const importAlg =
    alg === "RS256"
      ? ({ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const)
      : ({ name: "ECDSA", namedCurve: jwk.crv || "P-256" } as const);

  const verifyAlg =
    alg === "RS256"
      ? ({ name: "RSASSA-PKCS1-v1_5" } as const)
      : ({ name: "ECDSA", hash: "SHA-256" } as const);

  try {
    const key = await crypto.subtle.importKey("jwk", jwk, importAlg, false, ["verify"]);
    return await crypto.subtle.verify(verifyAlg, key, signature, signingInput);
  } catch {
    return false;
  }
}

async function verifyAsymmetricJwt(
  alg: "RS256" | "ES256",
  kid: string | undefined,
  signingInput: Uint8Array<ArrayBuffer>,
  signature: Uint8Array<ArrayBuffer>,
  config: JwtVerifyConfig
): Promise<boolean> {
  if (config.jwksKeysOverride) {
    const candidates = selectCandidateKeys(config.jwksKeysOverride as JwkWithKid[], alg, kid);
    for (const jwk of candidates) {
      if (await verifyWithJwk(jwk, alg, signingInput, signature)) return true;
    }
    return false;
  }

  if (!config.jwksUrl) {
    throw new Error("JWKS URL is not configured for asymmetric JWT verification");
  }

  let keys = await fetchJwksKeys(config.jwksUrl, false);
  let candidates = selectCandidateKeys(keys, alg, kid);
  if (kid && candidates.length === 0) {
    keys = await fetchJwksKeys(config.jwksUrl, true);
    candidates = selectCandidateKeys(keys, alg, kid);
  }

  for (const jwk of candidates) {
    if (await verifyWithJwk(jwk, alg, signingInput, signature)) return true;
  }

  if (kid && candidates.length > 0) {
    // Retry once on signature mismatch in case kid was rotated under same kid
    const refreshed = await fetchJwksKeys(config.jwksUrl, true);
    const refreshedCandidates = selectCandidateKeys(refreshed, alg, kid);
    for (const jwk of refreshedCandidates) {
      if (await verifyWithJwk(jwk, alg, signingInput, signature)) return true;
    }
  }
  return false;
}

function validateClaims(claims: Record<string, unknown>, config: JwtVerifyConfig) {
  const nowSec = Math.floor(Date.now() / 1000);
  const skewSec = 30;

  if (claims.exp !== undefined) {
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) {
      throw new Error("Invalid JWT exp claim");
    }
    if (nowSec - skewSec > claims.exp) {
      throw new Error("JWT expired");
    }
  }

  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf)) {
      throw new Error("Invalid JWT nbf claim");
    }
    if (nowSec + skewSec < claims.nbf) {
      throw new Error("JWT not yet valid");
    }
  }

  if (config.issuer) {
    if (claims.iss !== config.issuer) {
      throw new Error("JWT issuer mismatch");
    }
  }

  if (config.audience) {
    const aud = claims.aud;
    const matches =
      typeof aud === "string"
        ? aud === config.audience
        : Array.isArray(aud) && aud.includes(config.audience);
    if (!matches) {
      throw new Error("JWT audience mismatch");
    }
  }
}

export async function verifyJwt(token: string, config: JwtVerifyConfig): Promise<VerifiedJwt> {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new Error("Invalid JWT format");
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = parseJsonPart<JwtHeader>(headerB64, "header");
  const claims = parseJsonPart<Record<string, unknown>>(payloadB64, "payload");

  const alg = header.alg;
  if (alg !== "HS256" && alg !== "RS256" && alg !== "ES256") {
    throw new Error(`Unsupported JWT algorithm: ${String(alg || "none")}`);
  }

  const signingInputStr = `${headerB64}.${payloadB64}`;
  const signatureBuf = decodeBase64UrlToBuffer(sigB64);

  if (alg === "HS256") {
    if (!config.hs256Secret) {
      throw new Error("HS256 secret is not configured");
    }
    const expected = createHmac("sha256", config.hs256Secret).update(signingInputStr).digest();
    if (signatureBuf.length !== expected.length || !timingSafeEqual(signatureBuf, expected)) {
      throw new Error("Invalid JWT signature");
    }
  } else {
    const sigCopy = new Uint8Array(signatureBuf.byteLength);
    sigCopy.set(signatureBuf);
    const inputCopy = new Uint8Array(Buffer.byteLength(signingInputStr, "utf8"));
    inputCopy.set(new TextEncoder().encode(signingInputStr));
    const ok = await verifyAsymmetricJwt(
      alg,
      header.kid,
      inputCopy,
      sigCopy,
      config
    );
    if (!ok) {
      throw new Error("Invalid JWT signature");
    }
  }

  validateClaims(claims, config);

  return {
    sub: typeof claims.sub === "string" ? claims.sub : null,
    claims,
  };
}
