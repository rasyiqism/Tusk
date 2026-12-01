# Connecting Your Apps to Tusk

Once you have self-hosted **Tusk** on your VPS (see [Production Deployment & Scaling](./DEPLOYMENT.md)), you can connect backend servers, Cloudflare Workers, Web SPAs, and Tauri desktop apps to your databases without changing your existing database stack.

---

## 1. Choose the Right Connection Method

| App Type | Recommended Path | Auth Model | Port / Protocol |
| :--- | :--- | :--- | :--- |
| **Backend APIs** (Bun, Node, Go, Python, Next.js SSR) | **PgBouncer Pool (`DATABASE_URL`)** | Dedicated DB role + password | TCP `:6432` (TLS) or `pgbouncer:6432` on same Docker host |
| **Migrations & DDL** (`drizzle-kit`, `prisma migrate`) | **Direct / Session** (or `:6432` with `pgbouncer=true`) | Dedicated DB role + password | TCP `:5432` (internal/tunneled) or `:6432` |
| **Cloudflare Workers / Edge** (TCP) | **Cloudflare Hyperdrive + PgBouncer** | Hyperdrive holds `DATABASE_URL` | TCP `:6432` (DNS-only `A` record) |
| **Cloudflare Workers / Edge** (Zero-TCP) | **HTTPS SQL Gateway (`POST /api/sql`)** | Per-DB Bearer token (`tsk_...`) | HTTPS `:443` |
| **Web SPAs & Tauri Desktop** (No custom backend) | **Client Data API (`/api/data/:db/*`)** | Public key (`tsk_pub_...`) + External JWT + **Postgres RLS** | HTTPS `:443` |

> [!WARNING]
> **Never embed `DATABASE_URL` or `tsk_...` (HTTP SQL Gateway token) inside browser bundles or Tauri desktop binaries.** End users can extract secrets from client bundles. For Web & Tauri apps without a custom backend, always use the **Client Data API** with `tsk_pub_...`, a user JWT, and PostgreSQL **Row Level Security (RLS)**.

---

## 2. Step 0 — Provision a Database in Tusk

1. Open your Tusk Panel (for example `https://tusk.yourdomain.com`).
2. Go to **Databases** → click **Add**.
3. Enter a lowercase `snake_case` database name (e.g. `my_app`) and environment (`prod`, `staging`, or `dev`).
4. Tusk creates an isolated PostgreSQL 17 database + non-superuser role (`my_app_user`) with connection limits and statement timeouts.
5. Click the **link icon (`Connect`)** on the database row to view all connection strings.

### Database Action Buttons (Left to Right)

Hovering any action icon on a database row expands its label:

| Order | Button | Purpose |
| :---: | :--- | :--- |
| **1** | **Tables** | Opens the read-only **Table Inspector** to browse schemas, columns, and a 25-row data preview. |
| **2** | **Connect** | Shows `DATABASE_URL` (**Pool `:6432`**, **Direct `:5432`**, **Docker**) and the **HTTPS SQL Gateway (`/api/sql`)** token. |
| **3** | **Backup** | Runs an immediate encrypted `pg_dump` backup (uploaded to S3/R2 when configured). |
| **4** | **Clone** | Streams a full database copy (`pg_dump \| pg_restore`) into a new database (e.g. `prod` → `staging`). |
| **5** | **Scale** | Configures per-role `Max Connections`, `statement_timeout`, **Backup Cron**, and **Retention** days. |
| **6** | **Data API** | Enables **Client Data API (`/api/data/:db/*`)** for Web & Tauri apps (public key, JWT/JWKS, CORS, Auto-Grant `public`). |
| **7** | **Layer 2** | Configures an external standby node (Neon/Supabase/VPS 2) and bidirectional **Promote ↔ Failback**. |
| **8** | **Migrate** | Streams the database out to a dedicated external PostgreSQL node (**Scale-Out Migration**). |
| **9** | **Password** | Rotates the database role password (`ALTER ROLE ... PASSWORD`) and updates the encrypted vault. |
| **10** | **Pause / Resume** | Terminates active sessions and toggles client login (`NOLOGIN`) without deleting data. |
| **11** | **Delete** | Takes a safety `pre_delete` backup, disables login, and moves the database to **Trash** (14-day grace period). |

### Panel Settings (`Network & Alerts`)

Before sharing external connection strings from **Connect**, verify your global settings under **Settings**:

| Setting | Purpose |
| :--- | :--- |
| **Public DB Host** | External hostname (e.g. `db.yourdomain.com`, **DNS Only** `A` record) embedded into external `DATABASE_URL` strings. |
| **SSL Mode** | TLS query parameter appended to external connection strings (`require (TLS)` recommended for public networks, `prefer`, or `disable` for local/private tunnels). |
| **ntfy URL** | Optional ntfy topic URL for push notifications (backup failures, restore checks, disk/RAM warnings). |
| **Webhook URL** | Optional HTTP endpoint (Discord, Slack, or custom webhook) receiving JSON alert events. |
| **Disk Threshold (%)** | VPS disk usage alert threshold checked every 15 minutes (default `75%`). |
| **RAM Threshold (%)** | VPS memory usage alert threshold checked every 15 minutes (default `90%`). |
| **Save / Test** | Saves settings to SQLite and dispatches a live test notification to configured `ntfy` / `Webhook` / `SMTP` channels. |

