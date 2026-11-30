import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { app } from "../index";
import { runForwardMigrations, sqlite, type InstanceRow } from "../db/schema";
import { encryptSecret } from "../lib/crypto";
import {
  authenticateSqlBearer,
  generateSqlToken,
  getSqlTargetUrl,
  hashSqlToken,
} from "../services/sqlGateway";

const tempDir = mkdtempSync(join(tmpdir(), "tusk-sql-gw-"));

afterAll(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("HTTP SQL Gateway (HTTPS /api/sql)", () => {
  it("authenticates active instances by hashed Bearer token and rejects paused/invalid tokens", () => {
    const dbPath = join(tempDir, "gw.sqlite");
    const db = new Database(dbPath);
    const mig = runForwardMigrations(db, dbPath);
    expect(mig.appliedVersions).toContain(4);

    const token = generateSqlToken();
    expect(token.startsWith("tsk_")).toBe(true);
    const hash = hashSqlToken(token);

    db.prepare(
      `INSERT INTO instances (
        id, name, mode, env, pg_version, db_name, db_username, encrypted_password,
        sql_token_hash, sql_token_enc, status
      ) VALUES ('inst-1', 'app1', 'shared', 'prod', '17', 'app1', 'app1_user', ?, ?, ?, 'active')`
    ).run(encryptSecret("secret123"), hash, encryptSecret(token));

    expect(authenticateSqlBearer(null, db)).toBeNull();
    expect(authenticateSqlBearer("Bearer invalid_token", db)).toBeNull();
    expect(authenticateSqlBearer("Bearer tsk_wrong_token_value_12345", db)).toBeNull();

    const matched = authenticateSqlBearer(`Bearer ${token}`, db);
    expect(matched?.id).toBe("inst-1");
    expect(matched?.db_username).toBe("app1_user");

    const url = new URL(getSqlTargetUrl(matched as InstanceRow));
    expect(url.username).toBe("app1_user");
    expect(url.password).toBe("secret123");
    expect(url.pathname).toBe("/app1");

    db.prepare("UPDATE instances SET status = 'paused' WHERE id = 'inst-1'").run();
    expect(authenticateSqlBearer(`Bearer ${token}`, db)).toBeNull();
    db.close();
  });

  it("enforces Bearer auth on /api/sql while allowing cross-site Worker fetches without cookie CSRF 403", async () => {
    const noAuth = await app.handle(
      new Request("http://localhost/api/sql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "SELECT 1" }),
      })
    );
    expect(noAuth.status).toBe(401);

    const workerCrossOrigin = await app.handle(
      new Request("http://localhost/api/sql", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer tsk_nonexistent_token_value_1234",
          Origin: "https://my-worker.example.com",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ query: "SELECT 1" }),
      })
    );
    expect(workerCrossOrigin.status).toBe(401);

    // Regular panel mutations without Bearer on /api/instances must still fail CSRF with 403
    const panelCsrf = await app.handle(
      new Request("http://localhost/api/instances", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.com",
          "Sec-Fetch-Site": "cross-site",
        },
        body: JSON.stringify({ name: "evil", env: "prod" }),
      })
    );
    expect(panelCsrf.status).toBe(403);
  });

  it("supports token rotation and revocation via /api/instances/:id/sql-token", async () => {
    const id = "sql-token-lifecycle-test";
    sqlite
      .prepare(
        `INSERT OR REPLACE INTO instances (
          id, name, mode, env, pg_version, db_name, db_username, encrypted_password, status
        ) VALUES (?, 'tokendb', 'shared', 'dev', '17', 'tokendb', 'tokendb_user', ?, 'active')`
      )
      .run(id, encryptSecret("pw123"));

    try {
      const rotateRes = await app.handle(
        new Request(`http://localhost/api/instances/${id}/sql-token`, {
          method: "POST",
        })
      );
      expect(rotateRes.status).toBe(200);
      const rotateJson = (await rotateRes.json()) as { ok: boolean; token: string };
      expect(rotateJson.ok).toBe(true);
      expect(rotateJson.token.startsWith("tsk_")).toBe(true);
      expect(authenticateSqlBearer(`Bearer ${rotateJson.token}`)?.id).toBe(id);

      const revokeRes = await app.handle(
        new Request(`http://localhost/api/instances/${id}/sql-token`, {
          method: "DELETE",
        })
      );
      expect(revokeRes.status).toBe(200);
      expect(authenticateSqlBearer(`Bearer ${rotateJson.token}`)).toBeNull();
    } finally {
      sqlite.prepare("DELETE FROM audit_events WHERE instance_id = ?").run(id);
      sqlite.prepare("DELETE FROM instances WHERE id = ?").run(id);
    }
  });
});
