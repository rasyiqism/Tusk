import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { MIGRATIONS, runForwardMigrations } from "../db/schema";
import { buildPitrRestoreCommand, isValidIsoUtcTimestamp } from "./pitr";

describe("PITR helpers & migration v6", () => {
  test("validates ISO-8601 UTC timestamps", () => {
    expect(isValidIsoUtcTimestamp("2026-12-24T01:30:00Z")).toBe(true);
    expect(isValidIsoUtcTimestamp("2026-12-24T01:30:00.123Z")).toBe(true);
    expect(isValidIsoUtcTimestamp("2026-12-24 01:30:00")).toBe(false);
    expect(isValidIsoUtcTimestamp("2026-12-24T01:30:00Z; rm -rf /")).toBe(false);
    expect(isValidIsoUtcTimestamp("not-a-date")).toBe(false);
  });

  test("builds safe cold-pitr.sh command and rejects injection", () => {
    const cmd = buildPitrRestoreCommand(
      "2026-12-24T01:30:00Z",
      "/var/lib/postgresql/pitr-restore",
      "LATEST"
    );
    expect(cmd).toBe(
      './scripts/cold-pitr.sh --target-time "2026-12-24T01:30:00Z" --target-dir /var/lib/postgresql/pitr-restore --backup-name LATEST'
    );

    expect(() => buildPitrRestoreCommand("2026-12-24T01:30:00Z", "../etc")).toThrow();
    expect(() => buildPitrRestoreCommand("2026-12-24T01:30:00Z", "/tmp/a;id")).toThrow();
    expect(() => buildPitrRestoreCommand("2026-12-24T01:30:00Z", "/tmp/ok", "bad name")).toThrow();
  });

  test("applies SQLite migration v6 cleanly", () => {
    const db = new Database(":memory:");
    const res = runForwardMigrations(db, ":memory:", MIGRATIONS);
    expect(res.appliedVersions).toContain(6);

    const cols = db
      .prepare('PRAGMA table_info("pitr_basebackups")')
      .all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toContain("id");
    expect(names).toContain("name");
    expect(names).toContain("wal_start");
    expect(names).toContain("wal_end");
    expect(names).toContain("status");
    db.close();
  });
});
