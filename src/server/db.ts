import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import pg from 'pg';

export interface RunResult {
  changes: number;
}

export interface DbExecutor {
  get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  run(sql: string, ...params: unknown[]): Promise<RunResult>;
}

export interface ZapDb extends DbExecutor {
  readonly isPostgres: boolean;
  exec(sql: string): Promise<void>;
  transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

function convertPlaceholders(sql: string): string {
  let out = '';
  let paramIndex = 1;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && sql[i + 1] === "'") {
        out += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      out += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      out += ch;
    } else if (ch === '?' && !inSingle && !inDouble) {
      out += `$${paramIndex++}`;
    } else {
      out += ch;
    }
  }
  return out;
}

const connectionString = (process.env.DATABASE_URL || process.env.SUPABASE_DB_URL || '').trim();
const usePostgres = Boolean(connectionString);

function createPostgresDb(connStr: string): ZapDb {
  // Parse Postgres BIGINT (oid 20) and NUMERIC (oid 1700) as JS numbers for parity with SQLite
  pg.types.setTypeParser(20, (val) => parseInt(val, 10));
  pg.types.setTypeParser(1700, (val) => parseFloat(val));

  const isLocalHost = connStr.includes('localhost') || connStr.includes('127.0.0.1');
  const sslDisabled = connStr.includes('sslmode=disable');

  const pool = new pg.Pool({
    connectionString: connStr,
    ssl: isLocalHost || sslDisabled ? false : { rejectUnauthorized: false },
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 15000,
  });

  const makeExecutor = (queryable: pg.Pool | pg.PoolClient): DbExecutor => ({
    async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
      const res = await queryable.query(convertPlaceholders(sql), params);
      return res.rows[0] as T | undefined;
    },
    async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
      const res = await queryable.query(convertPlaceholders(sql), params);
      return res.rows as T[];
    },
    async run(sql: string, ...params: unknown[]): Promise<RunResult> {
      const res = await queryable.query(convertPlaceholders(sql), params);
      return { changes: res.rowCount ?? 0 };
    },
  });

  const rootExec = makeExecutor(pool);

  return {
    isPostgres: true,
    ...rootExec,
    async exec(sql: string): Promise<void> {
      await pool.query(sql);
    },
    async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx = makeExecutor(client);
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

function createSqliteDb(): ZapDb {
  const dataDir = path.resolve(process.cwd(), 'data');
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
  const dbPath = path.join(dataDir, 'zaplocal.db');
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');

  let txQueue = Promise.resolve();

  const executor: DbExecutor = {
    async get<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | undefined> {
      return sqlite.prepare(sql).get(...params) as T | undefined;
    },
    async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
      return sqlite.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, ...params: unknown[]): Promise<RunResult> {
      const res = sqlite.prepare(sql).run(...params);
      return { changes: res.changes };
    },
  };

  return {
    isPostgres: false,
    ...executor,
    async exec(sql: string): Promise<void> {
      sqlite.exec(sql);
    },
    transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const run = txQueue.then(async () => {
        sqlite.exec('BEGIN IMMEDIATE');
        try {
          const result = await fn(executor);
          sqlite.exec('COMMIT');
          return result;
        } catch (err) {
          sqlite.exec('ROLLBACK');
          throw err;
        }
      });
      txQueue = run.then(
        () => undefined,
        () => undefined
      );
      return run;
    },
    async close(): Promise<void> {
      sqlite.close();
    },
  };
}

let activeDb: ZapDb = usePostgres ? createPostgresDb(connectionString) : createSqliteDb();

export const db: ZapDb = {
  get isPostgres() {
    return activeDb.isPostgres;
  },
  get: (...args) => activeDb.get(...args),
  all: (...args) => activeDb.all(...args),
  run: (...args) => activeDb.run(...args),
  exec: (sql) => activeDb.exec(sql),
  transaction: (fn) => activeDb.transaction(fn),
  close: () => activeDb.close(),
};

function buildSupabasePoolerCandidates(connStr: string): string[] {
  try {
    const parsed = new URL(connStr);
    const match = parsed.hostname.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
    if (!match) return [];
    const projectRef = match[1];
    const region = (process.env.SUPABASE_REGION || 'ap-northeast-2').trim();
    const password = parsed.password;
    const dbName = parsed.pathname || '/postgres';
    const search = parsed.search || '';
    const candidates: string[] = [];

    for (const prefix of ['aws-0', 'aws-1']) {
      for (const port of ['6543', '5432']) {
        candidates.push(
          `postgresql://postgres.${projectRef}:${password}@${prefix}-${region}.pooler.supabase.com:${port}${dbName}${search}`
        );
      }
    }
    return candidates;
  } catch {
    return [];
  }
}

