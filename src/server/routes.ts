import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import express from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import multer from 'multer';
import path from 'path';
import {
  authenticate,
  clearSessionCookie,
  extractBearerOrCookieToken,
  optionalAuthenticate,
  requireRole,
  revokeToken,
  setSessionCookie,
  signToken,
  type AuthedRequest,
} from './auth.ts';
import { db, haversineKm } from './db.ts';
import { emitOrderUpdate, getSocketServer, notifyUser } from './realtime.ts';
import type { AuthUser, OrderStatus, PaymentMethod, UserRole } from './types.ts';

const uploadsDir = path.resolve(process.cwd(), 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

const allowedMimes = new Set(['image/jpeg', 'image/png', 'image/webp']);

function detectImageExt(buf: Buffer): '.jpg' | '.png' | '.webp' | null {
  if (buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return '.jpg';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return '.png';
  }
  // WebP: RIFF....WEBP
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return '.webp';
  }
  return null;
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 6 },
  fileFilter: (_req, file, cb) => {
    if (allowedMimes.has(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Only JPG, PNG, and WebP images are allowed.'));
    }
  },
});

const otpStore = new Map<string, { code: string; expiresAt: number; attempts: number }>();

const authLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many authentication attempts. Please wait a moment.' },
});

const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many upload requests. Please wait a moment.' },
});

const orderLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many order requests. Please wait a moment.' },
});

function sanitizeText(val: unknown, maxLen = 300): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function sanitizeImageUrl(val: unknown, fallback = ''): string {
  const s = sanitizeText(val, 400);
  if (!s) return fallback;
  if (s.startsWith('/uploads/') || s.startsWith('/src/assets/')) {
    return s;
  }
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    return fallback;
  }
  return fallback;
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