---

## 3. Backend Apps (`DATABASE_URL` via PgBouncer `:6432`)

Use the **Pool (:6432)** connection string for application traffic, or **Docker** (`pgbouncer:6432`) when your app container runs on the same VPS / Dokploy network.

### Bun / Node (`postgres.js`)

```ts
import postgres from "postgres";

export const sql = postgres(process.env.DATABASE_URL!, {
  max: 10,
  prepare: true, // Supported by Tusk PgBouncer (max_prepared_statements = 200)
});
```

### Node (`pg` / `node-postgres`)

```ts
import { Pool } from "pg";

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
});
```

### Drizzle ORM

```ts
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";

const client = postgres(process.env.DATABASE_URL!);
export const db = drizzle(client);
```

### Prisma

Append `?pgbouncer=true` to the `:6432` connection string in `.env`:

```env
DATABASE_URL="postgres://my_app_user:<PASSWORD>@db.yourdomain.com:6432/my_app?sslmode=require&pgbouncer=true"
```

> [!TIP]
> **Same-VPS / Dokploy internal networking:** If your backend runs on the same Docker host, attach it to Tusk's `pg_internal` network and use the **Docker** tab URL (`postgres://my_app_user:<PASSWORD>@pgbouncer:6432/my_app?sslmode=disable`) to eliminate TLS handshake latency and keep database traffic off the public internet.

---

## 4. Cloudflare Workers & Edge Functions

You have two production-ready options for Cloudflare Workers — pick whichever fits your workflow.

### Option A: Cloudflare Hyperdrive (Standard Postgres Drivers)

1. Ensure `db.yourdomain.com` has a **DNS Only** (grey cloud) `A` record pointing to your VPS IP and TCP port `6432` is open.
2. Create a Hyperdrive config using the **Pool (:6432)** URL:
   ```bash
   npx wrangler hyperdrive create my-app-db \
     --connection-string="postgres://my_app_user:<PASSWORD>@db.yourdomain.com:6432/my_app?sslmode=require"
   ```
3. Bind `HYPERDRIVE` in `wrangler.toml` and connect with `postgres` or `pg` inside your Worker. Tusk's PgBouncer keeps TCP keepalives (`TCP_KEEPIDLE=30`) tuned specifically for persistent Hyperdrive pools.

### Option B: HTTPS SQL Gateway (`POST /api/sql`) — Zero TCP Ports

If you do not want to expose port `6432` or configure Hyperdrive:

1. In Tusk Panel → **Databases** → **Connections** → **HTTPS (:443)** tab → click **Generate**.
2. Save the URL and token as Worker secrets:
   ```bash
   npx wrangler secret put TUSK_SQL_URL    # https://tusk.yourdomain.com/api/sql
   npx wrangler secret put TUSK_SQL_TOKEN  # tsk_...
   ```
3. Query directly via `fetch()`:

```ts
const res = await fetch(env.TUSK_SQL_URL, {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    Authorization: `Bearer ${env.TUSK_SQL_TOKEN}`,
  },
  body: JSON.stringify({
    query: "SELECT id, title FROM notes WHERE user_id = $1 ORDER BY created_at DESC",
    params: [userId],
  }),
});

const { rows, rowCount } = await res.json();
```

For multi-statement atomic transactions, call `POST /api/sql/batch` with `{ queries: [...] }`. For **`drizzle-orm/pg-proxy`**, pass `mode: "rows"` in the JSON body. See [HTTP & SSE API Reference](./API.md) for full payload schemas.

---

## 5. Web SPAs & Tauri Desktop Apps (Client Data API + External JWT + RLS)

When building a **React/Vue/Svelte Web App** or a **Tauri Desktop App** that talks directly to Postgres without writing a custom backend API:

* Tusk **does not** bundle an auth server — you keep your preferred external JWT provider (BetterAuth, Clerk, Auth0, Supabase Auth, or a tiny login Worker) and Tusk verifies each user's JWT before running parameterized REST/RPC queries under **PostgreSQL Row Level Security (RLS)**.
* Each request runs inside a transaction with:
  * `SET LOCAL ROLE "<db>_auth"` (valid JWT) or `"<db>_anon"` (no JWT)
  * `request.jwt.claim.sub` and `request.jwt.claims` populated for RLS policies

### Step 1 — 1-Click Enable in Tusk Panel

