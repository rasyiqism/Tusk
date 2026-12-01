import { afterAll, describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { app } from "../index";
import { runForwardMigrations, sqlite } from "../db/schema";
import { encryptSecret } from "../lib/crypto";
import { verifyJwt } from "../lib/jwt";
import {
  authenticateDataApiKey,
  buildDeleteQuery,
  buildInsertQuery,
  buildRpcQuery,
  buildSelectQuery,
  buildUpdateQuery,
  generateDataApiKey,
  hashDataApiKey,
} from "../services/dataApi";

const tempDir = mkdtempSync(join(tmpdir(), "tusk-data-api-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function signHs256Jwt(
  payload: Record<string, unknown>,
  secret: string,
  header: Record<string, unknown> = { alg: "HS256", typ: "JWT" }
): string {
  const h = toBase64Url(JSON.stringify(header));
  const p = toBase64Url(JSON.stringify(payload));
  const sig = toBase64Url(createHmac("sha256", secret).update(`${h}.${p}`).digest());
  return `${h}.${p}.${sig}`;
}

describe("Client Data API (JWT + RLS)", () => {
  it("applies SQLite migration v5 cleanly and stores Data API columns", () => {
    const dbPath = join(tempDir, "mig5.sqlite");
    const db = new Database(dbPath);
    const mig = runForwardMigrations(db, dbPath);
    expect(mig.appliedVersions).toContain(5);

    const cols = db.prepare("PRAGMA table_info('instances')").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toContain("data_api_enabled");
    expect(names).toContain("data_api_anon_key_hash");
    expect(names).toContain("data_api_jwt_secret_enc");
    expect(names).toContain("data_api_jwks_url");
    expect(names).toContain("data_api_cors_origins");
    expect(names).toContain("data_api_exposed_schemas");

    const key = generateDataApiKey();
    expect(key.startsWith("tsk_pub_")).toBe(true);
    const hash = hashDataApiKey(key);

    db.prepare(
      `INSERT INTO instances (
        id, name, mode, env, pg_version, db_name, db_username, encrypted_password,
        data_api_enabled, data_api_anon_key_hash, data_api_anon_key_enc, status
      ) VALUES ('d1', 'novella', 'shared', 'prod', '17', 'novella_desk', 'novella_user', ?, 1, ?, ?, 'active')`
    ).run(encryptSecret("pw"), hash, encryptSecret(key));

    expect(authenticateDataApiKey("novella_desk", key, db)?.id).toBe("d1");
    expect(authenticateDataApiKey("other_db", key, db)).toBeNull();
    expect(authenticateDataApiKey("novella_desk", "tsk_pub_wrong_key_1234567890", db)).toBeNull();
    db.close();
  });

  it("verifies HS256 and RS256 JWKS JWTs and rejects alg=none, expired, or claim mismatches", async () => {
    const secret = "super-secret-hs256-key-32-chars!!";
    const now = Math.floor(Date.now() / 1000);

    const validHs = signHs256Jwt(
      { sub: "user_42", iss: "https://auth.example.com", aud: "novella", exp: now + 300 },
      secret
    );
    const verified = await verifyJwt(validHs, {
      hs256Secret: secret,
      issuer: "https://auth.example.com",
      audience: "novella",
    });
    expect(verified.sub).toBe("user_42");

    await expect(
      verifyJwt(validHs, { hs256Secret: "wrong-secret" })
    ).rejects.toThrow("Invalid JWT signature");

    const expiredHs = signHs256Jwt({ sub: "user_42", exp: now - 120 }, secret);
    await expect(verifyJwt(expiredHs, { hs256Secret: secret })).rejects.toThrow("JWT expired");

    const badIssHs = signHs256Jwt({ sub: "user_42", iss: "https://other.com", exp: now + 60 }, secret);
    await expect(
      verifyJwt(badIssHs, { hs256Secret: secret, issuer: "https://auth.example.com" })
    ).rejects.toThrow("JWT issuer mismatch");

    const algNone = `${toBase64Url(JSON.stringify({ alg: "none", typ: "JWT" }))}.${toBase64Url(
      JSON.stringify({ sub: "admin" })
    )}.sig`;
    await expect(verifyJwt(algNone, { hs256Secret: secret })).rejects.toThrow(
      "Unsupported JWT algorithm"
    );

    // RS256 via WebCrypto + jwksKeysOverride
    const keyPair = (await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    )) as CryptoKeyPair;

    const pubJwk = (await crypto.subtle.exportKey("jwk", keyPair.publicKey)) as JsonWebKey & {
      kid?: string;
      use?: string;
      alg?: string;
    };
    pubJwk.kid = "key-1";
    pubJwk.use = "sig";
    pubJwk.alg = "RS256";

    const rsHeader = toBase64Url(JSON.stringify({ alg: "RS256", kid: "key-1", typ: "JWT" }));
    const rsPayload = toBase64Url(JSON.stringify({ sub: "rsa_user_7", exp: now + 300 }));
    const rsSigBuf = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      keyPair.privateKey,
      new TextEncoder().encode(`${rsHeader}.${rsPayload}`)
    );
    const rsToken = `${rsHeader}.${rsPayload}.${toBase64Url(Buffer.from(rsSigBuf))}`;

    const rsVerified = await verifyJwt(rsToken, { jwksKeysOverride: [pubJwk] });
    expect(rsVerified.sub).toBe("rsa_user_7");

    await expect(
      verifyJwt(`${rsHeader}.${rsPayload}.${toBase64Url("tampered")}`, {
        jwksKeysOverride: [pubJwk],
      })
    ).rejects.toThrow("Invalid JWT signature");
  });

  it("builds parameterized SQL queries and rejects SQL injection & unfiltered mutations", () => {
    const selectQ = buildSelectQuery({
      schema: "public",
      table: "notes",
      searchParams: new URLSearchParams(
        "select=id,title&status=eq.open&views=gte.10&title=ilike.%25tusk%25&tag=in.(a,b)&deleted_at=is.null&order=created_at.desc&limit=25&offset=5"
      ),
    });
    expect(selectQ.sql).toBe(
      'SELECT "id", "title" FROM "public"."notes" WHERE "status" = $1 AND "views" >= $2 AND "title"::text ILIKE $3 AND "tag" IN ($4, $5) AND "deleted_at" IS NULL ORDER BY "created_at" DESC LIMIT $6 OFFSET $7'
    );
    expect(selectQ.params).toEqual(["open", "10", "%tusk%", "a", "b", 25, 5]);

    const capped = buildSelectQuery({
      schema: "public",
      table: "notes",
      searchParams: new URLSearchParams("limit=99999"),
    });
    expect(capped.params).toEqual([1000, 0]);

    const insertQ = buildInsertQuery({
      schema: "public",
      table: "notes",
      body: [{ title: "First", published: true }, { title: "Second" }],
    });
    expect(insertQ.sql).toBe(
      'INSERT INTO "public"."notes" ("title", "published") VALUES ($1, $2), ($3, $4) RETURNING *'
    );
    expect(insertQ.params).toEqual(["First", true, "Second", null]);

    const updateQ = buildUpdateQuery({
      schema: "public",
      table: "notes",
      searchParams: new URLSearchParams("id=eq.12"),
      body: { title: "Updated" },
    });
    expect(updateQ.sql).toBe(
      'UPDATE "public"."notes" SET "title" = $1 WHERE "id" = $2 RETURNING *'
    );
    expect(updateQ.params).toEqual(["Updated", "12"]);

    expect(() =>
      buildUpdateQuery({
        schema: "public",
        table: "notes",
        searchParams: new URLSearchParams(""),
        body: { title: "Oops" },
      })
    ).toThrow("PATCH requires at least one filter");

    const deleteQ = buildDeleteQuery({
      schema: "public",
      table: "notes",
      searchParams: new URLSearchParams("id=eq.12"),
    });
    expect(deleteQ.sql).toBe('DELETE FROM "public"."notes" WHERE "id" = $1 RETURNING *');
    expect(deleteQ.params).toEqual(["12"]);

    expect(() =>
      buildDeleteQuery({
        schema: "public",
        table: "notes",
        searchParams: new URLSearchParams(""),
      })
    ).toThrow("DELETE requires at least one filter");

    const rpcQ = buildRpcQuery({
      schema: "public",
      fn: "search_notes",
      args: { term: "tauri", limit_rows: 10 },
    });
    expect(rpcQ.sql).toBe(
      'SELECT * FROM "public"."search_notes"("term" => $1, "limit_rows" => $2)'
    );
    expect(rpcQ.params).toEqual(["tauri", 10]);

    const rpcEmptyQ = buildRpcQuery({
      schema: "public",
      fn: "ping_db",
      args: "",
    });
    expect(rpcEmptyQ.sql).toBe('SELECT * FROM "public"."ping_db"()');
    expect(rpcEmptyQ.params).toEqual([]);

    expect(() =>
      buildSelectQuery({
        schema: "public",
        table: "notes; DROP TABLE users;--",
        searchParams: new URLSearchParams(""),
      })
    ).toThrow("Invalid table");
  });

  it("enforces x-tusk-key, fail-closed JWT auth, per-DB CORS, and admin CSRF isolation", async () => {
    const id = "data-api-route-test";
    const pubKey = generateDataApiKey();
    const jwtSecret = "route-test-jwt-secret-value-1234";

    sqlite
      .prepare(
        `INSERT OR REPLACE INTO instances (
          id, name, mode, env, pg_version, db_name, db_username, encrypted_password,
          data_api_enabled, data_api_anon_key_hash, data_api_anon_key_enc,
          data_api_jwt_secret_enc, data_api_cors_origins, data_api_exposed_schemas, status
        ) VALUES (?, 'data_route_app', 'shared', 'dev', '17', 'data_route_db', 'data_route_user', ?, 1, ?, ?, ?, ?, ?, 'active')`
      )
      .run(
        id,
        encryptSecret("pw123"),
        hashDataApiKey(pubKey),
        encryptSecret(pubKey),
        encryptSecret(jwtSecret),
        JSON.stringify(["tauri://localhost", "https://app.example.com"]),
        JSON.stringify(["public"])
      );

    try {
      // Missing x-tusk-key -> 401, with matching CORS header for allowed origin
      const missingKey = await app.handle(
        new Request("http://localhost/api/data/data_route_db/notes", {
          method: "GET",
          headers: { Origin: "tauri://localhost" },
        })
      );
      expect(missingKey.status).toBe(401);
      expect(missingKey.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
      expect(missingKey.headers.get("access-control-allow-credentials")).toBeNull();

      // OPTIONS preflight for allowed origin vs disallowed origin
      const preflightOk = await app.handle(
        new Request("http://localhost/api/data/data_route_db/notes", {
          method: "OPTIONS",
          headers: { Origin: "https://app.example.com" },
        })
      );
      expect(preflightOk.status).toBe(204);
      expect(preflightOk.headers.get("access-control-allow-origin")).toBe("https://app.example.com");

      const preflightDenied = await app.handle(
        new Request("http://localhost/api/data/data_route_db/notes", {
          method: "OPTIONS",
          headers: { Origin: "https://evil.example.com" },
        })
      );
      expect(preflightDenied.status).toBe(204);
      expect(preflightDenied.headers.get("access-control-allow-origin")).toBeNull();

      // Fail-closed: valid x-tusk-key + invalid Bearer JWT must return 401 (never fallback to anon)
      const badJwt = await app.handle(
        new Request("http://localhost/api/data/data_route_db/notes", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-tusk-key": pubKey,
            Authorization: "Bearer invalid.jwt.token",
            Origin: "tauri://localhost",
            "Sec-Fetch-Site": "cross-site",
          },
          body: JSON.stringify({ title: "hello" }),
        })
      );
      expect(badJwt.status).toBe(401);

      // Schema not exposed -> 403
      const blockedSchema = await app.handle(
        new Request("http://localhost/api/data/data_route_db/notes?schema=pg_catalog", {
          method: "GET",
          headers: { "x-tusk-key": pubKey },
        })
      );
      expect(blockedSchema.status).toBe(403);

      // Admin routes must remain strictly protected from cross-site CSRF
      const adminCsrf = await app.handle(
        new Request(`http://localhost/api/instances/${id}/data-api`, {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://app.example.com",
            "Sec-Fetch-Site": "cross-site",
          },
          body: JSON.stringify({ enabled: true, corsOrigins: [], exposedSchemas: ["public"] }),
        })
      );
      expect(adminCsrf.status).toBe(403);

      // Admin GET / PUT / rotate-key lifecycle (same-origin)
      const getCfg = await app.handle(
        new Request(`http://localhost/api/instances/${id}/data-api`)
      );
      expect(getCfg.status).toBe(200);
      const getJson = (await getCfg.json()) as {
        enabled: boolean;
        publicKey: string;
        hasJwtSecret: boolean;
        roles: { anonRole: string; authRole: string };
      };
      expect(getJson.enabled).toBe(true);
      expect(getJson.publicKey).toBe(pubKey);
      expect(getJson.hasJwtSecret).toBe(true);
      expect(getJson.roles).toEqual({
        anonRole: "data_route_db_anon",
        authRole: "data_route_db_auth",
      });

      const rotateRes = await app.handle(
        new Request(`http://localhost/api/instances/${id}/data-api/rotate-key`, {
          method: "POST",
        })
      );
      expect(rotateRes.status).toBe(200);
      const rotateJson = (await rotateRes.json()) as { ok: boolean; publicKey: string };
      expect(rotateJson.ok).toBe(true);
      expect(rotateJson.publicKey).not.toBe(pubKey);
      expect(authenticateDataApiKey("data_route_db", pubKey)).toBeNull();
      expect(authenticateDataApiKey("data_route_db", rotateJson.publicKey)?.id).toBe(id);
    } finally {
      sqlite.prepare("DELETE FROM audit_events WHERE instance_id = ?").run(id);
      sqlite.prepare("DELETE FROM instances WHERE id = ?").run(id);
    }
  });

  it("auto-provisions publicKey, HS256 jwtSecret, and default Tauri/dev CORS on first 1-click enable", async () => {
    const id = "data-api-smart-defaults-test";
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO instances (
          id, name, mode, env, pg_version, db_name, db_username, encrypted_password, status
        ) VALUES (?, 'smart_app', 'shared', 'dev', '17', 'smart_db', 'smart_user', ?, 'active')`
      )
      .run(id, encryptSecret("pw123"));

    try {
      const enableRes = await app.handle(
        new Request(`http://localhost/api/instances/${id}/data-api`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            enabled: true,
            corsOrigins: [],
            exposedSchemas: ["public"],
          }),
        })
      );
      expect(enableRes.status).toBe(200);
      const enableJson = (await enableRes.json()) as {
        ok: boolean;
        enabled: boolean;
        publicKey: string | null;
        jwtSecret: string | null;
        hasJwtSecret: boolean;
        corsOrigins: string[];
      };
      expect(enableJson.ok).toBe(true);
      expect(enableJson.enabled).toBe(true);
      expect(enableJson.publicKey?.startsWith("tsk_pub_")).toBe(true);
      expect(enableJson.hasJwtSecret).toBe(true);
      expect(typeof enableJson.jwtSecret).toBe("string");
      expect((enableJson.jwtSecret || "").length).toBeGreaterThanOrEqual(32);
      expect(enableJson.corsOrigins).toContain("tauri://localhost");
      expect(enableJson.corsOrigins).toContain("http://tauri.localhost");
    } finally {
      sqlite.prepare("DELETE FROM audit_events WHERE instance_id = ?").run(id);
      sqlite.prepare("DELETE FROM instances WHERE id = ?").run(id);
    }
  });
});