const asyncHandler =
  (fn: (req: AuthedRequest, res: express.Response, next: express.NextFunction) => Promise<unknown> | unknown) =>
  (req: AuthedRequest, res: express.Response, next: express.NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

async function hydrateOrder(orderId: string): Promise<Record<string, unknown> | null> {
  const order = await db.get(`
    SELECT o.*,
      s.name as shop_name, s.address as shop_address, s.phone as shop_phone,
      s.lat as shop_lat, s.lng as shop_lng, s.image_url as shop_image, s.owner_id as shop_owner_id,
      c.name as customer_name, c.email as customer_email,
      d.full_name as driver_name, d.phone as driver_phone, d.avatar_url as driver_avatar,
      d.vehicle_type as driver_vehicle_type, d.vehicle_number as driver_vehicle_number,
      d.current_lat as driver_lat, d.current_lng as driver_lng, d.user_id as driver_user_id
    FROM orders o
    JOIN shops s ON o.shop_id = s.id
    JOIN users c ON o.customer_id = c.id
    LEFT JOIN drivers d ON o.driver_id = d.id
    WHERE o.id = ?
  `, orderId) as Record<string, unknown> | undefined;

  if (!order) return null;

  const items = await db.all('SELECT * FROM order_items WHERE order_id = ?', orderId);
  const proof = await db.get('SELECT * FROM delivery_proofs WHERE order_id = ?', orderId);

  let eta_mins: number | null = null;
  if (order.driver_lat && order.driver_lng && order.order_status !== 'delivered') {
    const dist = haversineKm(
      Number(order.driver_lat),
      Number(order.driver_lng),
      Number(order.delivery_lat),
      Number(order.delivery_lng)
    );
    eta_mins = Math.max(2, Math.round((dist / 22) * 60 + 2));
  }

  return {
    ...order,
    items,
    proof: proof || null,
    eta_mins,
  };
}

export function createApiRouter() {
  const router = express.Router();

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      await db.get('SELECT 1 as ok');
      res.json({
        ok: true,
        database: db.isPostgres ? 'supabase_postgres' : 'sqlite',
        timestamp: new Date().toISOString(),
      });
    })
  );

  // Secure image upload endpoint with binary magic-byte verification
  router.post('/uploads', authenticate, uploadLimiter, upload.array('files', 6), asyncHandler(async (req, res) => {
    const files = (req.files as Express.Multer.File[]) || [];
    if (files.length === 0) {
      res.status(400).json({ error: 'Please select at least one valid image file.' });
      return;
    }

    const urls: string[] = [];
    for (const file of files) {
      const verifiedExt = detectImageExt(file.buffer);
      if (!verifiedExt) {
        res.status(400).json({ error: 'Invalid image signature. Only real JPG, PNG, and WebP images are allowed.' });
        return;
      }
      const filename = `${crypto.randomUUID()}${verifiedExt}`;
      const targetPath = path.resolve(uploadsDir, filename);
      await fs.promises.writeFile(targetPath, file.buffer);
      urls.push(`/uploads/${filename}`);
    }
    res.json({ urls });
  }));

  // ---------------- AUTH ROUTES ----------------
  router.get('/auth/me', authenticate, asyncHandler(async (req: AuthedRequest, res) => {
    const user = req.user!;
    let shop = null;
    let driver = null;
    if (user.role === 'shop_owner') {
      shop = await db.get('SELECT * FROM shops WHERE owner_id = ?', user.id) || null;
    } else if (user.role === 'driver') {
      driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', user.id) || null;
    }
    res.json({ user, shop, driver });
  }));

  router.post('/auth/register', authLimiter, asyncHandler(async (req, res) => {
    const name = sanitizeText(req.body.name, 80);
    const email = sanitizeText(req.body.email, 120).toLowerCase();
    const phone = sanitizeText(req.body.phone, 24);
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    const role = (req.body.role as UserRole) || 'customer';

    if (!name || !email || !isValidEmail(email) || phone.length < 7 || password.length < 6) {
      res.status(400).json({ error: 'Valid name, email, phone, and password (min 6 chars) are required.' });
      return;
    }
    if (!['customer', 'shop_owner'].includes(role)) {
      res.status(400).json({ error: 'Invalid account role.' });
      return;
    }

    const existing = await db.get('SELECT id FROM users WHERE email = ? OR phone = ?', email, phone);
    if (existing) {
      res.status(409).json({ error: 'An account with this email or mobile number already exists.' });
      return;
    }

    const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    const passwordHash = bcrypt.hashSync(password, 10);

    await db.run(`
      INSERT INTO users (id, name, email, phone, password_hash, role, avatar_url, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, id, name, email, phone, passwordHash, role, '', now);

    // If registering as customer, create a default neighborhood address
    if (role === 'customer') {
      await db.run(`
        INSERT INTO customer_addresses (id, customer_id, label, address_line, landmark, lat, lng, is_default, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      `, `addr_${crypto.randomUUID().slice(0, 10)}`,
        id,
        'Home',
        sanitizeText(req.body.address, 200) || '100ft Road, Indiranagar, Bengaluru',
        'Near Main Junction',
        Number(req.body.lat) || 12.9765,
        Number(req.body.lng) || 77.6395,
        now);
    }

    const user: AuthUser = { id, name, email, phone, role, avatar_url: '', created_at: now };
    const token = signToken(user);
    setSessionCookie(res, token);
    res.status(201).json({ token, user, shop: null, driver: null });
  }));

  router.post('/auth/login', authLimiter, asyncHandler(async (req, res) => {
    const identifier = sanitizeText(req.body.identifier || req.body.email, 120).toLowerCase();
    const password = typeof req.body.password === 'string' ? req.body.password : '';
    if (!identifier || !password) {
      res.status(400).json({ error: 'Email/mobile and password are required.' });
      return;
    }

    const row = await db.get('SELECT * FROM users WHERE lower(email) = ? OR phone = ?', identifier, identifier) as (AuthUser & { password_hash: string }) | undefined;

    if (!row || !bcrypt.compareSync(password, row.password_hash)) {
      res.status(401).json({ error: 'Invalid credentials.' });
      return;
    }

    const user: AuthUser = {
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      role: row.role,
      avatar_url: row.avatar_url,
      created_at: row.created_at,
    };
    const token = signToken(user);
    setSessionCookie(res, token);

    const shop = user.role === 'shop_owner' ? await db.get('SELECT * FROM shops WHERE owner_id = ?', user.id) : null;
    const driver = user.role === 'driver' ? await db.get('SELECT * FROM drivers WHERE user_id = ?', user.id) : null;
    res.json({ token, user, shop, driver });
  }));

  router.post('/auth/otp/request', authLimiter, asyncHandler(async (req, res) => {
    if (process.env.NODE_ENV === 'production' && process.env.ENABLE_DEV_OTP !== 'true') {
      res.status(501).json({
        error: 'SMS OTP is not enabled in production. Please use Continue with Google or Email Code (OTP).',
      });
      return;
    }
    const phone = sanitizeText(req.body.phone, 24);
    if (!phone || phone.length < 8) {
      res.status(400).json({ error: 'Please enter a valid mobile number.' });
      return;
    }
    const code = String(crypto.randomInt(100000, 1000000));
    otpStore.set(phone, { code, expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 });
    res.json({
      message: 'Verification OTP sent to your mobile number.',
      ...(process.env.NODE_ENV !== 'production' ? { dev_otp_hint: code } : {}),
    });
  }));

  router.post('/auth/otp/verify', authLimiter, asyncHandler(async (req, res) => {
    if (process.env.NODE_ENV === 'production' && process.env.ENABLE_DEV_OTP !== 'true') {
      res.status(501).json({
        error: 'SMS OTP is not enabled in production. Please use Continue with Google or Email Code (OTP).',
      });
      return;
    }
    const phone = sanitizeText(req.body.phone, 24);
    const otp = sanitizeText(req.body.otp, 8);
    const name = sanitizeText(req.body.name, 80);
    const record = otpStore.get(phone);
    if (!record || record.expiresAt < Date.now()) {
      otpStore.delete(phone);
      res.status(400).json({ error: 'Invalid or expired OTP.' });
      return;
    }
    const codeMatch =
      record.code.length === otp.length &&
      crypto.timingSafeEqual(Buffer.from(record.code), Buffer.from(otp));
    if (!codeMatch) {
      record.attempts += 1;
      if (record.attempts >= 5) {
        otpStore.delete(phone);
        res.status(429).json({ error: 'Too many invalid OTP attempts. Request a new OTP.' });
        return;
      }
      res.status(400).json({ error: 'Invalid or expired OTP.' });
      return;
    }
    otpStore.delete(phone);

    let row = await db.get('SELECT * FROM users WHERE phone = ?', phone) as AuthUser | undefined;
    if (!row) {
      const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      const email = `${phone.replace(/[^0-9]/g, '')}@mobile.zaplocal`;
      const hash = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 10);
      const userName = name || `Customer ${phone.slice(-4)}`;
      await db.run(`
        INSERT INTO users (id, name, email, phone, password_hash, role, avatar_url, created_at)
        VALUES (?, ?, ?, ?, ?, 'customer', '', ?)
      `, id, userName, email, phone, hash, now);
      await db.run(`
        INSERT INTO customer_addresses (id, customer_id, label, address_line, landmark, lat, lng, is_default, created_at)
        VALUES (?, ?, 'Home', '100ft Road, Indiranagar, Bengaluru', '', 12.9765, 77.6395, 1, ?)
      `, `addr_${crypto.randomUUID().slice(0, 10)}`, id, now);
      row = { id, name: userName, email, phone, role: 'customer', avatar_url: '', created_at: now };
    }

    const token = signToken(row);
    setSessionCookie(res, token);
    const shop = row.role === 'shop_owner' ? await db.get('SELECT * FROM shops WHERE owner_id = ?', row.id) : null;
    const driver = row.role === 'driver' ? await db.get('SELECT * FROM drivers WHERE user_id = ?', row.id) : null;
    res.json({ token, user: row, shop, driver });
  }));

  // Demo persona login disabled in production
  router.post('/auth/demo-login', authLimiter, asyncHandler(async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
      res.status(403).json({ error: 'Demo login is disabled in production.' });
      return;
    }
    const persona = sanitizeText(req.body.persona, 40);
    const personaToUserId: Record<string, string> = {
      customer_rahul: 'usr_customer_rahul',
      customer_priya: 'usr_customer_priya',
      shop_ananya: 'usr_owner_ananya',
      shop_kabir: 'usr_owner_kabir',
      driver_vikram: 'usr_driver_vikram',
      driver_arjun: 'usr_driver_arjun',
    };
    const userId = personaToUserId[persona];
    if (!userId) {
      res.status(400).json({ error: 'Unknown demo persona.' });
      return;
    }

    const user = await db.get('SELECT id, name, email, phone, role, avatar_url, created_at FROM users WHERE id = ?', userId) as AuthUser | undefined;
    if (!user) {
      res.status(404).json({ error: 'Demo account not found.' });
      return;
    }

    const token = signToken(user);
    setSessionCookie(res, token);
    const shop = user.role === 'shop_owner' ? await db.get('SELECT * FROM shops WHERE owner_id = ?', user.id) : null;
    const driver = user.role === 'driver' ? await db.get('SELECT * FROM drivers WHERE user_id = ?', user.id) : null;
    res.json({ token, user, shop, driver });
  }));

  router.post('/auth/logout', asyncHandler(async (req, res) => {
    const { token } = extractBearerOrCookieToken(req);
    await revokeToken(token);
    clearSessionCookie(res);
    res.json({ ok: true });
  }));

  // Exchange verified Supabase Auth token (Google OAuth or Email OTP/Magic Link) for a ZapLocal session
  router.post('/auth/supabase', authLimiter, asyncHandler(async (req, res) => {
    const accessToken = typeof req.body.access_token === 'string' ? req.body.access_token.trim() : '';
    const requestedRole: UserRole =
      req.body.role === 'shop_owner'
        ? 'shop_owner'
        : req.body.role === 'driver'
        ? 'driver'
        : 'customer';

    if (!accessToken) {
      res.status(400).json({ error: 'Supabase access token is required.' });
      return;
    }

    const supabaseUrl = (
      process.env.SUPABASE_URL ||
      process.env.VITE_SUPABASE_URL ||
      'https://ggryvhtcgdfwiwztdkpa.supabase.co'
    )
      .trim()
      .replace(/\/+$/, '');
    const supabaseKey = (
      process.env.SUPABASE_PUBLISHABLE_KEY ||
      process.env.SUPABASE_ANON_KEY ||
      process.env.VITE_SUPABASE_ANON_KEY ||
      'sb_publishable_WMCLvsijT2aakkv3TP9vsQ_xUWYAPxV'
    ).trim();

    let supaUser: {
      id?: string;
      email?: string;
      phone?: string;
      user_metadata?: Record<string, unknown>;
    } | null = null;

    try {
      const verifyRes = await fetch(`${supabaseUrl}/auth/v1/user`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          apikey: supabaseKey,
        },
      });
      if (!verifyRes.ok) {
        res.status(401).json({ error: 'Invalid or expired Supabase session. Please sign in again.' });
        return;
      }
      supaUser = (await verifyRes.json()) as {
        id?: string;
        email?: string;
        phone?: string;
        user_metadata?: Record<string, unknown>;
      };
    } catch {
      res.status(502).json({ error: 'Unable to verify authentication with Supabase.' });
      return;
    }

    const email = sanitizeText(supaUser?.email, 120).toLowerCase();
    if (!email) {
      res.status(400).json({ error: 'Authenticated account does not have an email address.' });
      return;
    }

    const meta = supaUser?.user_metadata || {};
    const metaName = sanitizeText(
      (meta.full_name as string) || (meta.name as string) || email.split('@')[0],
      80
    );
    const metaAvatar = sanitizeText((meta.avatar_url as string) || (meta.picture as string) || '', 300);

    let user = (await db.get(
      'SELECT id, name, email, phone, role, avatar_url, created_at FROM users WHERE lower(email) = ?',
      email
    )) as AuthUser | undefined;

    if (user) {
      if (requestedRole === 'shop_owner' && user.role === 'customer') {
        await db.run('UPDATE users SET role = ? WHERE id = ?', 'shop_owner', user.id);
        user = { ...user, role: 'shop_owner' };
      } else if (requestedRole === 'driver' && user.role === 'customer') {
        await db.run('UPDATE users SET role = ? WHERE id = ?', 'driver', user.id);
        user = { ...user, role: 'driver' };
      } else if (user.role === 'driver' && requestedRole !== 'driver') {
        res.status(403).json({ error: 'This email belongs to a driver account.' });
        return;
      }
      if (metaAvatar && !user.avatar_url) {
        await db.run('UPDATE users SET avatar_url = ? WHERE id = ?', metaAvatar, user.id);
        user = { ...user, avatar_url: metaAvatar };
      }
    } else {
      const id = `usr_${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      const rawPhone = sanitizeText(supaUser?.phone, 24);
      const phoneTaken = rawPhone ? await db.get('SELECT id FROM users WHERE phone = ?', rawPhone) : undefined;
      const uniquePhone = rawPhone && !phoneTaken ? rawPhone : `pending_${crypto.randomUUID().slice(0, 10)}`;
      const passwordHash = bcrypt.hashSync(crypto.randomBytes(24).toString('hex'), 10);

      try {
        await db.run(
          `
          INSERT INTO users (id, name, email, phone, password_hash, role, avatar_url, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `,
          id,
          metaName || 'ZapLocal User',
          email,
          uniquePhone,
          passwordHash,
          requestedRole,
          metaAvatar,
          now
        );

        await db.run(
          `
          INSERT INTO customer_addresses (id, customer_id, label, address_line, landmark, lat, lng, is_default, created_at)
          VALUES (?, ?, 'Home', '100ft Road, Indiranagar, Bengaluru', 'Near Main Junction', 12.9765, 77.6395, 1, ?)
        `,
          `addr_${crypto.randomUUID().slice(0, 10)}`,
          id,
          now
        );

        user = {
          id,
          name: metaName || 'ZapLocal User',
          email,
          phone: uniquePhone,
          role: requestedRole,
          avatar_url: metaAvatar,
          created_at: now,
        };
      } catch {
        // Handle concurrent OAuth callback exchange cleanly by re-fetching existing user
        const raced = (await db.get(
          'SELECT id, name, email, phone, role, avatar_url, created_at FROM users WHERE lower(email) = ?',
          email
        )) as AuthUser | undefined;
        if (!raced) {
          throw new Error('Failed to create user account.');
        }
        user = raced;
        if (requestedRole === 'shop_owner' && user.role === 'customer') {
          await db.run('UPDATE users SET role = ? WHERE id = ?', 'shop_owner', user.id);
          user = { ...user, role: 'shop_owner' };
        }
      }
    }

    const token = signToken(user);
    setSessionCookie(res, token);
    const shop = user.role === 'shop_owner' ? await db.get('SELECT * FROM shops WHERE owner_id = ?', user.id) : null;
    const driver = user.role === 'driver' ? await db.get('SELECT * FROM drivers WHERE user_id = ?', user.id) : null;
    res.json({ token, user, shop, driver });
  }));

  router.patch('/auth/profile', authenticate, asyncHandler(async (req: AuthedRequest, res) => {
    const name = sanitizeText(req.body.name, 80);
    const phone = sanitizeText(req.body.phone, 24);
    const avatarUrl = req.body.avatar_url !== undefined ? sanitizeImageUrl(req.body.avatar_url, '') : undefined;
    if (!name || !phone) {
      res.status(400).json({ error: 'Name and phone are required.' });
      return;
    }
    try {
      if (avatarUrl !== undefined) {
        await db.run('UPDATE users SET name = ?, phone = ?, avatar_url = ? WHERE id = ?', name, phone, avatarUrl, req.user!.id);
      } else {
        await db.run('UPDATE users SET name = ?, phone = ? WHERE id = ?', name, phone, req.user!.id);
      }
      const updated = await db.get('SELECT id, name, email, phone, role, avatar_url, created_at FROM users WHERE id = ?', req.user!.id);
      res.json({ user: updated });
    } catch {
      res.status(409).json({ error: 'That mobile number is already used by another account.' });
    }
  }));

  // ---------------- CUSTOMER DISCOVERY ----------------
  router.get('/categories', asyncHandler(async (_req, res) => {
    const categories = await db.all(`
      SELECT c.*,
        (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.is_available = 1) as product_count
      FROM categories c
      ORDER BY c.sort_order ASC, c.name ASC
    `);
    res.json({ categories });
  }));

  router.get('/shops', asyncHandler(async (req, res) => {
    const lat = req.query.lat ? Number(req.query.lat) : null;
    const lng = req.query.lng ? Number(req.query.lng) : null;
    const search = sanitizeText(req.query.search, 100).toLowerCase();
    const category = sanitizeText(req.query.category, 60).toLowerCase();

    const rows = await db.all(`
      SELECT s.*,
        (SELECT COUNT(*) FROM products p WHERE p.shop_id = s.id AND p.is_available = 1 AND p.stock_qty > 0) as product_count
      FROM shops s
      ORDER BY s.rating DESC
    `) as Array<Record<string, unknown>>;

    const enriched = rows
      .map((shop): Record<string, unknown> => {
        const dist =
          lat !== null && lng !== null
            ? haversineKm(lat, lng, Number(shop.lat), Number(shop.lng))
            : 1.4;
        const radius = Number(shop.delivery_radius_km) || 8.0;
        const can_deliver = dist <= radius;
        const dynamic_eta = Math.max(8, Math.round(dist * 3.5 + 7));
        return {
          ...shop,
          distance_km: dist,
          can_deliver,
          eta_mins: lat !== null && lng !== null ? dynamic_eta : shop.eta_mins,
        };
      })
      .filter((shop) => {
        if (lat !== null && lng !== null && !shop.can_deliver) return false;
        if (search && !String(shop.name).toLowerCase().includes(search) && !String(shop.category).toLowerCase().includes(search)) {
          return false;
        }
        if (category && category !== 'all' && !String(shop.category).toLowerCase().includes(category)) {
          return false;
        }
        return true;
      });

    res.json({ shops: enriched });
  }));

  router.get('/shops/:id', optionalAuthenticate, asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT * FROM shops WHERE id = ?', req.params.id) as Record<string, unknown> | undefined;
    if (!shop) {
      res.status(404).json({ error: 'Shop not found.' });
      return;
    }

    const products = await db.all(`
      SELECT p.*, c.name as category_name, c.slug as category_slug
      FROM products p
      JOIN categories c ON p.category_id = c.id
      WHERE p.shop_id = ?
      ORDER BY p.sales_count DESC
    `, shop.id);

    const today = new Date().toISOString().slice(0, 10);
    const coupons = req.user
      ? await db.all(`
          SELECT * FROM coupons
          WHERE shop_id = ? AND is_active = 1 AND expiry_date >= ? AND used_count < usage_limit
            AND (type = 'general' OR target_customer_id = ?)
        `, shop.id, today, req.user.id)
      : await db.all(`
          SELECT * FROM coupons
          WHERE shop_id = ? AND is_active = 1 AND expiry_date >= ? AND used_count < usage_limit AND type = 'general'
        `, shop.id, today);

    const reviews = await db.all(`
      SELECT r.*, u.name as customer_name
      FROM reviews r
      JOIN users u ON r.customer_id = u.id
      WHERE r.shop_id = ?
      ORDER BY r.created_at DESC
      LIMIT 15
    `, shop.id);

    res.json({ shop, products, coupons, reviews });
  }));

  router.get('/products', asyncHandler(async (req, res) => {
    const search = sanitizeText(req.query.search, 100).toLowerCase();
    const categorySlug = sanitizeText(req.query.category, 60);
    const shopId = sanitizeText(req.query.shop_id, 60);
    const lat = req.query.lat ? Number(req.query.lat) : null;
    const lng = req.query.lng ? Number(req.query.lng) : null;

    let sql = `
      SELECT p.*, c.name as category_name, c.slug as category_slug,
        s.name as shop_name, s.is_open as shop_is_open, s.eta_mins as shop_eta_mins,
        s.lat as shop_lat, s.lng as shop_lng, s.delivery_radius_km as shop_radius
      FROM products p
      JOIN categories c ON p.category_id = c.id
      JOIN shops s ON p.shop_id = s.id
      WHERE p.is_available = 1
    `;
    const params: unknown[] = [];

    if (categorySlug && categorySlug !== 'all') {
      sql += ' AND c.slug = ?';
      params.push(categorySlug);
    }
    if (shopId) {
      sql += ' AND p.shop_id = ?';
      params.push(shopId);
    }
    if (search) {
      sql += ' AND (lower(p.name) LIKE ? OR lower(p.description) LIKE ? OR lower(s.name) LIKE ?)';
      const like = `%${search}%`;
      params.push(like, like, like);
    }
    sql += ' ORDER BY p.sales_count DESC';

    const rows = await db.all(sql, ...params) as Array<Record<string, unknown>>;
    const filtered = rows.filter((row) => {
      if (lat !== null && lng !== null) {
        const dist = haversineKm(lat, lng, Number(row.shop_lat), Number(row.shop_lng));
        return dist <= (Number(row.shop_radius) || 8);
      }
      return true;
    });

    res.json({ products: filtered });
  }));

  // ---------------- CUSTOMER ADDRESSES & WISHLIST ----------------
  router.get('/addresses', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const addresses = await db.all('SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, created_at DESC', req.user!.id);
    res.json({ addresses });
  }));

  router.post('/addresses', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const label = sanitizeText(req.body.label, 40) || 'Home';
    const address_line = sanitizeText(req.body.address_line, 240);
    const landmark = sanitizeText(req.body.landmark, 120);
    const lat = Number(req.body.lat) || 12.9765;
    const lng = Number(req.body.lng) || 77.6395;
    const is_default = req.body.is_default ? 1 : 0;

    if (!address_line) {
      res.status(400).json({ error: 'Delivery address line is required.' });
      return;
    }

    const id = `addr_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    if (is_default) {
      await db.run('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?', req.user!.id);
    }
    await db.run(`
      INSERT INTO customer_addresses (id, customer_id, label, address_line, landmark, lat, lng, is_default, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, id, req.user!.id, label, address_line, landmark, lat, lng, is_default, now);

    const address = await db.get('SELECT * FROM customer_addresses WHERE id = ?', id);
    res.status(201).json({ address });
  }));

  router.patch('/addresses/:id/default', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const addr = await db.get('SELECT * FROM customer_addresses WHERE id = ? AND customer_id = ?', req.params.id, req.user!.id);
    if (!addr) {
      res.status(404).json({ error: 'Address not found.' });
      return;
    }
    await db.run('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?', req.user!.id);
    await db.run('UPDATE customer_addresses SET is_default = 1 WHERE id = ?', req.params.id);
    res.json({ ok: true });
  }));

  router.delete('/addresses/:id', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    await db.run('DELETE FROM customer_addresses WHERE id = ? AND customer_id = ?', req.params.id, req.user!.id);
    res.json({ ok: true });
  }));

  router.get('/wishlist', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const items = await db.all(`
      SELECT w.id as wishlist_id, p.*, s.name as shop_name, c.name as category_name
      FROM wishlists w
      JOIN products p ON w.product_id = p.id
      JOIN shops s ON p.shop_id = s.id
      JOIN categories c ON p.category_id = c.id
      WHERE w.customer_id = ?
      ORDER BY w.created_at DESC
    `, req.user!.id);
    res.json({ wishlist: items });
  }));

  router.post('/wishlist/toggle', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const productId = sanitizeText(req.body.product_id, 60);
    if (!productId) {
      res.status(400).json({ error: 'Product ID required.' });
      return;
    }
    const existing = await db.get('SELECT id FROM wishlists WHERE customer_id = ? AND product_id = ?', req.user!.id, productId) as { id: string } | undefined;
    if (existing) {
      await db.run('DELETE FROM wishlists WHERE id = ?', existing.id);
      res.json({ wishlisted: false });
    } else {
      await db.run('INSERT INTO wishlists (id, customer_id, product_id, created_at) VALUES (?, ?, ?, ?)', `wsh_${crypto.randomUUID().slice(0, 10)}`,
        req.user!.id,
        productId,
        new Date().toISOString());
      res.json({ wishlisted: true });
    }
  }));

  // ---------------- COUPONS (CUSTOMER) ----------------
  router.get('/coupons/my', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const today = new Date().toISOString().slice(0, 10);
    const coupons = await db.all(`
      SELECT c.*, s.name as shop_name,
        (SELECT COUNT(*) FROM coupon_redemptions cr WHERE cr.coupon_id = c.id AND cr.customer_id = ?) as my_redemptions
      FROM coupons c
      JOIN shops s ON c.shop_id = s.id
      WHERE c.is_active = 1 AND c.expiry_date >= ? AND c.used_count < c.usage_limit
        AND (c.type = 'general' OR c.target_customer_id = ?)
      ORDER BY CASE WHEN c.type = 'personalized' THEN 0 ELSE 1 END, c.discount_percent DESC
    `, req.user!.id, today, req.user!.id);

    res.json({ coupons });
  }));

  router.post('/coupons/validate', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const code = sanitizeText(req.body.code, 40).toUpperCase();
    const shopId = sanitizeText(req.body.shop_id, 60);
    const subtotal = Number(req.body.subtotal) || 0;

    if (!code || !shopId) {
      res.status(400).json({ error: 'Coupon code and shop are required.' });
      return;
    }

    const coupon = await db.get('SELECT * FROM coupons WHERE upper(code) = ? AND shop_id = ?', code, shopId) as
      | Record<string, unknown>
      | undefined;

    if (!coupon) {
      res.status(404).json({ error: `Coupon "${code}" is not valid for this shop.` });
      return;
    }
    if (!coupon.is_active) {
      res.status(400).json({ error: 'This coupon has been deactivated by the shop.' });
      return;
    }
    const today = new Date().toISOString().slice(0, 10);
    if (String(coupon.expiry_date) < today) {
      res.status(400).json({ error: 'This coupon has expired.' });
      return;
    }
    if (Number(coupon.used_count) >= Number(coupon.usage_limit)) {
      res.status(400).json({ error: 'This coupon has reached its maximum usage limit.' });
      return;
    }
    if (coupon.type === 'personalized' && coupon.target_customer_id !== req.user!.id) {
      res.status(403).json({ error: 'This personalized coupon is assigned exclusively to another customer.' });
      return;
    }
    if (subtotal < Number(coupon.min_order_value)) {
      res.status(400).json({
        error: `Add ₹${Math.ceil(Number(coupon.min_order_value) - subtotal)} more to meet the ₹${coupon.min_order_value} minimum order for ${code}.`,
      });
      return;
    }

    const rawDiscount = (subtotal * Number(coupon.discount_percent)) / 100;
    const discountAmount = Math.min(Math.round(rawDiscount * 100) / 100, Number(coupon.max_discount));

    res.json({
      valid: true,
      coupon,
      discount_amount: discountAmount,
    });
  }));

  // ---------------- PAYMENTS & ORDERS (CUSTOMER) ----------------
  router.get('/payments/history', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const payments = await db.all(`
      SELECT p.*, o.order_code, s.name as shop_name
      FROM payments p
      JOIN orders o ON p.order_id = o.id
      JOIN shops s ON o.shop_id = s.id
      WHERE p.customer_id = ?
      ORDER BY p.created_at DESC
    `, req.user!.id);
    res.json({ payments });
  }));

  router.post('/payments/razorpay-order', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const amount = Number(req.body.amount);
    if (!amount || amount <= 0) {
      res.status(400).json({ error: 'Valid payment amount required.' });
      return;
    }
    const keyId = process.env.RAZORPAY_KEY_ID || '';
    const keySecret = process.env.RAZORPAY_KEY_SECRET || '';

    if (keyId && keySecret) {
      try {
        const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            Authorization: `Basic ${auth}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            amount: Math.round(amount * 100),
            currency: 'INR',
            receipt: `rcpt_${Date.now()}`,
          }),
        });
        if (rzpRes.ok) {
          const data = (await rzpRes.json()) as { id: string; amount: number; currency: string };
          res.json({ mode: 'live', key_id: keyId, razorpay_order_id: data.id, amount: data.amount, currency: data.currency });
          return;
        }
      } catch {
        // Fallback cleanly to sandbox checkout if external Razorpay API unreachable
      }
    }

    res.json({
      mode: 'sandbox',
      razorpay_order_id: `rzp_ord_${crypto.randomUUID().slice(0, 12)}`,
      amount: Math.round(amount * 100),
      currency: 'INR',
    });
  }));

  router.post('/orders', authenticate, orderLimiter, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shopId = sanitizeText(req.body.shop_id, 60);
    const itemsInput = Array.isArray(req.body.items) ? req.body.items : [];
    const couponCode = sanitizeText(req.body.coupon_code, 40).toUpperCase();
    const paymentMethod = (req.body.payment_method as PaymentMethod) || 'cod';
    const paymentRef = sanitizeText(req.body.payment_ref, 120);
    const razorpayOrderId = sanitizeText(req.body.razorpay_order_id, 120);
    const razorpayPaymentId = sanitizeText(req.body.razorpay_payment_id, 120);
    const razorpaySignature = sanitizeText(req.body.razorpay_signature, 200);
    const deliveryAddress = sanitizeText(req.body.delivery_address, 300);
    const deliveryLat = Number.isFinite(Number(req.body.delivery_lat)) ? Number(req.body.delivery_lat) : 12.9784;
    const deliveryLng = Number.isFinite(Number(req.body.delivery_lng)) ? Number(req.body.delivery_lng) : 77.6408;
    const customerPhone = sanitizeText(req.body.customer_phone, 24) || req.user!.phone;

    if (!shopId || itemsInput.length === 0 || itemsInput.length > 50 || !deliveryAddress) {
      res.status(400).json({ error: 'Shop, valid cart items (1-50), and delivery address are required.' });
      return;
    }
    if (!['cod', 'upi', 'razorpay'].includes(paymentMethod)) {
      res.status(400).json({ error: 'Unsupported payment method.' });
      return;
    }

    // Verify Razorpay cryptographic signature whenever live Razorpay credentials are configured
    const rzpSecret = process.env.RAZORPAY_KEY_SECRET || '';
    const rzpKeyId = process.env.RAZORPAY_KEY_ID || '';
    let verifiedLivePayment = false;
    if (paymentMethod === 'razorpay' && rzpKeyId && rzpSecret) {
      if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
        res.status(400).json({ error: 'Missing Razorpay payment signature fields.' });
        return;
      }
      const expectedSig = crypto
        .createHmac('sha256', rzpSecret)
        .update(`${razorpayOrderId}|${razorpayPaymentId}`)
        .digest('hex');
      const sigOk =
        expectedSig.length === razorpaySignature.length &&
        crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(razorpaySignature));
      if (!sigOk) {
        res.status(400).json({ error: 'Invalid Razorpay payment signature.' });
        return;
      }
      verifiedLivePayment = true;
    }

    const shop = await db.get('SELECT * FROM shops WHERE id = ?', shopId) as Record<string, unknown> | undefined;
    if (!shop) {
      res.status(404).json({ error: 'Selected shop not found.' });
      return;
    }
    if (!shop.is_open) {
      res.status(400).json({ error: `${shop.name} is currently closed and not accepting orders.` });
      return;
    }

    try {
      const createdOrderId = await db.transaction(async (tx) => {
        let subtotal = 0;
        const resolvedItems: Array<{
          product_id: string;
          product_name: string;
          variant: string;
          quantity: number;
          unit_price: number;
          original_price: number;
          total_price: number;
        }> = [];

        for (const rawItem of itemsInput) {
          const productId = sanitizeText(rawItem.product_id, 60);
          const qty = Number(rawItem.quantity);
          const variant = sanitizeText(rawItem.variant, 60);
          if (!productId || !Number.isInteger(qty) || qty < 1 || qty > 100) {
            throw new Error('Invalid cart item quantity (must be between 1 and 100).');
          }

          const product = await tx.get('SELECT * FROM products WHERE id = ? AND shop_id = ?', productId, shopId) as Record<string, unknown> | undefined;

          if (!product) {
            throw new Error('One or more items do not belong to the selected shop.');
          }
          if (!product.is_available) {
            throw new Error(`${product.name} is currently unavailable.`);
          }

          // Atomic stock decrement inside transaction preventing race conditions / negative stock
          const stockResult = await tx.run(`
              UPDATE products
              SET stock_qty = stock_qty - ?, sales_count = sales_count + ?
              WHERE id = ? AND stock_qty >= ?
            `, qty, qty, productId, qty);

          if (stockResult.changes === 0) {
            throw new Error(`Insufficient stock for ${product.name} (only ${product.stock_qty} left).`);
          }

          const unitPrice = Number(product.selling_price);
          const lineTotal = Math.round(unitPrice * qty * 100) / 100;
          subtotal += lineTotal;

          resolvedItems.push({
            product_id: productId,
            product_name: String(product.name),
            variant,
            quantity: qty,
            unit_price: unitPrice,
            original_price: Number(product.original_price),
            total_price: lineTotal,
          });
        }

        subtotal = Math.round(subtotal * 100) / 100;
        let discountAmount = 0;
        let couponId: string | null = null;

        if (couponCode) {
          const coupon = await tx.get('SELECT * FROM coupons WHERE upper(code) = ? AND shop_id = ?', couponCode, shopId) as Record<string, unknown> | undefined;

          if (!coupon || !coupon.is_active) {
            throw new Error(`Coupon ${couponCode} is invalid or inactive.`);
          }
          const today = new Date().toISOString().slice(0, 10);
          if (String(coupon.expiry_date) < today) {
            throw new Error(`Coupon ${couponCode} has expired.`);
          }
          if (coupon.type === 'personalized' && coupon.target_customer_id !== req.user!.id) {
            throw new Error(`Coupon ${couponCode} is exclusively assigned to another customer.`);
          }
          if (subtotal < Number(coupon.min_order_value)) {
            throw new Error(`Minimum order ₹${coupon.min_order_value} required for ${couponCode}.`);
          }

          const couponInc = await tx.run('UPDATE coupons SET used_count = used_count + 1 WHERE id = ? AND is_active = 1 AND used_count < usage_limit', coupon.id);
          if (couponInc.changes === 0) {
            throw new Error(`Coupon ${couponCode} usage limit reached.`);
          }

          const rawDiscount = (subtotal * Number(coupon.discount_percent)) / 100;
          discountAmount = Math.min(Math.round(rawDiscount * 100) / 100, Number(coupon.max_discount));
          couponId = String(coupon.id);
        }

        const deliveryFee = subtotal >= 299 ? 0 : 25;
        const taxAmount = Math.round((subtotal - discountAmount) * 0.05 * 100) / 100;
        const finalAmount = Math.max(0, Math.round((subtotal - discountAmount + deliveryFee + taxAmount) * 100) / 100);

        const orderId = `ord_${crypto.randomUUID().slice(0, 12)}`;
        const orderCode = `ZAP-${crypto.randomInt(1000, 10000)}`;
        const now = new Date().toISOString();
        const paymentStatus = verifiedLivePayment
          ? 'paid'
          : paymentMethod === 'cod' || process.env.NODE_ENV === 'production'
          ? 'pending'
          : 'paid';
        const txRef = razorpayPaymentId || paymentRef || (paymentMethod === 'cod' ? `cod_${orderCode}` : `${paymentMethod}_${crypto.randomUUID().slice(0, 10)}`);

        await tx.run(`
          INSERT INTO orders (
            id, order_code, customer_id, shop_id, driver_id, subtotal, delivery_fee,
            tax_amount, discount_amount, coupon_id, coupon_code, final_amount,
            payment_method, payment_status, razorpay_payment_id, order_status,
            delivery_address, delivery_lat, delivery_lng, customer_phone,
            delivery_proof_url, proof_verified, driver_accepted, created_at, updated_at
          ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed', ?, ?, ?, ?, '', 0, 0, ?, ?)
        `, orderId,
          orderCode,
          req.user!.id,
          shopId,
          subtotal,
          deliveryFee,
          taxAmount,
          discountAmount,
          couponId,
          couponCode,
          finalAmount,
          paymentMethod,
          paymentStatus,
          txRef,
          deliveryAddress,
          deliveryLat,
          deliveryLng,
          customerPhone,
          now,
          now);

        for (const item of resolvedItems) {
          await tx.run(
            `
          INSERT INTO order_items (id, order_id, product_id, product_name, variant, quantity, unit_price, original_price, total_price)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `,
            `oi_${crypto.randomUUID().slice(0, 10)}`,
            orderId,
            item.product_id,
            item.product_name,
            item.variant,
            item.quantity,
            item.unit_price,
            item.original_price,
            item.total_price
          );
        }

        if (couponId) {
          await tx.run(`
            INSERT INTO coupon_redemptions (id, coupon_id, customer_id, order_id, redeemed_at)
            VALUES (?, ?, ?, ?, ?)
          `, `cr_${crypto.randomUUID().slice(0, 10)}`, couponId, req.user!.id, orderId, now);
        }

        await tx.run(`
          INSERT INTO payments (id, order_id, customer_id, amount, method, status, transaction_ref, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `, `pay_${crypto.randomUUID().slice(0, 10)}`,
          orderId,
          req.user!.id,
          finalAmount,
          paymentMethod,
          paymentStatus,
          txRef,
          now);

        return orderId;
      });

      const hydrated = (await hydrateOrder(createdOrderId))!;
      await notifyUser({
        userId: String(shop.owner_id),
        role: 'shop_owner',
        title: `New Order ${hydrated.order_code}`,
        message: `${req.user!.name} placed an order worth ₹${hydrated.final_amount}.`,
        type: 'order_new',
        relatedOrderId: createdOrderId,
      });

      const io = getSocketServer();
      if (io) {
        io.to(`user:${shop.owner_id}`).emit('order:created', hydrated);
      }

      res.status(201).json({ order: hydrated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to place order.' });
    }
  }));

  router.get('/orders/my', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const rows = await db.all('SELECT id FROM orders WHERE customer_id = ? ORDER BY created_at DESC', req.user!.id) as Array<{ id: string }>;
    const orders = (await Promise.all(rows.map((r) => hydrateOrder(r.id)))).filter(Boolean);
    res.json({ orders });
  }));

  router.get('/orders/:id', authenticate, asyncHandler(async (req: AuthedRequest, res) => {
    const order = await hydrateOrder(req.params.id) as Record<string, unknown> | null;
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }

    const user = req.user!;
    const isCustomer = order.customer_id === user.id;
    const isShopOwner = order.shop_owner_id === user.id;
    const isAssignedDriver = order.driver_user_id === user.id;

    if (!isCustomer && !isShopOwner && !isAssignedDriver) {
      res.status(403).json({ error: 'You are not authorized to view this order.' });
      return;
    }

    res.json({ order });
  }));

  router.post('/orders/:id/review', authenticate, requireRole('customer', 'shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const order = await db.get('SELECT * FROM orders WHERE id = ? AND customer_id = ?', req.params.id, req.user!.id) as Record<string, unknown> | undefined;

    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (order.order_status !== 'delivered') {
      res.status(400).json({ error: 'Reviews can only be submitted after delivery.' });
      return;
    }

    const rating = Math.min(5, Math.max(1, Math.round(Number(req.body.rating) || 5)));
    const comment = sanitizeText(req.body.comment, 300) || 'Great instant delivery!';
    const existing = await db.get('SELECT id FROM reviews WHERE order_id = ?', order.id);
    if (existing) {
      res.status(409).json({ error: 'You have already reviewed this order.' });
      return;
    }

    await db.run(`
      INSERT INTO reviews (id, shop_id, customer_id, order_id, rating, comment, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, `rev_${crypto.randomUUID().slice(0, 10)}`, order.shop_id, req.user!.id, order.id, rating, comment, new Date().toISOString());

    const avgRow = await db.get('SELECT AVG(rating) as avg_rating FROM reviews WHERE shop_id = ?', order.shop_id) as {
      avg_rating: number;
    };
    if (avgRow?.avg_rating) {
      await db.run('UPDATE shops SET rating = ? WHERE id = ?', Math.round(avgRow.avg_rating * 10) / 10, order.shop_id);
    }

    res.status(201).json({ ok: true });
  }));

  // ---------------- SHOP OWNER PORTAL ----------------
  router.get('/shop/me', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT * FROM shops WHERE owner_id = ?', req.user!.id) || null;
    res.json({ shop });
  }));

  router.post('/shop/register', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const existing = await db.get('SELECT * FROM shops WHERE owner_id = ?', req.user!.id);
    if (existing) {
      res.status(409).json({ error: 'You already have a registered shop. Use profile update instead.' });
      return;
    }

    const name = sanitizeText(req.body.name, 100);
    const owner_name = sanitizeText(req.body.owner_name, 80) || req.user!.name;
    const phone = sanitizeText(req.body.phone, 24) || req.user!.phone;
    const email = sanitizeText(req.body.email, 120) || req.user!.email;
    const address = sanitizeText(req.body.address, 250);
    const lat = Number(req.body.lat) || 12.9718;
    const lng = Number(req.body.lng) || 77.6412;
    const delivery_radius_km = Math.min(25, Math.max(1, Number(req.body.delivery_radius_km) || 8));
    const image_url = sanitizeImageUrl(req.body.image_url, '/src/assets/images/shop_fresh_mart_1795780229918.jpg');
    const opening_hours = sanitizeText(req.body.opening_hours, 10) || '07:00';
    const closing_hours = sanitizeText(req.body.closing_hours, 10) || '23:00';
    const category = sanitizeText(req.body.category, 60) || 'Groceries & Produce';
    const bank_account_name = sanitizeText(req.body.bank_account_name, 100);
    const bank_account_number = sanitizeText(req.body.bank_account_number, 40);
    const bank_ifsc = sanitizeText(req.body.bank_ifsc, 20);

    if (!name || !address) {
      res.status(400).json({ error: 'Shop name and address are required.' });
      return;
    }

    const id = `shop_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    await db.run(`
      INSERT INTO shops (
        id, owner_id, name, owner_name, phone, email, address, lat, lng,
        delivery_radius_km, image_url, opening_hours, closing_hours, is_open,
        category, rating, eta_mins, bank_account_name, bank_account_number, bank_ifsc, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 4.8, 12, ?, ?, ?, ?)
    `, id,
      req.user!.id,
      name,
      owner_name,
      phone,
      email,
      address,
      lat,
      lng,
      delivery_radius_km,
      image_url,
      opening_hours,
      closing_hours,
      category,
      bank_account_name,
      bank_account_number,
      bank_ifsc,
      now);

    const shop = await db.get('SELECT * FROM shops WHERE id = ?', id);
    res.status(201).json({ shop });
  }));

  router.put('/shop/profile', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT * FROM shops WHERE owner_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!shop) {
      res.status(404).json({ error: 'Please register your shop first.' });
      return;
    }

    await db.run(`
      UPDATE shops SET
        name = ?, owner_name = ?, phone = ?, email = ?, address = ?,
        lat = ?, lng = ?, delivery_radius_km = ?, image_url = ?,
        opening_hours = ?, closing_hours = ?, is_open = ?, category = ?,
        bank_account_name = ?, bank_account_number = ?, bank_ifsc = ?
      WHERE id = ?
    `, sanitizeText(req.body.name, 100) || shop.name,
      sanitizeText(req.body.owner_name, 80) || shop.owner_name,
      sanitizeText(req.body.phone, 24) || shop.phone,
      sanitizeText(req.body.email, 120) || shop.email,
      sanitizeText(req.body.address, 250) || shop.address,
      req.body.lat !== undefined ? Number(req.body.lat) : shop.lat,
      req.body.lng !== undefined ? Number(req.body.lng) : shop.lng,
      req.body.delivery_radius_km !== undefined ? Number(req.body.delivery_radius_km) : shop.delivery_radius_km,
      sanitizeImageUrl(req.body.image_url, String(shop.image_url)),
      sanitizeText(req.body.opening_hours, 10) || shop.opening_hours,
      sanitizeText(req.body.closing_hours, 10) || shop.closing_hours,
      req.body.is_open !== undefined ? (req.body.is_open ? 1 : 0) : shop.is_open,
      sanitizeText(req.body.category, 60) || shop.category,
      req.body.bank_account_name !== undefined ? sanitizeText(req.body.bank_account_name, 100) : shop.bank_account_name,
      req.body.bank_account_number !== undefined ? sanitizeText(req.body.bank_account_number, 40) : shop.bank_account_number,
      req.body.bank_ifsc !== undefined ? sanitizeText(req.body.bank_ifsc, 20) : shop.bank_ifsc,
      shop.id);

    const updated = await db.get('SELECT * FROM shops WHERE id = ?', shop.id);
    const io = getSocketServer();
    if (io) io.emit('shop:updated', { shopId: shop.id, shop: updated });
    res.json({ shop: updated });
  }));

  router.get('/shop/customers', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.json({ customers: [] });
      return;
    }
    const customers = await db.all(
      `SELECT DISTINCT u.id, u.name, u.phone, u.created_at
       FROM users u
       JOIN orders o ON o.customer_id = u.id
       WHERE o.shop_id = ?
       ORDER BY u.name ASC`,
      shop.id
    );
    res.json({ customers });
  }));

  router.get('/shop/products', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.json({ products: [] });
      return;
    }
    const products = await db.all(`
      SELECT p.*, c.name as category_name
      FROM products p
      JOIN categories c ON p.category_id = c.id
      WHERE p.shop_id = ?
      ORDER BY p.created_at DESC
    `, shop.id);
    res.json({ products });
  }));

  router.post('/shop/products', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.status(400).json({ error: 'Register your shop before adding products.' });
      return;
    }

    const name = sanitizeText(req.body.name, 120);
    const description = sanitizeText(req.body.description, 500);
    const category_id = sanitizeText(req.body.category_id, 60) || 'cat_produce';
    const selling_price = Number(req.body.selling_price);
    const rawOrig = req.body.original_price !== undefined ? Number(req.body.original_price) : selling_price;
    const original_price = Number.isFinite(rawOrig) && rawOrig >= selling_price ? rawOrig : selling_price;
    const stock_qty = Math.min(100000, Math.max(0, Math.floor(Number(req.body.stock_qty) || 0)));
    const is_available = req.body.is_available === false ? 0 : 1;
    const variants = Array.isArray(req.body.variants)
      ? req.body.variants.map((v: unknown) => sanitizeText(v, 60)).filter(Boolean).slice(0, 10)
      : ['Standard Pack'];
    const rawImages = Array.isArray(req.body.images)
      ? req.body.images.map((u: unknown) => sanitizeImageUrl(u)).filter(Boolean).slice(0, 6)
      : [];
    const images = rawImages.length > 0 ? rawImages : ['/src/assets/images/product_avocado_produce_1795780230100.jpg'];

    if (!name || !Number.isFinite(selling_price) || selling_price <= 0 || selling_price > 1000000) {
      res.status(400).json({ error: 'Product name and valid selling price (greater than 0) are required.' });
      return;
    }

    const id = `prod_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    await db.run(`
      INSERT INTO products (
        id, shop_id, category_id, name, description, selling_price, original_price,
        stock_qty, is_available, variants_json, images_json, sales_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `, id,
      shop.id,
      category_id,
      name,
      description,
      selling_price,
      Math.max(selling_price, original_price),
      stock_qty,
      is_available,
      JSON.stringify(variants),
      JSON.stringify(images),
      now);

    const product = await db.get('SELECT * FROM products WHERE id = ?', id);
    const io = getSocketServer();
    if (io) io.emit('catalog:updated', { action: 'created', shopId: shop.id, productId: id });
    res.status(201).json({ product });
  }));

  router.put('/shop/products/:id', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }
    const existing = await db.get('SELECT * FROM products WHERE id = ? AND shop_id = ?', req.params.id, shop.id) as
      | Record<string, unknown>
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Product not found in your shop.' });
      return;
    }

    const selling_price = req.body.selling_price !== undefined ? Number(req.body.selling_price) : Number(existing.selling_price);
    const original_price = req.body.original_price !== undefined ? Number(req.body.original_price) : Number(existing.original_price);
    if (!Number.isFinite(selling_price) || selling_price <= 0 || selling_price > 1000000) {
      res.status(400).json({ error: 'Selling price must be a positive number.' });
      return;
    }
    const safeOriginal = Number.isFinite(original_price) && original_price >= selling_price ? original_price : selling_price;
    const safeStock =
      req.body.stock_qty !== undefined
        ? Math.min(100000, Math.max(0, Math.floor(Number(req.body.stock_qty) || 0)))
        : existing.stock_qty;
    const safeVariants = Array.isArray(req.body.variants)
      ? JSON.stringify(req.body.variants.map((v: unknown) => sanitizeText(v, 60)).filter(Boolean).slice(0, 10))
      : existing.variants_json;
    const safeImages = Array.isArray(req.body.images)
      ? JSON.stringify(req.body.images.map((u: unknown) => sanitizeImageUrl(u)).filter(Boolean).slice(0, 6))
      : existing.images_json;

    await db.run(`
      UPDATE products SET
        name = ?, description = ?, category_id = ?, selling_price = ?, original_price = ?,
        stock_qty = ?, is_available = ?, variants_json = ?, images_json = ?
      WHERE id = ? AND shop_id = ?
    `, sanitizeText(req.body.name, 120) || existing.name,
      req.body.description !== undefined ? sanitizeText(req.body.description, 500) : existing.description,
      sanitizeText(req.body.category_id, 60) || existing.category_id,
      selling_price,
      safeOriginal,
      safeStock,
      req.body.is_available !== undefined ? (req.body.is_available ? 1 : 0) : existing.is_available,
      safeVariants,
      safeImages,
      existing.id,
      shop.id);

    const product = await db.get('SELECT * FROM products WHERE id = ?', existing.id);
    const io = getSocketServer();
    if (io) io.emit('catalog:updated', { action: 'updated', shopId: shop.id, productId: existing.id });
    res.json({ product });
  }));

  router.delete('/shop/products/:id', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }
    const orderItemRef = await db.get('SELECT id FROM order_items WHERE product_id = ? LIMIT 1', req.params.id);
    if (orderItemRef) {
      // Soft-disable if referenced by historical orders
      await db.run('UPDATE products SET is_available = 0, stock_qty = 0 WHERE id = ? AND shop_id = ?', req.params.id, shop.id);
      const io = getSocketServer();
      if (io) io.emit('catalog:updated', { action: 'archived', shopId: shop.id, productId: req.params.id });
      res.json({ ok: true, archived: true });
      return;
    }
    await db.run('DELETE FROM products WHERE id = ? AND shop_id = ?', req.params.id, shop.id);
    const io = getSocketServer();
    if (io) io.emit('catalog:updated', { action: 'deleted', shopId: shop.id, productId: req.params.id });
    res.json({ ok: true });
  }));

  // Shop Owner Category Management
  router.get('/shop/categories', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    const shopId = shop?.id || '';
    const categories = await db.all(`
      SELECT c.*,
        (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) as total_products,
        (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.shop_id = ?) as my_shop_products
      FROM categories c
      ORDER BY c.sort_order ASC, c.name ASC
    `, shopId);
    res.json({ categories });
  }));

  router.post('/shop/categories', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const name = sanitizeText(req.body.name, 60);
    if (name.length < 2) {
      res.status(400).json({ error: 'Category name must be at least 2 characters.' });
      return;
    }

    const baseSlug = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const slug = baseSlug || `cat-${crypto.randomUUID().slice(0, 6)}`;

    const duplicate = await db.get('SELECT id FROM categories WHERE lower(name) = ? OR slug = ?', name.toLowerCase(), slug);
    if (duplicate) {
      res.status(409).json({ error: `Category "${name}" already exists.` });
      return;
    }

    const maxOrderRow = await db.get('SELECT COALESCE(MAX(sort_order), 0) as max_order FROM categories') as {
      max_order: number;
    };
    const id = `cat_${crypto.randomUUID().slice(0, 10)}`;
    await db.run('INSERT INTO categories (id, name, slug, sort_order) VALUES (?, ?, ?, ?)', id,
      name,
      slug,
      (maxOrderRow?.max_order || 0) + 1);

    const category = await db.get('SELECT *, 0 as total_products, 0 as my_shop_products FROM categories WHERE id = ?', id);
    const io = getSocketServer();
    if (io) io.emit('categories:updated', { action: 'created', category });
    res.status(201).json({ category });
  }));

  router.delete('/shop/categories/:id', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    const categoryId = req.params.id;
    const existing = await db.get('SELECT * FROM categories WHERE id = ?', categoryId) as
      | { id: string; name: string }
      | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Category not found.' });
      return;
    }

    const totalCategories = (await db.get('SELECT COUNT(*) as c FROM categories') as { c: number }).c;
    if (Number(totalCategories) <= 1) {
      res.status(400).json({ error: 'At least one category must remain in the platform.' });
      return;
    }

    const otherShopCount = shop
      ? (
          await db.get('SELECT COUNT(*) as c FROM products WHERE category_id = ? AND shop_id != ?', categoryId, shop.id) as { c: number }
        ).c
      : (await db.get('SELECT COUNT(*) as c FROM products WHERE category_id = ?', categoryId) as { c: number }).c;

    if (otherShopCount > 0) {
      res.status(409).json({
        error: `Cannot remove "${existing.name}" because ${otherShopCount} product(s) from other shops use it.`,
      });
      return;
    }

    const myCount = shop
      ? (
          await db.get('SELECT COUNT(*) as c FROM products WHERE category_id = ? AND shop_id = ?', categoryId, shop.id) as { c: number }
        ).c
      : 0;

    const reassignTo = sanitizeText(req.query.reassign_to || req.body?.reassign_to, 60);

    if (myCount > 0 && !reassignTo) {
      res.status(400).json({
        error: `${myCount} of your products use "${existing.name}". Select a replacement category first.`,
        requires_reassign: true,
        my_count: myCount,
      });
      return;
    }

    if (reassignTo) {
      if (reassignTo === categoryId) {
        res.status(400).json({ error: 'Replacement category must be different from the deleted category.' });
        return;
      }
      const targetCat = await db.get('SELECT id FROM categories WHERE id = ?', reassignTo);
      if (!targetCat) {
        res.status(404).json({ error: 'Selected replacement category does not exist.' });
        return;
      }
    }

    await db.transaction(async (tx) => {
      if (myCount > 0 && reassignTo && shop) {
        await tx.run('UPDATE products SET category_id = ? WHERE category_id = ? AND shop_id = ?', reassignTo,
          categoryId,
          shop.id);
      }
      await tx.run('DELETE FROM categories WHERE id = ?', categoryId);
    });

    const io = getSocketServer();
    if (io) io.emit('categories:updated', { action: 'deleted', categoryId });
    res.json({ ok: true });
  }));

  // Shop Owner Coupons
  router.get('/shop/coupons', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.json({ coupons: [] });
      return;
    }
    const coupons = await db.all(`
      SELECT c.*, u.name as target_customer_name, u.email as target_customer_email,
        (SELECT COUNT(*) FROM coupon_redemptions cr WHERE cr.coupon_id = c.id) as redemption_count
      FROM coupons c
      LEFT JOIN users u ON c.target_customer_id = u.id
      WHERE c.shop_id = ?
      ORDER BY c.created_at DESC
    `, shop.id);
    res.json({ coupons });
  }));

  router.post('/shop/coupons', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id, name FROM shops WHERE owner_id = ?', req.user!.id) as
      | { id: string; name: string }
      | undefined;
    if (!shop) {
      res.status(400).json({ error: 'Register your shop before creating coupons.' });
      return;
    }

    const code = sanitizeText(req.body.code, 30).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const type = req.body.type === 'personalized' ? 'personalized' : 'general';
    const target_customer_id = type === 'personalized' ? sanitizeText(req.body.target_customer_id, 60) : null;
    const discount_percent = Math.min(90, Math.max(1, Number(req.body.discount_percent) || 10));
    const max_discount = Math.max(1, Number(req.body.max_discount) || 100);
    const min_order_value = Math.max(0, Number(req.body.min_order_value) || 0);
    const expiry_date = sanitizeText(req.body.expiry_date, 20) || new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const usage_limit = Math.max(1, Math.floor(Number(req.body.usage_limit) || 1));

    if (!code) {
      res.status(400).json({ error: 'Valid alphanumeric coupon code is required.' });
      return;
    }
    if (type === 'personalized' && !target_customer_id) {
      res.status(400).json({ error: 'Please select a registered customer for a personalized coupon.' });
      return;
    }

    const exists = await db.get('SELECT id FROM coupons WHERE shop_id = ? AND upper(code) = ?', shop.id, code);
    if (exists) {
      res.status(409).json({ error: `Coupon code ${code} already exists in your shop.` });
      return;
    }

    const id = `cpn_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    await db.run(`
      INSERT INTO coupons (
        id, shop_id, code, type, target_customer_id, discount_percent,
        max_discount, min_order_value, expiry_date, usage_limit, used_count, is_active, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)
    `, id,
      shop.id,
      code,
      type,
      target_customer_id,
      discount_percent,
      max_discount,
      min_order_value,
      expiry_date,
      usage_limit,
      now);

    if (type === 'personalized' && target_customer_id) {
      await notifyUser({
        userId: target_customer_id,
        role: 'customer',
        title: `Exclusive Offer from ${shop.name}`,
        message: `Use code ${code} for ${discount_percent}% OFF (up to ₹${max_discount}) on orders above ₹${min_order_value}.`,
        type: 'coupon_personalized',
      });
    }

    const coupon = await db.get('SELECT * FROM coupons WHERE id = ?', id);
    res.status(201).json({ coupon });
  }));

  router.patch('/shop/coupons/:id', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }
    await db.run('UPDATE coupons SET is_active = ? WHERE id = ? AND shop_id = ?', req.body.is_active ? 1 : 0,
      req.params.id,
      shop.id);
    res.json({ ok: true });
  }));

  router.delete('/shop/coupons/:id', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }
    await db.run('DELETE FROM coupons WHERE id = ? AND shop_id = ?', req.params.id, shop.id);
    res.json({ ok: true });
  }));

  // Shop Owner Orders & Driver Assignment
  router.get('/shop/orders', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.json({ orders: [] });
      return;
    }
    const rows = await db.all('SELECT id FROM orders WHERE shop_id = ? ORDER BY created_at DESC', shop.id) as Array<{ id: string }>;
    const orders = (await Promise.all(rows.map((r) => hydrateOrder(r.id)))).filter(Boolean);
    res.json({ orders });
  }));

  router.get('/shop/drivers/available', authenticate, requireRole('shop_owner'), asyncHandler(async (_req, res) => {
    const drivers = await db.all(
      "SELECT id, full_name, vehicle_type, vehicle_number, is_online, total_deliveries FROM drivers WHERE verification_status = 'verified' ORDER BY is_online DESC, total_deliveries DESC"
    );
    res.json({ drivers });
  }));

  router.patch('/shop/orders/:id/status', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id, name, owner_id FROM shops WHERE owner_id = ?', req.user!.id) as
      | { id: string; name: string; owner_id: string }
      | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ? AND shop_id = ?', req.params.id, shop.id) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      res.status(404).json({ error: 'Order not found in your shop.' });
      return;
    }

    const nextStatus = sanitizeText(req.body.status, 40) as OrderStatus;
    const allowedShopStatuses = ['accepted', 'preparing', 'ready_for_pickup', 'out_for_delivery', 'delivered', 'rejected', 'cancelled'];
    if (!allowedShopStatuses.includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid shop order status transition.' });
      return;
    }

    const now = new Date().toISOString();
    if (nextStatus === 'rejected' || nextStatus === 'cancelled') {
      // Restore stock when shop rejects/cancels placed order
      await db.transaction(async (tx) => {
        const items = await tx.all('SELECT product_id, quantity FROM order_items WHERE order_id = ?', order.id) as Array<{
          product_id: string;
          quantity: number;
        }>;
        for (const item of items) {
          await tx.run('UPDATE products SET stock_qty = stock_qty + ? WHERE id = ?', item.quantity, item.product_id);
        }
        await tx.run('UPDATE orders SET order_status = ?, updated_at = ? WHERE id = ?', nextStatus, now, order.id);
      });
    } else if (nextStatus === 'delivered') {
      await db.transaction(async (tx) => {
        await tx.run("UPDATE orders SET order_status = 'delivered', payment_status = 'paid', updated_at = ? WHERE id = ?", now, order.id);
        await tx.run("UPDATE payments SET status = 'paid' WHERE order_id = ?", order.id);
      });
    } else {
      await db.run('UPDATE orders SET order_status = ?, updated_at = ? WHERE id = ?', nextStatus, now, order.id);
    }

    const hydrated = (await hydrateOrder(String(order.id)))!;
    const labels: Record<string, string> = {
      accepted: 'accepted your order',
      preparing: 'started packing your order',
      ready_for_pickup: 'marked your order ready for driver pickup',
      out_for_delivery: 'dispatched your order out for delivery',
      delivered: 'marked your order delivered',
      rejected: 'could not fulfill your order (stock restored)',
      cancelled: 'cancelled your order (stock restored)',
    };

    await notifyUser({
      userId: String(order.customer_id),
      role: 'customer',
      title: `Order ${order.order_code} Update`,
      message: `${shop.name} ${labels[nextStatus]}.`,
      type: 'order_status',
      relatedOrderId: String(order.id),
    });

    emitOrderUpdate(String(order.id), String(order.customer_id), shop.owner_id, hydrated.driver_user_id as string | null, {
      order: hydrated,
    });

    res.json({ order: hydrated });
  }));

  router.post('/shop/orders/:id/assign-driver', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id, name, owner_id FROM shops WHERE owner_id = ?', req.user!.id) as
      | { id: string; name: string; owner_id: string }
      | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ? AND shop_id = ?', req.params.id, shop.id) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      res.status(404).json({ error: 'Order not found.' });
      return;
    }
    if (['delivered', 'cancelled', 'rejected'].includes(String(order.order_status))) {
      res.status(400).json({ error: 'Cannot assign driver to a closed order.' });
      return;
    }

    const driverId = sanitizeText(req.body.driver_id, 60);
    const driver = await db.get('SELECT * FROM drivers WHERE id = ?', driverId) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Selected driver not found.' });
      return;
    }

    const now = new Date().toISOString();
    await db.run(`
      UPDATE orders SET driver_id = ?, order_status = 'driver_assigned', driver_accepted = 0, updated_at = ?
      WHERE id = ?
    `, driver.id, now, order.id);

    const hydrated = (await hydrateOrder(String(order.id)))!;

    await notifyUser({
      userId: String(driver.user_id),
      role: 'driver',
      title: `New Delivery Request: ${order.order_code}`,
      message: `Pickup from ${shop.name} and deliver to ${order.delivery_address}.`,
      type: 'delivery_assigned',
      relatedOrderId: String(order.id),
    });

    await notifyUser({
      userId: String(order.customer_id),
      role: 'customer',
      title: `Driver Assigned for ${order.order_code}`,
      message: `${driver.full_name} (${driver.vehicle_type}) is assigned to deliver your order.`,
      type: 'driver_assigned',
      relatedOrderId: String(order.id),
    });

    const io = getSocketServer();
    if (io) {
      io.to(`user:${driver.user_id}`).emit('delivery:assigned', hydrated);
    }
    emitOrderUpdate(String(order.id), String(order.customer_id), shop.owner_id, String(driver.user_id), {
      order: hydrated,
    });

    res.json({ order: hydrated });
  }));

  router.post('/shop/orders/:id/verify-proof', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id, owner_id FROM shops WHERE owner_id = ?', req.user!.id) as
      | { id: string; owner_id: string }
      | undefined;
    if (!shop) {
      res.status(403).json({ error: 'Shop not found.' });
      return;
    }
    const order = await db.get('SELECT * FROM orders WHERE id = ? AND shop_id = ?', req.params.id, shop.id) as
      | Record<string, unknown>
      | undefined;
    if (!order || !order.delivery_proof_url) {
      res.status(400).json({ error: 'No delivery proof photo available to verify.' });
      return;
    }

    const now = new Date().toISOString();
    await db.run('UPDATE orders SET proof_verified = 1, updated_at = ? WHERE id = ?', now, order.id);
    await db.run('UPDATE delivery_proofs SET verified_by_shop = 1, verified_at = ? WHERE order_id = ?', now, order.id);

    const hydrated = (await hydrateOrder(String(order.id)))!;
    emitOrderUpdate(String(order.id), String(order.customer_id), shop.owner_id, hydrated.driver_user_id as string | null, {
      order: hydrated,
    });
    res.json({ order: hydrated });
  }));

  router.get('/shop/analytics', authenticate, requireRole('shop_owner'), asyncHandler(async (req: AuthedRequest, res) => {
    const shop = await db.get('SELECT id FROM shops WHERE owner_id = ?', req.user!.id) as { id: string } | undefined;
    if (!shop) {
      res.json({
        total_sales: 0,
        today_revenue: 0,
        total_orders: 0,
        pending_orders: 0,
        completed_orders: 0,
        best_selling: [],
        low_stock: [],
        unique_customers: 0,
        coupon_redemptions: 0,
      });
      return;
    }

    const todayPrefix = new Date().toISOString().slice(0, 10);
    const salesAgg = await db.get(`
        SELECT
          COALESCE(SUM(CASE WHEN order_status NOT IN ('rejected', 'cancelled') THEN final_amount ELSE 0 END), 0) as total_sales,
          COALESCE(SUM(CASE WHEN order_status NOT IN ('rejected', 'cancelled') AND substr(created_at, 1, 10) = ? THEN final_amount ELSE 0 END), 0) as today_revenue,
          COUNT(*) as total_orders,
          SUM(CASE WHEN order_status IN ('placed', 'accepted', 'preparing', 'ready_for_pickup', 'driver_assigned', 'picked_up', 'out_for_delivery', 'reached_customer') THEN 1 ELSE 0 END) as pending_orders,
          SUM(CASE WHEN order_status = 'delivered' THEN 1 ELSE 0 END) as completed_orders,
          COUNT(DISTINCT customer_id) as unique_customers
        FROM orders WHERE shop_id = ?
      `, todayPrefix, shop.id) as Record<string, number>;

    const bestSelling = await db.all('SELECT id, name, selling_price, stock_qty, sales_count, images_json FROM products WHERE shop_id = ? ORDER BY sales_count DESC LIMIT 5', shop.id);

    const lowStock = await db.all('SELECT id, name, stock_qty, selling_price FROM products WHERE shop_id = ? AND stock_qty <= 10 ORDER BY stock_qty ASC', shop.id);

    const couponStats = await db.all(`
        SELECT c.code, c.type, c.discount_percent, c.used_count, c.usage_limit, u.name as target_customer_name
        FROM coupons c
        LEFT JOIN users u ON c.target_customer_id = u.id
        WHERE c.shop_id = ?
        ORDER BY c.used_count DESC
      `, shop.id);

    res.json({
      total_sales: Math.round((salesAgg.total_sales || 0) * 100) / 100,
      today_revenue: Math.round((salesAgg.today_revenue || 0) * 100) / 100,
      total_orders: salesAgg.total_orders || 0,
      pending_orders: salesAgg.pending_orders || 0,
      completed_orders: salesAgg.completed_orders || 0,
      unique_customers: salesAgg.unique_customers || 0,
      best_selling: bestSelling,
      low_stock: lowStock,
      coupon_stats: couponStats,
    });
  }));

  // ---------------- DELIVERY DRIVER PORTAL ----------------
  router.get('/driver/me', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) || null;
    res.json({ driver });
  }));

  router.post('/driver/register', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const existing = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id);
    if (existing) {
      res.status(409).json({ error: 'Driver profile already exists.' });
      return;
    }

    const full_name = sanitizeText(req.body.full_name, 80) || req.user!.name;
    const phone = sanitizeText(req.body.phone, 24) || req.user!.phone;
    const email = sanitizeText(req.body.email, 120) || req.user!.email;
    const avatar_url =
      sanitizeText(req.body.avatar_url, 300) || '/src/assets/images/driver_courier_avatar_1795780232401.jpg';
    const license_number = sanitizeText(req.body.license_number, 40);
    const vehicle_type = sanitizeText(req.body.vehicle_type, 40) || 'Electric Scooter';
    const vehicle_number = sanitizeText(req.body.vehicle_number, 30);

    if (!license_number || !vehicle_number) {
      res.status(400).json({ error: 'Driving licence number and vehicle number are required.' });
      return;
    }

    const id = `drv_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();

    await db.run(`
      INSERT INTO drivers (
        id, user_id, full_name, phone, email, avatar_url, license_number,
        vehicle_type, vehicle_number, verification_status, is_online, today_earnings,
        total_deliveries, current_lat, current_lng, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified', 1, 0, 0, 12.9735, 77.6352, ?)
    `, id, req.user!.id, full_name, phone, email, avatar_url, license_number, vehicle_type, vehicle_number, now);

    const driver = await db.get('SELECT * FROM drivers WHERE id = ?', id);
    res.status(201).json({ driver });
  }));

  router.patch('/driver/online', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Complete driver registration first.' });
      return;
    }
    const is_online = req.body.is_online ? 1 : 0;
    await db.run('UPDATE drivers SET is_online = ? WHERE id = ?', is_online, driver.id);
    const updated = await db.get('SELECT * FROM drivers WHERE id = ?', driver.id);
    res.json({ driver: updated });
  }));

  router.get('/driver/deliveries', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.json({ driver: null, assigned: [], available_requests: [], completed: [] });
      return;
    }

    const assignedRows = await db.all("SELECT id FROM orders WHERE driver_id = ? AND order_status NOT IN ('delivered', 'cancelled', 'rejected') ORDER BY updated_at DESC", driver.id) as Array<{ id: string }>;

    const availableRows = await db.all("SELECT id FROM orders WHERE driver_id IS NULL AND order_status = 'ready_for_pickup' ORDER BY updated_at DESC") as Array<{ id: string }>;

    const completedRows = await db.all("SELECT id FROM orders WHERE driver_id = ? AND order_status = 'delivered' ORDER BY updated_at DESC LIMIT 20", driver.id) as Array<{ id: string }>;

    res.json({
      driver,
      assigned: (await Promise.all(assignedRows.map((r) => hydrateOrder(r.id)))).filter(Boolean),
      available_requests: (await Promise.all(availableRows.map((r) => hydrateOrder(r.id)))).filter(Boolean),
      completed: (await Promise.all(completedRows.map((r) => hydrateOrder(r.id)))).filter(Boolean),
    });
  }));

  router.post('/driver/deliveries/:id/claim', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }
    if (!driver.is_online) {
      res.status(400).json({ error: 'Switch to Online mode to claim deliveries.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ?', req.params.id) as Record<string, unknown> | undefined;
    if (!order || order.driver_id || order.order_status !== 'ready_for_pickup') {
      res.status(400).json({ error: 'This delivery request is no longer available.' });
      return;
    }

    const now = new Date().toISOString();
    const resClaim = await db.run("UPDATE orders SET driver_id = ?, order_status = 'driver_assigned', driver_accepted = 1, updated_at = ? WHERE id = ? AND driver_id IS NULL", driver.id, now, order.id);

    if (resClaim.changes === 0) {
      res.status(409).json({ error: 'Another driver just claimed this order.' });
      return;
    }

    const hydrated = (await hydrateOrder(String(order.id)))!;
    emitOrderUpdate(String(order.id), String(order.customer_id), String(hydrated.shop_owner_id), String(driver.user_id), {
      order: hydrated,
    });
    res.json({ order: hydrated });
  }));

  router.post('/driver/deliveries/:id/respond', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ? AND driver_id = ?', req.params.id, driver.id) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      res.status(404).json({ error: 'Delivery not assigned to you.' });
      return;
    }

    const action = req.body.action === 'reject' ? 'reject' : 'accept';
    const now = new Date().toISOString();

    if (action === 'reject') {
      await db.run("UPDATE orders SET driver_id = NULL, driver_accepted = 0, order_status = 'ready_for_pickup', updated_at = ? WHERE id = ?", now,
        order.id);
      const shop = await db.get('SELECT owner_id, name FROM shops WHERE id = ?', order.shop_id) as {
        owner_id: string;
        name: string;
      };
      await notifyUser({
        userId: shop.owner_id,
        role: 'shop_owner',
        title: `Driver Declined ${order.order_code}`,
        message: `${driver.full_name} declined the delivery. Please assign another driver.`,
        type: 'driver_rejected',
        relatedOrderId: String(order.id),
      });
      const hydrated = (await hydrateOrder(String(order.id)))!;
      emitOrderUpdate(String(order.id), String(order.customer_id), shop.owner_id, null, { order: hydrated });
      res.json({ ok: true, rejected: true });
      return;
    }

    await db.run('UPDATE orders SET driver_accepted = 1, updated_at = ? WHERE id = ?', now, order.id);
    const hydrated = (await hydrateOrder(String(order.id)))!;
    emitOrderUpdate(String(order.id), String(order.customer_id), String(hydrated.shop_owner_id), String(driver.user_id), {
      order: hydrated,
    });
    res.json({ order: hydrated });
  }));

  router.patch('/driver/deliveries/:id/status', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ? AND driver_id = ?', req.params.id, driver.id) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      res.status(403).json({ error: 'You can only update deliveries assigned to you.' });
      return;
    }

    const nextStatus = sanitizeText(req.body.status, 40) as OrderStatus;
    const allowedDriverStatuses = [
      'driver_assigned',
      'reached_shop',
      'picked_up',
      'out_for_delivery',
      'reached_customer',
      'delivered',
    ];
    if (!allowedDriverStatuses.includes(nextStatus)) {
      res.status(400).json({ error: 'Invalid delivery status.' });
      return;
    }

    // Rule 7 & 8: Cannot deliver without assigned driver & uploaded delivery proof photograph
    if (nextStatus === 'delivered') {
      if (!order.driver_id) {
        res.status(400).json({ error: 'Cannot deliver order without an assigned driver.' });
        return;
      }
      if (!order.delivery_proof_url) {
        res.status(400).json({ error: 'Please upload a proof-of-delivery photograph before marking delivered.' });
        return;
      }
    }

    const now = new Date().toISOString();
    if (nextStatus === 'delivered') {
      await db.transaction(async (tx) => {
        await tx.run(`
          UPDATE orders SET order_status = 'delivered', payment_status = 'paid', updated_at = ? WHERE id = ?
        `, now, order.id);

        await tx.run(`UPDATE payments SET status = 'paid' WHERE order_id = ?`, order.id);

        await tx.run(`
          UPDATE drivers SET today_earnings = today_earnings + 45, total_deliveries = total_deliveries + 1 WHERE id = ?
        `, driver.id);
      });
    } else {
      await db.run('UPDATE orders SET order_status = ?, driver_accepted = 1, updated_at = ? WHERE id = ?', nextStatus,
        now,
        order.id);
    }

    const hydrated = (await hydrateOrder(String(order.id)))!;
    const statusMessages: Record<string, string> = {
      reached_shop: `${driver.full_name} reached the shop to pick up your order.`,
      picked_up: `${driver.full_name} picked up your order from the shop.`,
      out_for_delivery: `Your order is out for delivery! Track live location now.`,
      reached_customer: `${driver.full_name} has arrived at your delivery location.`,
      delivered: `Order ${order.order_code} delivered successfully! Proof photo attached.`,
    };

    if (statusMessages[nextStatus]) {
      await notifyUser({
        userId: String(order.customer_id),
        role: 'customer',
        title: `Order ${order.order_code}`,
        message: statusMessages[nextStatus],
        type: 'order_status',
        relatedOrderId: String(order.id),
      });
    }

    if (nextStatus === 'delivered') {
      await notifyUser({
        userId: String(hydrated.shop_owner_id),
        role: 'shop_owner',
        title: `Order ${order.order_code} Delivered`,
        message: `${driver.full_name} completed delivery with proof photo.`,
        type: 'order_delivered',
        relatedOrderId: String(order.id),
      });
    }

    emitOrderUpdate(String(order.id), String(order.customer_id), String(hydrated.shop_owner_id), String(driver.user_id), {
      order: hydrated,
      trackingStopped: nextStatus === 'delivered',
    });

    res.json({ order: hydrated });
  }));

  router.post('/driver/deliveries/:id/location', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ? AND driver_id = ?', req.params.id, driver.id) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      res.status(403).json({ error: 'Location updates are only allowed for deliveries assigned to you.' });
      return;
    }

    // Rule 9: Stop tracking after delivery completion
    if (['delivered', 'cancelled', 'rejected'].includes(String(order.order_status))) {
      res.status(400).json({ error: 'Tracking stopped because delivery is already completed.', trackingStopped: true });
      return;
    }

    const lat = Number(req.body.lat);
    const lng = Number(req.body.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      res.status(400).json({ error: 'Valid latitude and longitude coordinates are required.' });
      return;
    }

    const now = new Date().toISOString();
    await db.run('UPDATE drivers SET current_lat = ?, current_lng = ? WHERE id = ?', lat, lng, driver.id);
    await db.run(`
      INSERT INTO driver_locations (id, driver_id, order_id, lat, lng, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `, `loc_${crypto.randomUUID().slice(0, 10)}`, driver.id, order.id, lat, lng, now);

    const dist = haversineKm(lat, lng, Number(order.delivery_lat), Number(order.delivery_lng));
    const eta_mins = Math.max(1, Math.round((dist / 22) * 60 + 1));

    const shop = await db.get('SELECT owner_id FROM shops WHERE id = ?', order.shop_id) as { owner_id: string };
    const io = getSocketServer();
    if (io) {
      const payload = {
        orderId: String(order.id),
        driverId: String(driver.id),
        lat,
        lng,
        eta_mins,
        distance_km: dist,
        updated_at: now,
      };
      io.to(`user:${order.customer_id}`).emit('driver:location', payload);
      io.to(`user:${shop.owner_id}`).emit('driver:location', payload);
      io.to(`order:${order.id}`).emit('driver:location', payload);
    }

    res.json({ ok: true, lat, lng, eta_mins, distance_km: dist });
  }));

  router.post('/driver/deliveries/:id/proof', authenticate, requireRole('driver'), asyncHandler(async (req: AuthedRequest, res) => {
    const driver = await db.get('SELECT * FROM drivers WHERE user_id = ?', req.user!.id) as Record<string, unknown> | undefined;
    if (!driver) {
      res.status(404).json({ error: 'Driver profile not found.' });
      return;
    }

    const order = await db.get('SELECT * FROM orders WHERE id = ? AND driver_id = ?', req.params.id, driver.id) as
      | Record<string, unknown>
      | undefined;
    if (!order) {
      res.status(403).json({ error: 'You can only upload proof for deliveries assigned to you.' });
      return;
    }

    const imageUrl = sanitizeText(req.body.image_url, 300);
    if (!imageUrl || (!imageUrl.startsWith('/uploads/') && !imageUrl.startsWith('/src/assets/'))) {
      res.status(400).json({ error: 'Valid uploaded proof image URL is required.' });
      return;
    }

    const now = new Date().toISOString();
    await db.transaction(async (tx) => {
      await tx.run('UPDATE orders SET delivery_proof_url = ?, updated_at = ? WHERE id = ?', imageUrl, now, order.id);
      await tx.run(`
        INSERT INTO delivery_proofs (id, order_id, driver_id, image_url, verified_by_shop, uploaded_at)
        VALUES (?, ?, ?, ?, 0, ?)
        ON CONFLICT(order_id) DO UPDATE SET image_url = excluded.image_url, uploaded_at = excluded.uploaded_at
      `, `prf_${crypto.randomUUID().slice(0, 10)}`, order.id, driver.id, imageUrl, now);
    });

    const hydrated = (await hydrateOrder(String(order.id)))!;

    await notifyUser({
      userId: String(hydrated.shop_owner_id),
      role: 'shop_owner',
      title: `Delivery Proof Uploaded (${order.order_code})`,
      message: `${driver.full_name} uploaded delivery photo for verification.`,
      type: 'proof_uploaded',
      relatedOrderId: String(order.id),
    });

    emitOrderUpdate(String(order.id), String(order.customer_id), String(hydrated.shop_owner_id), String(driver.user_id), {
      order: hydrated,
    });

    res.json({ order: hydrated });
  }));

  // ---------------- NOTIFICATIONS ----------------
  router.get('/notifications', authenticate, asyncHandler(async (req: AuthedRequest, res) => {
    const notifications = await db.all('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30', req.user!.id);
    res.json({ notifications });
  }));

  router.patch('/notifications/read-all', authenticate, asyncHandler(async (req: AuthedRequest, res) => {
    await db.run('UPDATE notifications SET is_read = 1 WHERE user_id = ?', req.user!.id);
    res.json({ ok: true });
  }));

  return router;
}