1. Open **Databases** → click the **`</>` (Client Data API)** button on your database row.
2. Flip the **Enable Web & Tauri Client Data API** toggle **ON**. Tusk immediately auto-provisions:
   * Public key (`tsk_pub_...`) for the `x-tusk-key` header
   * Random 32-byte `HS256` JWT secret (view/copy in Quick Connect, or switch to a JWKS URL under **Advanced Settings**)
   * Default Tauri & local dev CORS origins (`tauri://localhost`, `http://tauri.localhost`, `http://localhost:1420`, `http://localhost:5173`)
   * Restricted non-login roles `<db>_anon` and `<db>_auth` (`NOBYPASSRLS`)
3. Click **`Auto-Grant public Schema`** once so `<db>_anon` and `<db>_auth` can access tables in `public` (subject to RLS).
4. Add your production web domain (e.g. `https://app.yourdomain.com`) under **Allowed Origins (CORS)** and click **Save**.
5. Click **`Copy .env`** to grab `TUSK_DATA_URL` and `TUSK_DATA_KEY`.

### Step 2 — Add Row Level Security (RLS) to Your Tables

Run this SQL on your database (using your migration tool or direct `:5432` / `:6432` admin connection), replacing `my_app_auth` with your database's `_auth` role name:

```sql
CREATE TABLE IF NOT EXISTS notes (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE notes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "users_manage_own_notes" ON notes
  FOR ALL TO "my_app_auth"
  USING (user_id = current_setting('request.jwt.claim.sub', true))
  WITH CHECK (user_id = current_setting('request.jwt.claim.sub', true));
```

> [!IMPORTANT]
> **Using an external JWKS provider (Clerk / Auth0 / BetterAuth)?** Open **Advanced Settings** in the Client Data API sheet, paste your **JWKS URL** (e.g. `https://auth.yourdomain.com/.well-known/jwks.json`), optionally set `iss`/`aud`, check **Clear secret** if you do not use HS256, and click **Save**.

### Step 3 — Query from Web & Tauri (Identical Code)

```ts
const TUSK_URL = import.meta.env.VITE_TUSK_DATA_URL; // https://tusk.yourdomain.com/api/data/my_app
const TUSK_KEY = import.meta.env.VITE_TUSK_DATA_KEY; // tsk_pub_...

async function tuskFetch<T = unknown>(
  path: string,
  options: { method?: string; body?: unknown; jwt?: string } = {}
): Promise<{ data: T[]; count: number }> {
  const headers: Record<string, string> = {
    "x-tusk-key": TUSK_KEY,
  };
  if (options.jwt) {
    headers.Authorization = `Bearer ${options.jwt}`;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${TUSK_URL}${path}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const json = await res.json();
  if (!res.ok) throw new Error(json.error || "Tusk Data API error");
  return json;
}

// SELECT with filters, ordering & pagination
const { data: notes } = await tuskFetch(
  "/notes?select=id,title,created_at&title=ilike.%25draft%25&order=created_at.desc&limit=20",
  { jwt: userJwt }
);

// INSERT (single row or array)
await tuskFetch("/notes", {
  method: "POST",
  jwt: userJwt,
  body: { user_id: userId, title: "Hello from Tauri" },
});

// PATCH (requires at least one filter query param)
await tuskFetch("/notes?id=eq.1", {
  method: "PATCH",
  jwt: userJwt,
  body: { title: "Updated title" },
});

// DELETE (requires at least one filter query param)
await tuskFetch("/notes?id=eq.1", {
  method: "DELETE",
  jwt: userJwt,
});

// RPC (call a Postgres function)
await tuskFetch("/rpc/search_notes", {
  method: "POST",
  jwt: userJwt,
  body: { term: "tauri" },
});
```

Supported filter operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike`, `in.(a,b,c)`, and `is.null` / `is.not_null` / `is.true` / `is.false`.

---

## 6. Quick Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| **`403` or CORS error in Tauri / Web** | Request `Origin` is not listed in the database's CORS list | Add `tauri://localhost`, `http://tauri.localhost`, or your production domain under **Allowed Origins (CORS)** in the `</>` Data API sheet. |
| **`permission denied for table ...`** | Schema/table privileges were not granted to `<db>_anon` / `<db>_auth` | Click **`Auto-Grant public Schema`** in the `</>` Data API sheet (or grant privileges on custom schemas manually). |
| **`new row violates row-level security policy`** | Missing `WITH CHECK` policy or JWT `sub` does not match `user_id` | Verify your JWT contains `sub` and your RLS policy checks `current_setting('request.jwt.claim.sub', true)`. |
| **`PATCH/DELETE requires at least one filter`** | Safety guard against accidental full-table mutations | Always pass a filter such as `?id=eq.123`. |
| **`401 Unauthorized: Invalid JWT`** | Expired token, wrong HS256 secret, or `iss`/`aud` mismatch | Ensure your auth server signs with the JWT secret shown in Quick Connect (or matches your configured JWKS URL, `iss`, and `aud`). |
| **`sslmode=verify-full` fails on `:6432`** | PgBouncer is using its auto-generated self-signed certificate | Use `sslmode=require` or mount a Let's Encrypt cert into `./pgbouncer/certs` as described in [Deployment Guide](./DEPLOYMENT.md#12-troubleshooting). |
