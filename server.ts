import 'dotenv/config';
import cors from 'cors';
import express from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';
import { createServer as createViteServer } from 'vite';
import { SESSION_COOKIE_NAME, isTokenRevoked, verifyToken } from './src/server/auth.ts';
import { db, initDatabase } from './src/server/db.ts';
import { setSocketServer } from './src/server/realtime.ts';
import { createApiRouter } from './src/server/routes.ts';
import { seedDatabase } from './src/server/seed.ts';

const PORT = Number(process.env.PORT) || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

function buildAllowedOrigins(): string[] {
  const defaults = [
    'https://zaplocal.vercel.app',
    'https://zaplocalowner.vercel.app',
    'https://drivercafe24.vercel.app',
  ];
  if (!IS_PRODUCTION) {
    defaults.push(
      'http://localhost:5173',
      'http://localhost:3000',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:3000'
    );
  }
  const envOrigins = [process.env.FRONTEND_URL, process.env.CORS_ORIGIN, process.env.APP_URL]
    .filter(Boolean)
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim().replace(/\/+$/, ''))
    .filter(Boolean);

  return Array.from(new Set([...defaults, ...envOrigins]));
}

function isOriginAllowed(origin: string | undefined, allowedOrigins: string[]): boolean {
  if (!origin) return true;
  const normalized = origin.replace(/\/+$/, '');
  return allowedOrigins.includes(normalized);
}

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripDangerousKeys(value: unknown, depth = 0): unknown {
  if (depth > 10 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousKeys(item, depth + 1));
  }
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    clean[k] = stripDangerousKeys(v, depth + 1);
  }
  return clean;
}

async function startServer() {
  await initDatabase();
  await seedDatabase();

  const allowedOrigins = buildAllowedOrigins();
  const corsOptions: cors.CorsOptions = {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin, allowedOrigins)) {
        callback(null, true);
      } else {
        callback(new Error('Origin not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  };

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Security headers across all API & static responses
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
    if (IS_PRODUCTION) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use(cors(corsOptions));
  app.use(express.json({ limit: '512kb' }));

  // Strip prototype-pollution keys from parsed JSON payloads
  app.use((req, _res, next) => {
    if (req.body && typeof req.body === 'object') {
      req.body = stripDangerousKeys(req.body);
    }
    next();
  });

  const apiLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 240,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests. Please slow down.' },
  });

  const uploadsDir = path.resolve(process.cwd(), 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }

  // Path-confined upload serving with strict no-sniff & script isolation
  app.get('/uploads/:filename', (req, res) => {
    const safeName = path.basename(req.params.filename);
    const resolved = path.resolve(uploadsDir, safeName);
    if (!resolved.startsWith(uploadsDir + path.sep) || !fs.existsSync(resolved)) {
      res.status(404).json({ error: 'File not found.' });
      return;
    }
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(resolved);
  });

  app.use('/api', apiLimiter, createApiRouter());

  // Safe error handler for multer, CORS, JSON parsing & unexpected errors
  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = err.status || (err.message?.includes('CORS') ? 403 : 400);
    const safeMessage =
      IS_PRODUCTION && status >= 500
        ? 'Internal server error.'
        : err.message || 'Bad request.';
    res.status(status).json({ error: safeMessage });
  });

  const httpServer = http.createServer(app);
  httpServer.requestTimeout = 30000;
  httpServer.headersTimeout = 15000;
  httpServer.keepAliveTimeout = 65000;

  const io = new SocketIOServer(httpServer, {
    maxHttpBufferSize: 1e5,
    cors: {
      origin: (origin, callback) => {
        if (isOriginAllowed(origin, allowedOrigins)) {
          callback(null, true);
        } else {
          callback(new Error('CORS origin not allowed'));
        }
      },
      credentials: true,
    },
  });

  io.use(async (socket, next) => {
    try {
      const origin = socket.handshake.headers.origin;
      if (origin && !isOriginAllowed(origin, allowedOrigins)) {
        return next(new Error('Untrusted origin'));
      }

      let token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : '';
      if (!token && socket.handshake.headers.cookie) {
        const parts = socket.handshake.headers.cookie.split(';');
        for (const part of parts) {
          const [k, ...rest] = part.trim().split('=');
          if (k === SESSION_COOKIE_NAME) {
            token = decodeURIComponent(rest.join('='));
            break;
          }
        }
      }
      if (!token) {
        return next(new Error('Unauthorized'));
      }
      const payload = verifyToken(token);
      if (!payload || (await isTokenRevoked(payload.jti))) {
        return next(new Error('Invalid session'));
      }
      socket.data.userId = payload.sub;
      socket.data.role = payload.role;
      next();
    } catch {
      next(new Error('Unauthorized'));
    }
  });

  io.on('connection', (socket) => {
    const userId = socket.data.userId as string;
    socket.join(`user:${userId}`);

    socket.on('order:join', async (orderId: string) => {
      try {
        if (typeof orderId !== 'string' || orderId.length > 64) return;
        const order = await db.get<{ customer_id: string; owner_id: string; driver_user_id: string | null }>(
          `
          SELECT o.customer_id, s.owner_id, d.user_id as driver_user_id
          FROM orders o
          JOIN shops s ON o.shop_id = s.id
          LEFT JOIN drivers d ON o.driver_id = d.id
          WHERE o.id = ?
        `,
          orderId
        );

        if (!order) return;
        if (order.customer_id === userId || order.owner_id === userId || order.driver_user_id === userId) {
          socket.join(`order:${orderId}`);
        }
      } catch {
        // Ignore socket room join errors
      }
    });
  });

  setSocketServer(io);

  if (!IS_PRODUCTION) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexHtml = path.join(distDir, 'index.html');
    if (fs.existsSync(indexHtml)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(indexHtml);
      });
    } else {
      app.get('/', (_req, res) => {
        res.json({
          service: 'ZapLocal API',
          status: 'running',
          database: db.isPostgres ? 'supabase_postgres' : 'sqlite',
          health: '/api/health',
        });
      });
    }
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `ZapLocal server running on http://0.0.0.0:${PORT} (DB: ${db.isPostgres ? 'Supabase PostgreSQL' : 'SQLite'})`
    );
  });
}

startServer().catch((err) => {
  console.error('Failed to start ZapLocal server:', err);
  process.exit(1);
});