async function ensureDatabaseReachable(): Promise<void> {
  if (!activeDb.isPostgres) return;
  try {
    await activeDb.get('SELECT 1 AS ok');
    return;
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[ZapLocal DB] Initial Postgres connection failed (${code || message})`);

    if (code === 'ENETUNREACH' || code === 'EHOSTUNREACH' || message.includes('ENETUNREACH')) {
      const candidates = buildSupabasePoolerCandidates(connectionString);
      for (const candidateUrl of candidates) {
        const candidateDb = createPostgresDb(candidateUrl);
        try {
          await candidateDb.get('SELECT 1 AS ok');
          const maskedHost = new URL(candidateUrl).host;
          console.log(`[ZapLocal DB] Switched to IPv4 Supabase Pooler (${maskedHost})`);
          await activeDb.close().catch(() => {});
          activeDb = candidateDb;
          return;
        } catch (poolErr) {
          await candidateDb.close().catch(() => {});
          const pMsg = poolErr instanceof Error ? poolErr.message : String(poolErr);
          console.warn(`[ZapLocal DB] Pooler candidate failed: ${pMsg}`);
        }
      }
    }

    console.error(
      '[ZapLocal DB] Falling back to SQLite because Postgres is unreachable. Set Render DATABASE_URL to the IPv4 Session/Transaction Pooler URI from Supabase Dashboard -> Connect.'
    );
    await activeDb.close().catch(() => {});
    activeDb = createSqliteDb();
  }
}

export async function initDatabase(): Promise<void> {
  await ensureDatabaseReachable();
  const floatType = db.isPostgres ? 'DOUBLE PRECISION' : 'REAL';

  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      phone TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('customer', 'shop_owner', 'driver')),
      avatar_url TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shops (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      owner_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      address TEXT NOT NULL,
      lat ${floatType} NOT NULL,
      lng ${floatType} NOT NULL,
      delivery_radius_km ${floatType} NOT NULL DEFAULT 8.0,
      image_url TEXT NOT NULL,
      opening_hours TEXT NOT NULL DEFAULT '07:00',
      closing_hours TEXT NOT NULL DEFAULT '23:00',
      is_open INTEGER NOT NULL DEFAULT 1,
      category TEXT NOT NULL,
      rating ${floatType} NOT NULL DEFAULT 4.7,
      eta_mins INTEGER NOT NULL DEFAULT 12,
      bank_account_name TEXT DEFAULT '',
      bank_account_number TEXT DEFAULT '',
      bank_ifsc TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      selling_price ${floatType} NOT NULL,
      original_price ${floatType} NOT NULL,
      stock_qty INTEGER NOT NULL DEFAULT 0,
      is_available INTEGER NOT NULL DEFAULT 1,
      variants_json TEXT NOT NULL DEFAULT '[]',
      images_json TEXT NOT NULL DEFAULT '[]',
      sales_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES categories(id)
    );

    CREATE TABLE IF NOT EXISTS coupons (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      code TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('general', 'personalized')),
      target_customer_id TEXT,
      discount_percent ${floatType} NOT NULL,
      max_discount ${floatType} NOT NULL,
      min_order_value ${floatType} NOT NULL,
      expiry_date TEXT NOT NULL,
      usage_limit INTEGER NOT NULL DEFAULT 100,
      used_count INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE,
      FOREIGN KEY (target_customer_id) REFERENCES users(id) ON DELETE SET NULL,
      UNIQUE(shop_id, code)
    );

    CREATE TABLE IF NOT EXISTS customer_addresses (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      label TEXT NOT NULL,
      address_line TEXT NOT NULL,
      landmark TEXT DEFAULT '',
      lat ${floatType} NOT NULL,
      lng ${floatType} NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS drivers (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      avatar_url TEXT DEFAULT '',
      license_number TEXT NOT NULL,
      vehicle_type TEXT NOT NULL,
      vehicle_number TEXT NOT NULL,
      verification_status TEXT NOT NULL DEFAULT 'verified' CHECK(verification_status IN ('pending', 'verified', 'rejected')),
      is_online INTEGER NOT NULL DEFAULT 1,
      today_earnings ${floatType} NOT NULL DEFAULT 0,
      total_deliveries INTEGER NOT NULL DEFAULT 0,
      current_lat ${floatType} NOT NULL DEFAULT 12.9716,
      current_lng ${floatType} NOT NULL DEFAULT 77.5946,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      order_code TEXT UNIQUE NOT NULL,
      customer_id TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      driver_id TEXT,
      subtotal ${floatType} NOT NULL,
      delivery_fee ${floatType} NOT NULL,
      tax_amount ${floatType} NOT NULL,
      discount_amount ${floatType} NOT NULL DEFAULT 0,
      coupon_id TEXT,
      coupon_code TEXT DEFAULT '',
      final_amount ${floatType} NOT NULL,
      payment_method TEXT NOT NULL CHECK(payment_method IN ('cod', 'upi', 'razorpay')),
      payment_status TEXT NOT NULL CHECK(payment_status IN ('pending', 'paid', 'failed')),
      razorpay_payment_id TEXT DEFAULT '',
      order_status TEXT NOT NULL,
      delivery_address TEXT NOT NULL,
      delivery_lat ${floatType} NOT NULL,
      delivery_lng ${floatType} NOT NULL,
      customer_phone TEXT NOT NULL,
      delivery_proof_url TEXT DEFAULT '',
      proof_verified INTEGER NOT NULL DEFAULT 0,
      driver_accepted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (customer_id) REFERENCES users(id),
      FOREIGN KEY (shop_id) REFERENCES shops(id),
      FOREIGN KEY (driver_id) REFERENCES drivers(id),
      FOREIGN KEY (coupon_id) REFERENCES coupons(id)
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      product_name TEXT NOT NULL,
      variant TEXT DEFAULT '',
      quantity INTEGER NOT NULL,
      unit_price ${floatType} NOT NULL,
      original_price ${floatType} NOT NULL,
      total_price ${floatType} NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id)
    );

    CREATE TABLE IF NOT EXISTS coupon_redemptions (
      id TEXT PRIMARY KEY,
      coupon_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      redeemed_at TEXT NOT NULL,
      FOREIGN KEY (coupon_id) REFERENCES coupons(id) ON DELETE CASCADE,
      FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS driver_locations (
      id TEXT PRIMARY KEY,
      driver_id TEXT NOT NULL,
      order_id TEXT,
      lat ${floatType} NOT NULL,
      lng ${floatType} NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (driver_id) REFERENCES drivers(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS delivery_proofs (
      id TEXT PRIMARY KEY,
      order_id TEXT UNIQUE NOT NULL,
      driver_id TEXT NOT NULL,
      image_url TEXT NOT NULL,
      verified_by_shop INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      uploaded_at TEXT NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (driver_id) REFERENCES drivers(id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      amount ${floatType} NOT NULL,
      method TEXT NOT NULL,
      status TEXT NOT NULL,
      transaction_ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
      FOREIGN KEY (customer_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      type TEXT NOT NULL,
      related_order_id TEXT DEFAULT '',
      is_read INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
      comment TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (shop_id) REFERENCES shops(id) ON DELETE CASCADE,
      FOREIGN KEY (customer_id) REFERENCES users(id)
    );

    CREATE TABLE IF NOT EXISTS wishlists (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(customer_id, product_id),
      FOREIGN KEY (customer_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti TEXT PRIMARY KEY,
      expires_at BIGINT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_shops_owner ON shops(owner_id);
    CREATE INDEX IF NOT EXISTS idx_products_shop ON products(shop_id);
    CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
    CREATE INDEX IF NOT EXISTS idx_coupons_target ON coupons(target_customer_id);
    CREATE INDEX IF NOT EXISTS idx_customer_addresses_customer ON customer_addresses(customer_id);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_orders_shop ON orders(shop_id);
    CREATE INDEX IF NOT EXISTS idx_orders_driver ON orders(driver_id);
    CREATE INDEX IF NOT EXISTS idx_orders_coupon ON orders(coupon_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items(product_id);
    CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_coupon ON coupon_redemptions(coupon_id);
    CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_customer ON coupon_redemptions(customer_id);
    CREATE INDEX IF NOT EXISTS idx_coupon_redemptions_order ON coupon_redemptions(order_id);
    CREATE INDEX IF NOT EXISTS idx_driver_locations_driver ON driver_locations(driver_id);
    CREATE INDEX IF NOT EXISTS idx_delivery_proofs_driver ON delivery_proofs(driver_id);
    CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);
    CREATE INDEX IF NOT EXISTS idx_payments_customer ON payments(customer_id);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
    CREATE INDEX IF NOT EXISTS idx_reviews_shop ON reviews(shop_id);
    CREATE INDEX IF NOT EXISTS idx_reviews_customer ON reviews(customer_id);
    CREATE INDEX IF NOT EXISTS idx_wishlists_product ON wishlists(product_id);
  `);

  if (db.isPostgres) {
    await db.exec(`
      ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.shops ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.customer_addresses ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.drivers ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.driver_locations ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.delivery_proofs ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.reviews ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.wishlists ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.revoked_tokens ENABLE ROW LEVEL SECURITY;
    `);
  }
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c * 100) / 100;
}
