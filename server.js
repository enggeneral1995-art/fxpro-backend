const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { Pool } = require('pg');
require('dotenv').config();

const app = express();
app.set('trust proxy', true); // Railway sits behind a proxy; needed for real client IPs
app.use(cors());
app.use(express.json({ limit: '15mb' })); // raised for KYC document/selfie uploads (base64)

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'fxpro_secret_2025';

// ---- NOWPayments config ----
const NOWPAYMENTS_API_KEY = process.env.NOWPAYMENTS_API_KEY;
const NOWPAYMENTS_IPN_SECRET = process.env.NOWPAYMENTS_IPN_SECRET;
const BACKEND_URL = process.env.BACKEND_URL || 'https://web-production-079d9.up.railway.app';
const FRONTEND_URL = process.env.FRONTEND_URL || 'https://fxproinvestment.com';

// ---- Resend (email) config ----
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const MAIL_FROM = 'FX Pro Investment <noreply@fxproinvestment.com>';

// ---- Referral config ----
// ---- Referral model ----
// Single level only. Two parts, both paid out of the company margin:
//   1. 10% of the deposit, once, when the package activates.
//   2. 10% of every daily profit the invitee is paid, for the package term.
// The invitee is paid exactly the same rate as anyone else - nothing is taken
// from them. This is the same shape as a forex introducing-broker rebate.
const REFERRAL_DEPOSIT_RATE = 0.10; // 10% one-off on the deposit, paid the moment the package activates
// Withdrawal fee: the customer requests an amount, we keep this share as a fee,
// and send the rest. e.g. request $100 at 0.10 -> $10 fee, $90 sent.
const WITHDRAW_FEE_RATE = 0.10;
const REFERRAL_PROFIT_SHARE = 0.10; // 10% of each daily profit paid to an invitee
const REFERRAL_RATE = REFERRAL_DEPOSIT_RATE; // kept for existing code paths
const REFERRAL_MILESTONES = [
  { count: 5, bonus: 50 },
  { count: 10, bonus: 75 },
  { count: 15, bonus: 150 },
];

// ---- Monthly competition ----
// Ranked by the VOLUME each referrer brings in during the calendar month,
// not by how many people they sign up. Volume-based keeps this a commission
// scheme rather than a recruitment reward, and the cost is capped at the
// prize pool below no matter how big the month gets.
const COMPETITION_PRIZES = [
  { rank: 1, prize: 500 },
  { rank: 2, prize: 300 },
  { rank: 3, prize: 150 },
];
const COMPETITION_MIN_VOLUME = 500; // must bring at least this much to place

// ---- Points & tiers ----
// Points are STATUS ONLY. They are never converted into cash or withdrawable
// balance. That distinction is what keeps this a loyalty programme rather than
// another payment for recruiting people.
const POINTS_PER_DOLLAR_INVESTED = 1;   // $500 package  -> 500 pts
const POINTS_PER_ACTIVE_REFERRAL = 250; // each invitee who actually invests
const POINTS_PER_PACKAGE_OPENED  = 100; // one-off bonus for each new package

const TIERS = [
  { key: 'bronze',   name: 'Bronze',   min: 0,     icon: '🥉', color: '#CD7F32' },
  { key: 'silver',   name: 'Silver',   min: 1000,  icon: '🥈', color: '#BEC8D7' },
  { key: 'gold',     name: 'Gold',     min: 3000,  icon: '🥇', color: '#F5C842' },
  { key: 'platinum', name: 'Platinum', min: 8000,  icon: '💎', color: '#5FE1E6' },
  { key: 'diamond',  name: 'Diamond',  min: 20000, icon: '👑', color: '#B98CFF' },
];

function tierFor(points) {
  let current = TIERS[0];
  for (const t of TIERS) if (points >= t.min) current = t;
  const idx = TIERS.findIndex(t => t.key === current.key);
  const next = TIERS[idx + 1] || null;
  return {
    ...current,
    next: next ? { name: next.name, icon: next.icon, min: next.min } : null,
    pointsToNext: next ? Math.max(0, next.min - points) : 0,
    progress: next
      ? Math.min(100, Math.round(((points - current.min) / (next.min - current.min)) * 100))
      : 100,
  };
}

// ---- Default package catalogue ----
// These are only the seed values. Once the server has run once, the real
// numbers live in the package_settings table and are edited from the admin panel.
const DEFAULT_PACKAGES = [
  { amount: 100,   min: 1.17, max: 1.80, days: 175 },
  { amount: 250,   min: 1.35, max: 1.98, days: 182 },
  { amount: 500,   min: 1.53, max: 2.16, days: 190 },
  { amount: 1000,  min: 1.71, max: 2.34, days: 197 },
  { amount: 2000,  min: 1.89, max: 2.52, days: 205 },
  { amount: 5000,  min: 2.07, max: 2.70, days: 215 },
  { amount: 10000, min: 2.16, max: 2.79, days: 230 },
  { amount: 25000, min: 2.70, max: 4.50, days: 270 },
];
const VALID_AMOUNTS = DEFAULT_PACKAGES.map(p => p.amount);

// In-memory cache of package_settings, refreshed whenever the admin saves.
let PKG_SETTINGS = {};
async function loadPackageSettings() {
  const r = await pool.query('SELECT * FROM package_settings ORDER BY amount ASC');
  const map = {};
  for (const row of r.rows) {
    map[Number(row.amount)] = {
      amount: Number(row.amount),
      minRate: Number(row.min_rate),
      maxRate: Number(row.max_rate),
      durationDays: Number(row.duration_days),
      active: row.active !== false,
    };
  }
  PKG_SETTINGS = map;
  return map;
}

function settingsFor(amount) {
  const a = Number(amount);
  if (PKG_SETTINGS[a]) return PKG_SETTINGS[a];
  const d = DEFAULT_PACKAGES.find(p => p.amount === a) || DEFAULT_PACKAGES[0];
  return { amount: a, minRate: d.min, maxRate: d.max, durationDays: d.days, active: true };
}

function durationFor(amount) {
  return settingsFor(amount).durationDays;
}

// Unique id helper (avoids two packages colliding on the same millisecond)
function makeId(prefix) {
  return prefix + Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
}

// ---- Client IP + country ----
// Cloudflare / Railway pass the visitor's country in a header. We store it as-is;
// no third-party lookup service is involved, so no data leaves our own stack.
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || null;
}

function clientCountry(req) {
  return (
    req.headers['cf-ipcountry'] ||
    req.headers['x-vercel-ip-country'] ||
    req.headers['x-country-code'] ||
    null
  );
}

// ---- PostgreSQL connection ----
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

// ---- Create tables on startup (safe to re-run) ----
async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id            TEXT PRIMARY KEY,
      name          TEXT,
      email         TEXT UNIQUE,
      phone         TEXT,
      password      TEXT,
      referral_code TEXT,
      referred_by   TEXT,
      balance       NUMERIC DEFAULT 0,
      total_profit  NUMERIC DEFAULT 0,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS packages (
      id           TEXT PRIMARY KEY,
      user_id      TEXT REFERENCES users(id) ON DELETE CASCADE,
      amount       NUMERIC,
      daily_profit NUMERIC DEFAULT 0,
      total_profit NUMERIC DEFAULT 0,
      active       BOOLEAN DEFAULT TRUE,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payments (
      id         TEXT PRIMARY KEY,
      user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      amount     NUMERIC,
      status     TEXT DEFAULT 'waiting',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_id TEXT;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS pay_address TEXT;`);
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS pay_amount TEXT;`);
  // Which USDT network the deposit/withdrawal uses (erc20 / bep20 / trc20).
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS network TEXT DEFAULT 'erc20';`);
  await pool.query(`ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS network TEXT DEFAULT 'erc20';`);
  // amount = what the customer requested (deducted from balance in full)
  // fee    = the 10% we keep;  net_amount = what actually gets sent to them
  await pool.query(`ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS fee NUMERIC DEFAULT 0;`);
  await pool.query(`ALTER TABLE withdrawals ADD COLUMN IF NOT EXISTS net_amount NUMERIC;`);
  await pool.query(`ALTER TABLE withdraw_codes ADD COLUMN IF NOT EXISTS network TEXT DEFAULT 'erc20';`).catch(()=>{});
  await pool.query(`ALTER TABLE payments ADD COLUMN IF NOT EXISTS actually_paid NUMERIC;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS withdrawals (
      id         TEXT PRIMARY KEY,
      user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      amount     NUMERIC,
      address    TEXT,
      status     TEXT DEFAULT 'pending',
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  // ---- Signup / login origin, for spotting one person running many accounts ----
  // Stored so the admin can review suspicious clusters. Never shown to other users.
  // Suspension: a suspended account cannot log in, invest, or withdraw.
  // Existing packages keep earning - suspending is not confiscation. If you
  // need to stop a package too, delete it explicitly.
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended BOOLEAN DEFAULT FALSE;`);
  // Per-user switch: when TRUE, this account withdraws without the email code step.
  // Off by default; only the admin can turn it on for a trusted account.
  // ---- Manual balance adjustments by the admin ----
  // Every credit/debit the admin makes is recorded here, so there's always a
  // trail of who changed a balance, by how much, and why.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS balance_adjustments (
      id         TEXT PRIMARY KEY,
      user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      amount     NUMERIC,
      reason     TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS skip_withdraw_code BOOLEAN DEFAULT FALSE;`);

  // Log of manual balance changes the admin makes, shown in the user's history.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS balance_adjustments (
      id         TEXT PRIMARY KEY,
      user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      amount     NUMERIC,
      reason     TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_reason TEXT;`);

  // Site-wide announcement banner shown on every customer's dashboard.
  // A single row (id = 1) holds the current banner; admin edits it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS announcement (
      id         INTEGER PRIMARY KEY DEFAULT 1,
      text       TEXT DEFAULT '',
      active     BOOLEAN DEFAULT FALSE,
      style      TEXT DEFAULT 'purple',
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`INSERT INTO announcement (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ;`);

  // KYC: one row per submission (a user can resubmit after a rejection, so we
  // keep the history and just track their latest status on the users row).
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS kyc_status TEXT DEFAULT 'not_submitted';`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS kyc_submissions (
      id             TEXT PRIMARY KEY,
      user_id        TEXT REFERENCES users(id) ON DELETE CASCADE,
      full_name      TEXT,
      id_number      TEXT,
      country        TEXT,
      id_front       TEXT,   -- base64 image
      id_back        TEXT,   -- base64 image
      selfie         TEXT,   -- base64 image
      status         TEXT DEFAULT 'pending',   -- pending | approved | rejected
      reject_reason  TEXT,
      submitted_at   TIMESTAMPTZ DEFAULT NOW(),
      reviewed_at    TIMESTAMPTZ
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_kyc_user ON kyc_submissions(user_id);`);

  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_ip TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS signup_country TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_ip TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_country TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login TIMESTAMPTZ;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS device_id TEXT;`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_signup_ip ON users(signup_ip);`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_users_device ON users(device_id);`);

  // Columns for password reset codes
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_code TEXT;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS reset_expires TIMESTAMPTZ;`);
  // Columns + table for referral commissions & milestone bonuses
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_earnings NUMERIC DEFAULT 0;`);
  await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS milestone_bonus NUMERIC DEFAULT 0;`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS referral_earnings (
      id             TEXT PRIMARY KEY,
      referrer_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      referred_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      deposit_amount NUMERIC,
      commission     NUMERIC,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- Package duration columns ----
  await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS duration_days INTEGER DEFAULT 175;`);
  await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS days_left INTEGER DEFAULT 175;`);
  // NEW: the exact moment a package stops earning. This is the source of truth.
  await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;`);
  // Marks packages created by the admin for testing, so they can be told apart
  // from real, paid packages and kept out of the public leaderboard.
  await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS is_test BOOLEAN DEFAULT FALSE;`);
  // Ties a package to the payment order that created it. The unique index makes
  // it impossible for the same order to ever create two packages, even if
  // NOWPayments sends its confirmed + finished webhooks at the same instant.
  await pool.query(`ALTER TABLE packages ADD COLUMN IF NOT EXISTS order_id TEXT;`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_packages_order ON packages(order_id) WHERE order_id IS NOT NULL;`);

  // Backfill duration_days for old rows that were created before durations existed
  await pool.query(`
    UPDATE packages SET duration_days = CASE
      WHEN amount >= 25000 THEN 270
      WHEN amount >= 10000 THEN 230
      WHEN amount >= 5000  THEN 215
      WHEN amount >= 2000  THEN 205
      WHEN amount >= 1000  THEN 197
      WHEN amount >= 500   THEN 190
      WHEN amount >= 250   THEN 182
      ELSE 175 END
    WHERE duration_days IS NULL;
  `);

  // Backfill expires_at = created_at + duration_days for any package missing it
  const back = await pool.query(`
    UPDATE packages
       SET expires_at = created_at + (COALESCE(duration_days, 175) || ' days')::interval
     WHERE expires_at IS NULL
    RETURNING id;
  `);
  if (back.rows.length) {
    console.log(`Backfilled expires_at for ${back.rows.length} existing package(s)`);
  }

  await pool.query(`CREATE INDEX IF NOT EXISTS idx_packages_active ON packages(active);`);

  // ---- Package settings: the single source of truth for rates + durations ----
  // Both the public site and the profit distribution read from here, so the
  // admin panel can actually change what investors see and what they get paid.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS package_settings (
      amount        INTEGER PRIMARY KEY,
      min_rate      NUMERIC NOT NULL,
      max_rate      NUMERIC NOT NULL,
      duration_days INTEGER NOT NULL,
      active        BOOLEAN DEFAULT TRUE,
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // Seed the defaults once. ON CONFLICT DO NOTHING means your edits are never
  // overwritten on the next deploy.
  for (const d of DEFAULT_PACKAGES) {
    await pool.query(
      `INSERT INTO package_settings (amount, min_rate, max_rate, duration_days, active)
       VALUES ($1,$2,$3,$4,TRUE)
       ON CONFLICT (amount) DO NOTHING`,
      [d.amount, d.min, d.max, d.days]
    );
  }

  // ---- Payout log: one row per calendar day. ----
  // The UNIQUE primary key is what makes automatic payouts safe: if the job
  // runs twice (restart, two instances, manual click), the second INSERT
  // fails and nobody gets paid twice.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS payout_log (
      pay_date       DATE PRIMARY KEY,
      packages_paid  INTEGER,
      total_paid     NUMERIC,
      mode           TEXT,
      created_at     TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // ---- Competition winners: one row per month per winner ----
  await pool.query(`
    CREATE TABLE IF NOT EXISTS competition_winners (
      id          TEXT PRIMARY KEY,
      month       TEXT NOT NULL,
      user_id     TEXT REFERENCES users(id) ON DELETE CASCADE,
      rank        INTEGER,
      volume      NUMERIC,
      prize       NUMERIC,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      UNIQUE (month, rank)
    );
  `);

  // ---- Withdrawal confirmation codes ----
  // A withdrawal is only created once the code from the email is entered.
  // Until then it lives here, not in `withdrawals`, and no balance has moved.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS withdraw_codes (
      id         TEXT PRIMARY KEY,
      user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
      amount     NUMERIC,
      address    TEXT,
      code       TEXT,
      attempts   INTEGER DEFAULT 0,
      network    TEXT DEFAULT 'erc20',
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_wc_user ON withdraw_codes(user_id);`);

  // ---- migrations table ----
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_meta (
      key        TEXT PRIMARY KEY,
      value      TEXT,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  // One-time: push the new default rates into package_settings.
  // Guarded by a marker row so it runs once and never overwrites later admin edits.
  const mk = await pool.query(`SELECT 1 FROM app_meta WHERE key = 'rates_v2' LIMIT 1`);
  if (!mk.rows.length) {
    for (const d of DEFAULT_PACKAGES) {
      await pool.query(
        `UPDATE package_settings
            SET min_rate = $2, max_rate = $3, duration_days = $4, updated_at = NOW()
          WHERE amount = $1`,
        [d.amount, d.min, d.max, d.days]
      );
    }
    await pool.query(`INSERT INTO app_meta (key, value) VALUES ('rates_v2', 'applied')`);
    console.log('Migration: applied new package rates (10% reduction) to package_settings');
  }

  console.log('Database tables ready');
}

// ---- Expire any package whose end date has passed ----
// Safe to call as often as we like. This is what makes durations reliable:
// nothing depends on an admin remembering to click a button every day.
async function expireDuePackages(client) {
  const q = client || pool;
  const done = await q.query(`
    UPDATE packages
       SET active = FALSE, days_left = 0, daily_profit = 0
     WHERE active = TRUE AND expires_at IS NOT NULL AND expires_at <= NOW()
    RETURNING id, user_id, amount;
  `);
  if (done.rows.length) {
    for (const r of done.rows) {
      console.log(`Package ${r.id} ($${r.amount}) completed for user ${r.user_id}`);
    }
  }
  return done.rows.length;
}

// ---- Keep days_left in sync with expires_at (display only) ----
async function syncDaysLeft(client) {
  const q = client || pool;
  await q.query(`
    UPDATE packages
       SET days_left = GREATEST(0, CEIL(EXTRACT(EPOCH FROM (expires_at - NOW())) / 86400))
     WHERE active = TRUE AND expires_at IS NOT NULL;
  `);
}

// ---- Helpers ----
function daysLeftFrom(expiresAt) {
  if (!expiresAt) return null;
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (ms <= 0) return 0;
  return Math.ceil(ms / 86400000);
}

function shapePackage(row) {
  const duration = row.duration_days != null ? Number(row.duration_days) : durationFor(row.amount);
  const computed = daysLeftFrom(row.expires_at);
  const daysLeft = computed != null
    ? computed
    : (row.days_left != null ? Number(row.days_left) : duration);
  const isActive = row.active && daysLeft > 0;
  return {
    id: row.id,
    amount: Number(row.amount),
    dailyProfit: isActive ? Number(row.daily_profit) : 0,
    totalProfit: Number(row.total_profit),
    createdAt: row.created_at,
    active: isActive,
    status: isActive ? 'active' : 'completed',
    durationDays: duration,
    daysLeft: daysLeft,
    expiresAt: row.expires_at,
    isTest: !!row.is_test,
    progress: duration > 0
      ? Math.min(100, Math.round(((duration - daysLeft) / duration) * 100))
      : 0,
  };
}

async function countActiveReferrals(client, userId) {
  const uc = await client.query('SELECT referral_code FROM users WHERE id = $1', [userId]);
  if (!uc.rows.length) return 0;
  const code = uc.rows[0].referral_code;
  const r = await client.query(
    `SELECT COUNT(DISTINCT u.id) AS c
     FROM users u
     JOIN packages p ON p.user_id = u.id
     WHERE u.referred_by = $1`,
    [code]
  );
  return Number(r.rows[0].c || 0);
}

async function getUserWithPackages(userId) {
  const u = await pool.query('SELECT * FROM users WHERE id = $1', [userId]);
  if (!u.rows.length) return null;
  const user = u.rows[0];
  const pkgs = await pool.query(
    'SELECT * FROM packages WHERE user_id = $1 ORDER BY created_at ASC',
    [userId]
  );
  const invited = await pool.query(
    'SELECT COUNT(*) AS c FROM users WHERE referred_by = $1',
    [user.referral_code]
  );
  const activeRef = await pool.query(
    `SELECT COUNT(DISTINCT u.id) AS c FROM users u
     JOIN packages p ON p.user_id = u.id WHERE u.referred_by = $1`,
    [user.referral_code]
  );
  const shaped = pkgs.rows.map(shapePackage);

  // ---- split earnings: own packages vs referral share ----
  // Today's referral income (profit share credited today)
  const refToday = await pool.query(
    `SELECT COALESCE(SUM(commission),0) AS s
       FROM referral_earnings
      WHERE referrer_id = $1 AND created_at::date = NOW()::date`,
    [userId]
  );
  // Today's own profit = sum of daily_profit on packages that are still active
  const ownToday = shaped
    .filter(p => p.active)
    .reduce((a, p) => a + Number(p.dailyProfit || 0), 0);

  const totalReferral = Number(user.referral_earnings || 0);
  // total_profit on the user row accumulates package profit only
  const totalOwn = Number(user.total_profit || 0);

  // ---- points (derived, never stored, never cash) ----
  const realPkgs = pkgs.rows.filter(p => !p.is_test);
  const investedTotal = realPkgs.reduce((a, p) => a + Number(p.amount), 0);
  const activeRefCount = Number(activeRef.rows[0].c || 0);

  const ptsInvested = Math.round(investedTotal * POINTS_PER_DOLLAR_INVESTED);
  const ptsPackages = realPkgs.length * POINTS_PER_PACKAGE_OPENED;
  const ptsReferral = activeRefCount * POINTS_PER_ACTIVE_REFERRAL;
  const totalPoints = ptsInvested + ptsPackages + ptsReferral;

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    suspended: !!user.suspended,
    skipWithdrawCode: !!user.skip_withdraw_code,
    kycStatus: user.kyc_status || 'not_submitted',
    suspendedReason: user.suspended_reason,
    signupIp: user.signup_ip,
    signupCountry: user.signup_country,
    lastIp: user.last_ip,
    lastCountry: user.last_country,
    lastLogin: user.last_login,
    deviceId: user.device_id,
    referralCode: user.referral_code,
    referredBy: user.referred_by,
    balance: Number(user.balance),
    totalProfit: Number(user.total_profit),
    referralEarnings: Number(user.referral_earnings || 0),
    milestoneBonus: Number(user.milestone_bonus || 0),
    invitedCount: Number(invited.rows[0].c || 0),
    activeReferrals: Number(activeRef.rows[0].c || 0),
    packages: shaped,
    activePackages: shaped.filter(p => p.active).length,
    totalInvested: investedTotal,
    earnings: {
      todayOwn: Number(ownToday.toFixed(2)),
      todayReferral: Number(Number(refToday.rows[0].s || 0).toFixed(2)),
      todayTotal: Number((ownToday + Number(refToday.rows[0].s || 0)).toFixed(2)),
      totalOwn: Number(totalOwn.toFixed(2)),
      totalReferral: Number(totalReferral.toFixed(2)),
      grandTotal: Number((totalOwn + totalReferral).toFixed(2)),
    },
    points: {
      total: totalPoints,
      fromInvestment: ptsInvested,
      fromPackages: ptsPackages,
      fromReferrals: ptsReferral,
      rules: {
        perDollar: POINTS_PER_DOLLAR_INVESTED,
        perPackage: POINTS_PER_PACKAGE_OPENED,
        perReferral: POINTS_PER_ACTIVE_REFERRAL,
      },
    },
    tier: tierFor(totalPoints),
    createdAt: user.created_at,
  };
}

function sortObject(obj) {
  if (Array.isArray(obj)) return obj.map(sortObject);
  if (obj && typeof obj === 'object') {
    return Object.keys(obj).sort().reduce((acc, key) => {
      acc[key] = sortObject(obj[key]);
      return acc;
    }, {});
  }
  return obj;
}

// ---- Send an email via Resend ----
async function sendEmail(to, subject, html) {
  if (!RESEND_API_KEY) {
    console.error('RESEND_API_KEY missing - cannot send email');
    return false;
  }
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, html }),
    });
    const data = await r.json();
    if (!r.ok) {
      console.error('Resend error:', data);
      return false;
    }
    return true;
  } catch (e) {
    console.error('sendEmail failed:', e);
    return false;
  }
}

// ---- Pay referral commission + milestone bonuses (inside a transaction) ----
async function payReferral(client, referredUserId, depositAmount) {
  const ru = await client.query('SELECT referred_by FROM users WHERE id = $1', [referredUserId]);
  const referrerCode = ru.rows.length ? ru.rows[0].referred_by : null;
  if (!referrerCode) return;

  const rr = await client.query('SELECT id FROM users WHERE referral_code = $1', [referrerCode]);
  if (!rr.rows.length) return;
  const referrerId = rr.rows[0].id;
  if (referrerId === referredUserId) return;

  const commission = Number(depositAmount) * REFERRAL_RATE;
  const cid = makeId('RE');
  await client.query(
    `INSERT INTO referral_earnings (id, referrer_id, referred_id, deposit_amount, commission)
     VALUES ($1,$2,$3,$4,$5)`,
    [cid, referrerId, referredUserId, depositAmount, commission]
  );
  await client.query(
    'UPDATE users SET balance = balance + $1, referral_earnings = referral_earnings + $1 WHERE id = $2',
    [commission, referrerId]
  );

  const activeCount = await countActiveReferrals(client, referrerId);
  const paidRow = await client.query('SELECT milestone_bonus FROM users WHERE id = $1', [referrerId]);
  const alreadyPaid = Number(paidRow.rows[0].milestone_bonus || 0);

  let totalDue = 0;
  for (const m of REFERRAL_MILESTONES) {
    if (activeCount >= m.count) totalDue += m.bonus;
  }
  const toPay = totalDue - alreadyPaid;
  if (toPay > 0) {
    await client.query(
      'UPDATE users SET balance = balance + $1, milestone_bonus = milestone_bonus + $1 WHERE id = $2',
      [toPay, referrerId]
    );
    console.log(`Milestone bonus $${toPay} paid to referrer ${referrerId} (active refs: ${activeCount})`);
  }

  console.log(`Referral commission $${commission.toFixed(2)} paid to ${referrerId} for deposit ${depositAmount}`);
}

// ---- Create a package row (shared by /api/invest and the payment webhook) ----
async function createPackage(client, userId, amount, isTest = false, orderId = null) {
  const pkgId = makeId('PK');
  const dur = durationFor(amount);
  const r = await client.query(
    `INSERT INTO packages
       (id, user_id, amount, daily_profit, total_profit, active, duration_days, days_left, expires_at, is_test, order_id)
     VALUES ($1,$2,$3,0,0,TRUE,$4::int,$4::int, NOW() + ($4::int * INTERVAL '1 day'), $5, $6)
     RETURNING *`,
    [pkgId, userId, amount, dur, isTest, orderId]
  );
  return shapePackage(r.rows[0]);
}

// ---- Public: package catalogue (rates + durations) ----
// index.html reads this on load, so whatever the admin saves is what investors see.
// ---- Announcement banner: public read ----
// ==================== KYC ====================

// ---- Customer: check their own KYC status ----
app.get('/api/kyc/status', auth, async (req, res) => {
  try {
    const u = await pool.query('SELECT kyc_status FROM users WHERE id = $1', [req.userId]);
    if (!u.rows.length) return res.status(404).json({ error: 'User not found' });

    const last = await pool.query(
      `SELECT status, reject_reason, submitted_at
         FROM kyc_submissions WHERE user_id = $1
        ORDER BY submitted_at DESC LIMIT 1`,
      [req.userId]
    );

    res.json({
      status: u.rows[0].kyc_status || 'not_submitted',
      rejectReason: last.rows.length ? last.rows[0].reject_reason : null,
      submittedAt: last.rows.length ? last.rows[0].submitted_at : null,
    });
  } catch (e) {
    console.error('kyc status failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Customer: submit (or resubmit) KYC ----
app.post('/api/kyc/submit', auth, async (req, res) => {
  try {
    const { fullName, idNumber, country, idFront, idBack, selfie } = req.body;

    if (!fullName || !idNumber || !country)
      return res.status(400).json({ error: 'Please fill in your name, ID number, and country' });
    if (!idFront || !idBack || !selfie)
      return res.status(400).json({ error: 'Please attach the ID front, ID back, and a selfie photo' });

    // simple sanity check that these look like image data URLs, not something else
    const looksLikeImage = v => typeof v === 'string' && v.slice(0, 11) === 'data:image/';
    if (![idFront, idBack, selfie].every(looksLikeImage))
      return res.status(400).json({ error: 'One of the images could not be read. Please try again.' });

    const current = await pool.query('SELECT kyc_status FROM users WHERE id = $1', [req.userId]);
    if (current.rows.length && current.rows[0].kyc_status === 'approved')
      return res.status(400).json({ error: 'Your account is already verified' });
    if (current.rows.length && current.rows[0].kyc_status === 'pending')
      return res.status(400).json({ error: 'Your KYC is already under review' });

    const id = makeId('KYC');
    await pool.query(
      `INSERT INTO kyc_submissions (id, user_id, full_name, id_number, country, id_front, id_back, selfie, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending')`,
      [id, req.userId, String(fullName).trim(), String(idNumber).trim(), String(country).trim(), idFront, idBack, selfie]
    );
    await pool.query('UPDATE users SET kyc_status = $1 WHERE id = $2', ['pending', req.userId]);

    console.log(`KYC submitted by user ${req.userId} (${id})`);
    res.json({ message: 'Your documents were submitted and are now under review.', status: 'pending' });
  } catch (e) {
    console.error('kyc submit failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Admin: list KYC submissions (default: pending first) ----
app.get('/api/admin/kyc', async (req, res) => {
  try {
    const { adminKey, status } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    let where = '';
    const params = [];
    if (status && ['pending', 'approved', 'rejected'].includes(status)) {
      where = 'WHERE k.status = $1';
      params.push(status);
    }

    const r = await pool.query(
      `SELECT k.id, k.user_id, k.full_name, k.id_number, k.country, k.status,
              k.reject_reason, k.submitted_at, k.reviewed_at,
              u.email AS user_email, u.name AS user_name
         FROM kyc_submissions k
         LEFT JOIN users u ON u.id = k.user_id
         ${where}
        ORDER BY k.submitted_at DESC`,
      params
    );

    res.json(r.rows.map(row => ({
      id: row.id,
      userId: row.user_id,
      fullName: row.full_name,
      idNumber: row.id_number,
      country: row.country,
      status: row.status,
      rejectReason: row.reject_reason,
      submittedAt: row.submitted_at,
      reviewedAt: row.reviewed_at,
      userEmail: row.user_email,
      userName: row.user_name,
    })));
  } catch (e) {
    console.error('admin kyc list failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Admin: view one submission's images ----
app.get('/api/admin/kyc/:id', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const r = await pool.query(
      `SELECT k.*, u.email AS user_email, u.name AS user_name
         FROM kyc_submissions k LEFT JOIN users u ON u.id = k.user_id
        WHERE k.id = $1`,
      [req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const row = r.rows[0];

    res.json({
      id: row.id,
      userId: row.user_id,
      userEmail: row.user_email,
      userName: row.user_name,
      fullName: row.full_name,
      idNumber: row.id_number,
      country: row.country,
      idFront: row.id_front,
      idBack: row.id_back,
      selfie: row.selfie,
      status: row.status,
      rejectReason: row.reject_reason,
      submittedAt: row.submitted_at,
      reviewedAt: row.reviewed_at,
    });
  } catch (e) {
    console.error('admin kyc detail failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Admin: approve or reject a submission ----
app.post('/api/admin/kyc/review', async (req, res) => {
  try {
    const { adminKey, id, decision, reason } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!['approved', 'rejected'].includes(decision))
      return res.status(400).json({ error: 'decision must be approved or rejected' });

    const k = await pool.query('SELECT user_id FROM kyc_submissions WHERE id = $1', [id]);
    if (!k.rows.length) return res.status(404).json({ error: 'Submission not found' });

    await pool.query(
      `UPDATE kyc_submissions SET status = $1, reject_reason = $2, reviewed_at = NOW() WHERE id = $3`,
      [decision, decision === 'rejected' ? (reason || null) : null, id]
    );
    await pool.query('UPDATE users SET kyc_status = $1 WHERE id = $2', [decision, k.rows[0].user_id]);

    console.log(`ADMIN KYC ${decision} for submission ${id} (user ${k.rows[0].user_id})`);
    res.json({ message: `Marked as ${decision}.` });
  } catch (e) {
    console.error('admin kyc review failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

app.get('/api/announcement', async (req, res) => {
  try {
    const r = await pool.query('SELECT text, active, style FROM announcement WHERE id = 1');
    if (!r.rows.length) return res.json({ active: false, text: '', style: 'purple' });
    res.json({
      active: !!r.rows[0].active,
      text: r.rows[0].text || '',
      style: r.rows[0].style || 'purple',
    });
  } catch (e) {
    res.json({ active: false, text: '', style: 'purple' });
  }
});

// ---- Announcement banner: admin set ----
app.post('/api/admin/announcement', async (req, res) => {
  try {
    const { adminKey, text, active, style } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const clean = String(text || '').slice(0, 500);
    const st = ['purple', 'green', 'gold', 'red'].includes(style) ? style : 'purple';

    await pool.query(
      `UPDATE announcement SET text = $1, active = $2, style = $3, updated_at = NOW() WHERE id = 1`,
      [clean, active === true, st]
    );
    console.log(`ADMIN announcement ${active ? 'ON' : 'OFF'}: "${clean.slice(0, 60)}"`);
    res.json({ message: 'Announcement updated', text: clean, active: active === true, style: st });
  } catch (e) {
    console.error('announcement set failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

app.get('/api/packages', async (req, res) => {
  try {
    const map = await loadPackageSettings();
    const list = Object.values(map)
      .filter(p => p.active)
      .sort((a, b) => a.amount - b.amount)
      .map(p => ({
        amount: p.amount,
        minRate: p.minRate,
        maxRate: p.maxRate,
        durationDays: p.durationDays,
      }));
    res.json(list);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Admin: read every package setting (including disabled ones) ----
app.get('/api/admin/settings', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    const map = await loadPackageSettings();
    res.json(Object.values(map).sort((a, b) => a.amount - b.amount));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Admin: update one package's rates / duration / visibility ----
// body: { adminKey, amount, minRate, maxRate, durationDays, active }
app.post('/api/admin/settings', async (req, res) => {
  try {
    const { adminKey, amount, minRate, maxRate, durationDays, active } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const amt = Number(amount);
    if (!VALID_AMOUNTS.includes(amt))
      return res.status(400).json({ error: 'Invalid package amount' });

    const min = Number(minRate);
    const max = Number(maxRate);
    const dur = Number(durationDays);

    if (!isFinite(min) || !isFinite(max) || min <= 0 || max <= 0)
      return res.status(400).json({ error: 'Rates must be positive numbers' });
    if (min > max)
      return res.status(400).json({ error: 'Min rate cannot be greater than max rate' });
    if (max > 10)
      return res.status(400).json({ error: 'Max daily rate above 10% is not allowed' });
    if (!Number.isInteger(dur) || dur < 1 || dur > 1000)
      return res.status(400).json({ error: 'Duration must be between 1 and 1000 days' });

    await pool.query(
      `UPDATE package_settings
          SET min_rate = $2, max_rate = $3, duration_days = $4, active = $5, updated_at = NOW()
        WHERE amount = $1`,
      [amt, min, max, dur, active !== false]
    );

    await loadPackageSettings();
    console.log(`ADMIN updated package $${amt}: ${min}%-${max}%, ${dur} days, active=${active !== false}`);

    res.json({ message: `Package $${amt} updated`, setting: settingsFor(amt) });
  } catch (e) {
    console.error('settings update failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Public: who owns a referral code? ----
// Used for the "X invited you" banner on the landing page. Returns a first name
// only - enough to make the invite feel personal, not enough to expose anyone.
app.get('/api/referrer/:code', async (req, res) => {
  try {
    const code = String(req.params.code || '').trim();
    if (!code) return res.status(400).json({ error: 'Missing code' });

    const r = await pool.query(
      'SELECT name FROM users WHERE referral_code = $1 AND suspended IS NOT TRUE',
      [code]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Unknown code' });

    const parts = (r.rows[0].name || 'A friend').trim().split(/\s+/);
    const display = parts[0] + (parts[1] ? ' ' + parts[1][0] + '.' : '');

    res.json({ name: display });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Register ----
app.post('/api/register', async (req, res) => {
  try {
    const { name, email, phone, password, referralCode, deviceId } = req.body;
    const exists = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (exists.rows.length)
      return res.status(400).json({ error: 'Email already exists' });

    const ip = clientIp(req);
    const country = clientCountry(req);

    const hash = await bcrypt.hash(password, 10);
    const id = Date.now().toString();
    const refCode = 'REF' + Date.now();

    let referredBy = null;
    if (referralCode) {
      const rc = await pool.query('SELECT id FROM users WHERE referral_code = $1', [referralCode]);
      if (rc.rows.length) referredBy = referralCode;
    }

    await pool.query(
      `INSERT INTO users
         (id, name, email, phone, password, referral_code, referred_by, balance, total_profit,
          signup_ip, signup_country, last_ip, last_country, last_login, device_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,0,$8,$9,$8,$9,NOW(),$10)`,
      [id, name, email, phone, hash, refCode, referredBy, ip, country, deviceId || null]
    );

    const token = jwt.sign({ id }, JWT_SECRET);
    res.json({ token, user: { id, name, email, referralCode: refCode } });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Login ----
app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const r = await pool.query('SELECT * FROM users WHERE email = $1', [email]);
    if (!r.rows.length) return res.status(400).json({ error: 'User not found' });
    const user = r.rows[0];
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(400).json({ error: 'Wrong password' });

    if (user.suspended) {
      return res.status(403).json({
        error: 'This account has been suspended. Please contact support.',
        suspended: true,
      });
    }

    await pool.query(
      `UPDATE users SET last_ip = $1, last_country = $2, last_login = NOW(),
              device_id = COALESCE(device_id, $3)
        WHERE id = $4`,
      [clientIp(req), clientCountry(req), req.body.deviceId || null, user.id]
    );

    const token = jwt.sign({ id: user.id }, JWT_SECRET);
    res.json({
      token,
      user: { id: user.id, name: user.name, email: user.email, referralCode: user.referral_code },
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Forgot password ----
app.post('/api/forgot-password', async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.status(400).json({ error: 'Email is required' });

    const r = await pool.query('SELECT id, name FROM users WHERE email = $1', [email]);

    if (r.rows.length) {
      const code = Math.floor(100000 + Math.random() * 900000).toString();
      const expires = new Date(Date.now() + 15 * 60 * 1000);
      await pool.query(
        'UPDATE users SET reset_code = $1, reset_expires = $2 WHERE email = $3',
        [code, expires, email]
      );

      const html = `
        <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;border:1px solid #eee;border-radius:12px">
          <h2 style="color:#0a1f44;margin:0 0 8px">FX Pro Investment</h2>
          <p style="color:#333;font-size:15px">You requested to reset your password. Use the verification code below:</p>
          <div style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#0a1f44;text-align:center;padding:16px 0">${code}</div>
          <p style="color:#666;font-size:13px">This code will expire in 15 minutes. If you did not request this, you can safely ignore this email.</p>
        </div>`;
      await sendEmail(email, 'Your FX Pro password reset code', html);
    }

    res.json({ message: 'If an account with that email exists, a reset code has been sent.' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Reset password ----
app.post('/api/reset-password', async (req, res) => {
  try {
    const { email, code, newPassword } = req.body;
    if (!email || !code || !newPassword)
      return res.status(400).json({ error: 'Email, code and new password are required' });
    if (String(newPassword).length < 6)
      return res.status(400).json({ error: 'Password must be at least 6 characters' });

    const r = await pool.query(
      'SELECT reset_code, reset_expires FROM users WHERE email = $1',
      [email]
    );
    if (!r.rows.length) return res.status(400).json({ error: 'Invalid code' });

    const row = r.rows[0];
    if (!row.reset_code || row.reset_code !== String(code).trim())
      return res.status(400).json({ error: 'Invalid code' });
    if (!row.reset_expires || new Date(row.reset_expires) < new Date())
      return res.status(400).json({ error: 'Code has expired. Please request a new one.' });

    const hash = await bcrypt.hash(newPassword, 10);
    await pool.query(
      'UPDATE users SET password = $1, reset_code = NULL, reset_expires = NULL WHERE email = $2',
      [hash, email]
    );

    res.json({ message: 'Password has been reset successfully. You can now log in.' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Get profile ----
app.get('/api/profile', auth, async (req, res) => {
  try {
    await expireDuePackages();
    const user = await getUserWithPackages(req.userId);
    if (!user) return res.status(404).json({ error: 'Not found' });
    res.json(user);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- My referrals (user) ----
// Shows the person who they invited and what each one earned them.
// Names and emails are partially masked: the referrer does not need the full
// contact details of everyone in their downline, and the invitee did not agree
// to share them.
app.get('/api/referrals', auth, async (req, res) => {
  try {
    const me = await pool.query(
      'SELECT referral_code, referral_earnings, milestone_bonus FROM users WHERE id = $1',
      [req.userId]
    );
    if (!me.rows.length) return res.status(404).json({ error: 'Not found' });

    const code = me.rows[0].referral_code;

    // everyone who signed up with my code + what they have earned me
    const r = await pool.query(
      `SELECT u.id, u.name, u.email, u.created_at,
              COUNT(DISTINCT p.id) FILTER (WHERE p.is_test = FALSE) AS pkg_count,
              COALESCE(SUM(DISTINCT p.amount) FILTER (WHERE p.is_test = FALSE), 0) AS invested,
              COALESCE((
                SELECT SUM(re.commission) FROM referral_earnings re
                 WHERE re.referrer_id = $2 AND re.referred_id = u.id
              ), 0) AS commission
         FROM users u
         LEFT JOIN packages p ON p.user_id = u.id
        WHERE u.referred_by = $1
        GROUP BY u.id, u.name, u.email, u.created_at
        ORDER BY u.created_at DESC`,
      [code, req.userId]
    );

    const maskEmail = (e) => {
      if (!e || !e.includes('@')) return '—';
      const [a, b] = e.split('@');
      const head = a.slice(0, 1);
      return head + '•••@' + b;
    };
    const firstName = (n) => {
      const t = (n || 'User').trim().split(/\s+/);
      return t[0] + (t[1] ? ' ' + t[1][0] + '.' : '');
    };

    const list = r.rows.map(row => ({
      name: firstName(row.name),
      email: maskEmail(row.email),
      joinedAt: row.created_at,
      invested: Number(row.invested || 0),
      hasInvested: Number(row.pkg_count || 0) > 0,
      commission: Number(row.commission || 0),
    }));

    const activeCount = list.filter(x => x.hasInvested).length;

    // what the next milestone is worth
    let nextMilestone = null;
    for (const m of REFERRAL_MILESTONES) {
      if (activeCount < m.count) {
        nextMilestone = { count: m.count, bonus: m.bonus, remaining: m.count - activeCount };
        break;
      }
    }

    res.json({
      referralCode: code,
      referralRate: REFERRAL_RATE * 100,
      invitedCount: list.length,
      activeCount,
      totalCommission: Number(me.rows[0].referral_earnings || 0),
      milestoneBonus: Number(me.rows[0].milestone_bonus || 0),
      totalEarned:
        Number(me.rows[0].referral_earnings || 0) + Number(me.rows[0].milestone_bonus || 0),
      nextMilestone,
      milestones: REFERRAL_MILESTONES,
      referrals: list,
    });
  } catch (e) {
    console.error('referrals failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Monthly competition helpers ----
function monthKey(d) {
  return (d || new Date()).toISOString().slice(0, 7); // YYYY-MM
}

function monthEnd(d) {
  const now = d || new Date();
  // first instant of next month, in UTC
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

// Volume each referrer brought in during a given month.
async function competitionStandings(month) {
  const m = month || monthKey();
  const r = await pool.query(
    `SELECT re.referrer_id AS id,
            u.name,
            SUM(re.deposit_amount) AS volume,
            COUNT(DISTINCT re.referred_id) AS investors
       FROM referral_earnings re
       JOIN users u ON u.id = re.referrer_id
      WHERE to_char(re.created_at, 'YYYY-MM') = $1
      GROUP BY re.referrer_id, u.name
     HAVING SUM(re.deposit_amount) >= $2
      ORDER BY volume DESC, investors DESC
      LIMIT 20`,
    [m, COMPETITION_MIN_VOLUME]
  );

  return r.rows.map((row, i) => {
    const name = (row.name || 'User').trim().split(/\s+/);
    const display = name[0] + (name[1] ? ' ' + name[1][0] + '.' : '');
    const prizeRow = COMPETITION_PRIZES.find(p => p.rank === i + 1);
    return {
      rank: i + 1,
      userId: row.id,
      name: display,
      volume: Number(row.volume),
      investors: Number(row.investors),
      prize: prizeRow ? prizeRow.prize : 0,
    };
  });
}

// ---- Public/user: current month's competition ----
app.get('/api/competition', async (req, res) => {
  try {
    const month = monthKey();
    const standings = await competitionStandings(month);

    // if the caller is logged in, tell them where they stand
    let me = null;
    const token = req.headers.authorization?.split(' ')[1];
    if (token) {
      try {
        const decoded = jwt.verify(token, JWT_SECRET);
        const mine = standings.find(s => s.userId === decoded.id);
        if (mine) {
          me = { rank: mine.rank, volume: mine.volume, prize: mine.prize };
        } else {
          const v = await pool.query(
            `SELECT COALESCE(SUM(deposit_amount),0) AS v
               FROM referral_earnings
              WHERE referrer_id = $1 AND to_char(created_at,'YYYY-MM') = $2`,
            [decoded.id, month]
          );
          me = { rank: null, volume: Number(v.rows[0].v || 0), prize: 0 };
        }
      } catch (e) { /* not logged in - fine */ }
    }

    const endsAt = monthEnd();
    const msLeft = endsAt.getTime() - Date.now();

    res.json({
      month,
      prizes: COMPETITION_PRIZES,
      minVolume: COMPETITION_MIN_VOLUME,
      endsAt: endsAt.toISOString(),
      daysLeft: Math.max(0, Math.ceil(msLeft / 86400000)),
      standings: standings.map(({ userId, ...rest }) => rest), // don't expose user ids
      me,
    });
  } catch (e) {
    console.error('competition failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Past winners ----
app.get('/api/competition/winners', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT w.month, w.rank, w.volume, w.prize, u.name
         FROM competition_winners w
         LEFT JOIN users u ON u.id = w.user_id
        ORDER BY w.month DESC, w.rank ASC
        LIMIT 30`
    );
    res.json(r.rows.map(row => {
      const n = (row.name || 'User').trim().split(/\s+/);
      return {
        month: row.month,
        rank: row.rank,
        name: n[0] + (n[1] ? ' ' + n[1][0] + '.' : ''),
        volume: Number(row.volume),
        prize: Number(row.prize),
      };
    }));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Admin: settle a month and pay the winners ----
// body: { adminKey, month }   month = 'YYYY-MM' (defaults to last month)
// Safe to call twice: the UNIQUE(month, rank) key blocks a second payout.
app.post('/api/admin/competition/settle', async (req, res) => {
  try {
    const { adminKey } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    let month = req.body.month;
    if (!month) {
      const d = new Date();
      d.setUTCMonth(d.getUTCMonth() - 1);
      month = monthKey(d);
    }
    if (!/^\d{4}-\d{2}$/.test(month))
      return res.status(400).json({ error: 'Month must look like 2026-07' });

    const already = await pool.query('SELECT 1 FROM competition_winners WHERE month = $1 LIMIT 1', [month]);
    if (already.rows.length)
      return res.status(409).json({ error: `${month} has already been settled. Nobody was paid twice.` });

    const standings = await competitionStandings(month);
    const winners = standings.slice(0, COMPETITION_PRIZES.length).filter(w => w.prize > 0);

    if (!winners.length)
      return res.status(400).json({ error: `No one qualified for ${month}.` });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const w of winners) {
        await client.query(
          `INSERT INTO competition_winners (id, month, user_id, rank, volume, prize)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [makeId('CW'), month, w.userId, w.rank, w.volume, w.prize]
        );
        await client.query(
          `UPDATE users SET balance = balance + $1, milestone_bonus = milestone_bonus + $1
            WHERE id = $2`,
          [w.prize, w.userId]
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    const total = winners.reduce((a, w) => a + w.prize, 0);
    console.log(`ADMIN settled competition ${month}: paid $${total} to ${winners.length} winner(s)`);

    res.json({
      message: `${month} settled — $${total} paid to ${winners.length} winner(s)`,
      month,
      totalPaid: total,
      winners: winners.map(({ userId, ...rest }) => rest),
    });
  } catch (e) {
    console.error('settle failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Leaderboard ----
app.get('/api/leaderboard', async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT u.name,
             COUNT(DISTINCT ref.id) AS referrals,
             COALESCE(u.referral_earnings, 0) + COALESCE(u.milestone_bonus, 0) AS earned
      FROM users u
      JOIN users ref ON ref.referred_by = u.referral_code
      JOIN packages p ON p.user_id = ref.id AND p.is_test = FALSE
      GROUP BY u.id, u.name, u.referral_earnings, u.milestone_bonus
      ORDER BY referrals DESC, earned DESC
      LIMIT 10
    `);
    res.json(r.rows.map((row, i) => {
      const name = (row.name || 'User').trim();
      const parts = name.split(' ');
      const display = parts[0] + (parts[1] ? ' ' + parts[1][0] + '.' : '');
      return {
        rank: i + 1,
        name: display,
        referrals: Number(row.referrals),
        earned: Number(row.earned),
      };
    }));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- SECURITY: /api/invest is permanently disabled ----
// This route used to create a package for any logged-in user without payment.
// Anyone with an account could have called it from the browser console and
// granted themselves a $25,000 package for free. Packages are now created in
// exactly two places: the verified NOWPayments webhook, and the admin-only
// grant route below.
app.post('/api/invest', auth, (req, res) => {
  console.warn(`Blocked /api/invest attempt by user ${req.userId}`);
  return res.status(403).json({ error: 'Packages can only be created by completing a payment.' });
});

// ---- Grant a package manually (ADMIN ONLY) ----
// Use this for your own testing, or to activate a package for a user who paid
// outside NOWPayments. Requires ADMIN_KEY - a normal user cannot reach it.
//
// body: { adminKey, email, amount, isTest?, payReferral? }
//   isTest      -> default true. Test packages are excluded from the leaderboard.
//   payReferral -> default false. Set true to also pay the 7% referral commission.
app.post('/api/admin/grant-package', async (req, res) => {
  try {
    const { adminKey, email, amount, isTest, payReferral: doRef } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const amt = Number(amount);
    if (!VALID_AMOUNTS.includes(amt))
      return res.status(400).json({ error: 'Invalid package amount' });
    if (!email)
      return res.status(400).json({ error: 'Email is required' });

    const u = await pool.query('SELECT id, name FROM users WHERE email = $1', [String(email).trim()]);
    if (!u.rows.length)
      return res.status(404).json({ error: 'No user with that email' });

    const userId = u.rows[0].id;
    const test = isTest === undefined ? true : !!isTest;

    const client = await pool.connect();
    let pkg;
    try {
      await client.query('BEGIN');
      pkg = await createPackage(client, userId, amt, test);
      if (doRef === true) {
        await payReferral(client, userId, amt);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    console.log(`ADMIN granted ${test ? 'TEST ' : ''}package $${amt} to ${email}`);
    res.json({
      message: `${test ? 'Test package' : 'Package'} of $${amt} granted to ${email}`,
      package: pkg,
    });
  } catch (e) {
    console.error('grant-package failed:', e);
    // admin-only route, so it is safe (and much more useful) to return the real reason
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Mark a package as real / test (ADMIN ONLY) ----
// For packages that were created with the test flag by mistake but are actually
// real cash/office payments. Flipping to real makes them count in the leaderboard
// and referral stats like any paid package.
app.post('/api/admin/package/mark-real', async (req, res) => {
  try {
    const { adminKey, packageId, isTest } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!packageId) return res.status(400).json({ error: 'packageId is required' });

    const makeTest = isTest === true; // default: make it REAL
    const r = await pool.query(
      'UPDATE packages SET is_test = $1 WHERE id = $2 RETURNING id, amount, is_test',
      [makeTest, packageId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Package not found' });

    console.log(`ADMIN marked package ${packageId} as ${makeTest ? 'TEST' : 'REAL'}`);
    res.json({
      message: makeTest ? 'Package marked as test' : 'Package marked as real',
      package: { id: r.rows[0].id, amount: Number(r.rows[0].amount), isTest: r.rows[0].is_test },
    });
  } catch (e) {
    console.error('mark-real failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Delete a package (ADMIN ONLY) ----
// Handy for cleaning up test packages when you are done.
// This does NOT claw back profit already added to the user's balance.
app.post('/api/admin/delete-package', async (req, res) => {
  try {
    const { adminKey, packageId } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!packageId) return res.status(400).json({ error: 'packageId is required' });

    const r = await pool.query('DELETE FROM packages WHERE id = $1 RETURNING id, amount', [packageId]);
    if (!r.rows.length) return res.status(404).json({ error: 'Package not found' });

    console.log(`ADMIN deleted package ${packageId}`);
    res.json({ message: `Package ${packageId} deleted` });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Create a USDT payment for a package (NOWPayments) ----
// Supports three USDT networks. TRC20 has the lowest fees, ERC20 the highest.
const USDT_NETWORKS = {
  erc20: 'usdterc20',
  bep20: 'usdtbsc',
  trc20: 'usdttrc20',
};

app.post('/api/payment/create', auth, async (req, res) => {
  try {
    const { amount, network } = req.body;
    if (!VALID_AMOUNTS.includes(Number(amount)))
      return res.status(400).json({ error: 'Invalid package amount' });
    if (!NOWPAYMENTS_API_KEY)
      return res.status(500).json({ error: 'Payment not configured' });

    // default to ERC20 if an unknown/absent network is sent
    const netKey = String(network || 'erc20').toLowerCase();
    const payCurrency = USDT_NETWORKS[netKey] || USDT_NETWORKS.erc20;

    const orderId = makeId('ORD');

    await pool.query(
      `INSERT INTO payments (id, user_id, amount, status, network) VALUES ($1,$2,$3,'waiting',$4)`,
      [orderId, req.userId, amount, netKey]
    );

    const npRes = await fetch('https://api.nowpayments.io/v1/payment', {
      method: 'POST',
      headers: {
        'x-api-key': NOWPAYMENTS_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        price_amount: amount,
        price_currency: 'usd',
        pay_currency: payCurrency,
        order_id: orderId,
        order_description: `FX Pro Investment package $${amount} (${durationFor(amount)} days)`,
        ipn_callback_url: `${BACKEND_URL}/api/payment/webhook`,
      }),
    });

    const data = await npRes.json();
    if (!npRes.ok || !data.pay_address) {
      console.error('NOWPayments error:', data);
      return res.status(502).json({ error: 'Could not create payment on this network. Try another network.', details: data });
    }

    await pool.query(
      `UPDATE payments SET payment_id = $1, pay_address = $2, pay_amount = $3 WHERE id = $4`,
      [String(data.payment_id), data.pay_address, String(data.pay_amount), orderId]
    );

    res.json({
      order_id: orderId,
      payment_id: data.payment_id,
      pay_address: data.pay_address,
      pay_amount: data.pay_amount,
      pay_currency: data.pay_currency,
      network: netKey,
      price_amount: amount,
      duration_days: durationFor(amount),
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Check payment status ----
app.get('/api/payment/status', auth, async (req, res) => {
  try {
    const { order_id } = req.query;
    if (!order_id) return res.status(400).json({ error: 'Missing order_id' });
    const r = await pool.query(
      'SELECT status FROM payments WHERE id = $1 AND user_id = $2',
      [order_id, req.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json({ status: r.rows[0].status });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- NOWPayments IPN webhook ----
app.post('/api/payment/webhook', async (req, res) => {
  try {
    const sig = req.headers['x-nowpayments-sig'];
    if (!NOWPAYMENTS_IPN_SECRET || !sig)
      return res.status(401).json({ error: 'Missing signature' });

    const hmac = crypto.createHmac('sha512', NOWPAYMENTS_IPN_SECRET);
    hmac.update(JSON.stringify(sortObject(req.body)));
    const digest = hmac.digest('hex');
    if (digest !== sig)
      return res.status(401).json({ error: 'Invalid signature' });

    const { order_id, payment_status } = req.body;

    // NOWPayments reports what the customer ACTUALLY sent. Without checking it,
    // someone could request a $100 invoice, send $10, and still be credited the
    // full package. Never trust payment_status alone.
    const actuallyPaid = Number(req.body.actually_paid);
    const expectedPay  = Number(req.body.pay_amount);
    const ipnPrice     = Number(req.body.price_amount);

    if (!order_id) return res.json({ ok: true });

    // record what arrived, for the admin view
    await pool.query(
      `UPDATE payments SET actually_paid = $1 WHERE id = $2`,
      [isFinite(actuallyPaid) ? actuallyPaid : null, order_id]
    ).catch(() => {});

    // NOWPayments statuses that mean money short-arrived or reversed. None of
    // these may ever activate a package, whatever the amounts say.
    const badStatus = ['partially_paid', 'failed', 'refunded', 'expired'].includes(payment_status);
    if (badStatus) {
      await pool.query('UPDATE payments SET status = $1 WHERE id = $2', [payment_status, order_id]).catch(() => {});
      console.warn(`BLOCKED order ${order_id}: status=${payment_status}`);
      return res.json({ ok: true, blocked: payment_status });
    }

    if (payment_status === 'finished' || payment_status === 'confirmed') {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const p = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [order_id]);

        if (p.rows.length && p.rows[0].status !== 'finished') {
          const pay = p.rows[0];
          const ordered = Number(pay.amount);              // what we invoiced, in USD
          const expected = isFinite(expectedPay) ? expectedPay
                          : Number(pay.pay_amount);        // what we asked for, in USDT

          // ---- underpayment guard: verify BY DEFAULT the payment is bad ----
          // The package activates ONLY if we can positively confirm enough
          // arrived. Any missing/ambiguous field leaves verified=false = blocked.
          let verified = false;
          let reason = 'amount could not be verified';

          if (isFinite(actuallyPaid) && actuallyPaid > 0) {
            if (isFinite(expected) && expected > 0) {
              // primary check: USDT actually received vs USDT we asked for
              if (actuallyPaid >= expected * 0.99) {
                verified = true;
              } else {
                reason = `sent ${actuallyPaid} of ${expected} USDT`;
              }
            } else if (isFinite(ipnPrice) && ipnPrice > 0) {
              // fallback: the provider's USD price vs what we invoiced
              if (ipnPrice >= ordered * 0.99 && actuallyPaid >= ipnPrice * 0.99) {
                verified = true;
              } else {
                reason = `price ${ipnPrice} / paid ${actuallyPaid} below ordered ${ordered}`;
              }
            }
          } else {
            reason = `actually_paid is ${req.body.actually_paid}`;
          }

          if (!verified) {
            await client.query(
              'UPDATE payments SET status = $1 WHERE id = $2',
              ['underpaid', order_id]
            );
            await client.query('COMMIT');
            console.warn(`BLOCKED underpaid order ${order_id} for user ${pay.user_id}: ${reason}`);
            return res.json({ ok: true, blocked: 'underpaid' });
          }

          // Belt and braces against duplicate webhooks: if a package already
          // exists for this order, do not create a second one.
          const already = await client.query(
            'SELECT id FROM packages WHERE order_id = $1 LIMIT 1', [order_id]
          );
          if (already.rows.length) {
            await client.query('UPDATE payments SET status = $1 WHERE id = $2', ['finished', order_id]);
            await client.query('COMMIT');
            console.warn(`SKIPPED duplicate webhook for order ${order_id} (package already exists)`);
            return res.json({ ok: true, duplicate: true });
          }

          // amount verified -> activate the package the customer actually paid for
          const pkg = await createPackage(client, pay.user_id, ordered, false, order_id);
          await client.query('UPDATE payments SET status = $1 WHERE id = $2', ['finished', order_id]);
          await payReferral(client, pay.user_id, ordered);
          console.log(
            `Payment ${order_id} verified (${actuallyPaid}/${expected} USDT). ` +
            `Package ${pkg.id} ($${pkg.amount}) activated for user ${pay.user_id}.`
          );
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    } else {
      await pool.query('UPDATE payments SET status = $1 WHERE id = $2', [payment_status, order_id]);
    }

    res.json({ ok: true });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Is today a trading day? Mon-Fri in UTC. ----
function isTradingDay(d) {
  const day = (d || new Date()).getUTCDay(); // 0 = Sun, 6 = Sat
  return day >= 1 && day <= 5;
}

function todayKey(d) {
  return (d || new Date()).toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
}

// ---- THE payout engine. Used by both the automatic job and the admin button. ----
// `position`: null  -> random rate inside each package's own band
//             0-100 -> that point in each package's band
// `force`:    admin override to pay even on a weekend / even if already paid today
async function runPayout({ position = null, force = false, mode = 'auto' } = {}) {
  const date = todayKey();

  if (!force && !isTradingDay()) {
    return { skipped: true, reason: 'weekend', date };
  }

  await loadPackageSettings();

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Claim today. If another run already claimed it, this throws and we bail
    // out — that is the whole point. No double payouts, ever.
    if (!force) {
      try {
        await client.query(
          `INSERT INTO payout_log (pay_date, packages_paid, total_paid, mode)
           VALUES ($1, 0, 0, $2)`,
          [date, mode]
        );
      } catch (e) {
        await client.query('ROLLBACK');
        return { skipped: true, reason: 'already_paid_today', date };
      }
    }

    // close out anything that reached its end date
    const completed = await expireDuePackages(client);

    // pay only packages still inside their duration
    const pkgs = await client.query(
      `SELECT * FROM packages
        WHERE active = TRUE
          AND (expires_at IS NULL OR expires_at > NOW())
        FOR UPDATE`
    );

    // ---- ONE rate per package tier, per day ----
    // Pick the day's rate for each tier ONCE, up front. Every $100 package gets
    // the same rate as every other $100 package today. Without this, two people
    // who bought the same package on the same day see different profits, which
    // looks broken even though the maths is fine.
    const dayRates = {};
    for (const amt of VALID_AMOUNTS) {
      const cfg = settingsFor(amt);
      const span = cfg.maxRate - cfg.minRate;
      const frac = position !== null ? (position / 100) : Math.random();
      dayRates[amt] = cfg.minRate + span * frac;
    }

    let paidCount = 0;
    let totalPaid = 0;
    let referralPaid = 0;
    const breakdown = {};

    // cache: userId -> referrer's user id (or null). Avoids a lookup per package.
    const referrerCache = {};
    async function referrerOf(userId) {
      if (referrerCache[userId] !== undefined) return referrerCache[userId];
      const u = await client.query('SELECT referred_by FROM users WHERE id = $1', [userId]);
      const code = u.rows.length ? u.rows[0].referred_by : null;
      let refId = null;
      if (code) {
        const rr = await client.query(
          'SELECT id FROM users WHERE referral_code = $1 AND suspended IS NOT TRUE',
          [code]
        );
        if (rr.rows.length && rr.rows[0].id !== userId) refId = rr.rows[0].id;
      }
      referrerCache[userId] = refId;
      return refId;
    }

    for (const pkg of pkgs.rows) {
      const amt = Number(pkg.amount);
      const cfg = settingsFor(amt);
      // fall back for any package amount not in the catalogue
      const r = dayRates[amt] !== undefined
        ? dayRates[amt]
        : cfg.minRate + (cfg.maxRate - cfg.minRate) * (position !== null ? position / 100 : Math.random());
      const profit = (Number(pkg.amount) * r) / 100;

      await client.query(
        'UPDATE packages SET daily_profit = $1, total_profit = total_profit + $1 WHERE id = $2',
        [profit, pkg.id]
      );
      await client.query(
        'UPDATE users SET balance = balance + $1, total_profit = total_profit + $1 WHERE id = $2',
        [profit, pkg.user_id]
      );

      paidCount++;
      totalPaid += profit;
      const key = '$' + Number(pkg.amount);
      breakdown[key] = breakdown[key] || { count: 0, rate: Number(r.toFixed(3)) };
      breakdown[key].count++;

      // ---- referrer's ongoing share of this profit ----
      // Paid by the company, not deducted from the invitee. Test packages excluded.
      if (!pkg.is_test && REFERRAL_PROFIT_SHARE > 0) {
        const refId = await referrerOf(pkg.user_id);
        if (refId) {
          const share = profit * REFERRAL_PROFIT_SHARE;
          if (share > 0) {
            await client.query(
              `UPDATE users
                  SET balance = balance + $1, referral_earnings = referral_earnings + $1
                WHERE id = $2`,
              [share, refId]
            );
            await client.query(
              `INSERT INTO referral_earnings (id, referrer_id, referred_id, deposit_amount, commission)
               VALUES ($1,$2,$3,$4,$5)`,
              [makeId('RP'), refId, pkg.user_id, 0, share]
            );
            referralPaid += share;
          }
        }
      }
    }

    // record the real numbers
    await client.query(
      `INSERT INTO payout_log (pay_date, packages_paid, total_paid, mode)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (pay_date) DO UPDATE
         SET packages_paid = $2, total_paid = $3, mode = $4`,
      [date, paidCount, totalPaid, mode]
    );

    await syncDaysLeft(client);
    await client.query('COMMIT');

    console.log(`[payout ${mode}] ${date}: paid ${paidCount} package(s), $${totalPaid.toFixed(2)}, referral $${referralPaid.toFixed(2)}, completed ${completed}`);

    return {
      skipped: false,
      date,
      packagesPaid: paidCount,
      packagesCompleted: completed,
      totalPaid: Number(totalPaid.toFixed(2)),
      referralPaid: Number(referralPaid.toFixed(2)),
      breakdown,
      mode,
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ---- Distribute daily profit (admin) ----
// Only packages that have NOT reached their end date get paid.
// Expired packages are completed first, so they can never earn an extra day.
app.post('/api/admin/distribute', async (req, res) => {
  try {
    const { adminKey, rate, force } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    let position = null;
    if (rate !== undefined && rate !== null && rate !== '') {
      position = Number(rate);
      if (!isFinite(position) || position < 0 || position > 100)
        return res.status(400).json({ error: 'Rate position must be between 0 and 100' });
    }

    const result = await runPayout({ position, force: force === true, mode: 'manual' });

    if (result.skipped) {
      const why = result.reason === 'weekend'
        ? 'Today is not a trading day (markets are closed Sat/Sun).'
        : 'Profit has already been paid today. Nothing was paid twice.';
      return res.status(409).json({ error: why, ...result });
    }

    res.json({
      message: position !== null
        ? `Profit distributed at ${position}% of each package's range`
        : `Profit distributed at a random rate inside each package's range`,
      ...result,
    });
  } catch (e) {
    console.error('distribute failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Payout history (admin) ----
app.get('/api/admin/payouts', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    const r = await pool.query(
      `SELECT * FROM payout_log ORDER BY pay_date DESC LIMIT 60`
    );
    res.json(r.rows.map(row => ({
      date: row.pay_date,
      packagesPaid: Number(row.packages_paid || 0),
      totalPaid: Number(row.total_paid || 0),
      mode: row.mode,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Expiry check (admin) ----
// Kept for compatibility with the old admin panel button. It no longer
// "counts down" a day by hand - it just closes out anything past its end date.
// Durations now run off expires_at, so nothing breaks if this is never called.
app.post('/api/admin/tick-day', async (req, res) => {
  try {
    const { adminKey } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const completed = await expireDuePackages();
    await syncDaysLeft();

    res.json({ message: `Expiry check done. ${completed} package(s) completed.` });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Package overview (admin) ----
app.get('/api/admin/packages', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    await expireDuePackages();

    const r = await pool.query(`
      SELECT p.*, u.name AS user_name, u.email AS user_email
        FROM packages p
        LEFT JOIN users u ON u.id = p.user_id
       ORDER BY p.created_at DESC
    `);
    res.json(r.rows.map(row => ({
      ...shapePackage(row),
      userName: row.user_name,
      userEmail: row.user_email,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Buy a package using account balance (Thursdays only) ----
// Lets a customer reinvest the balance they've earned into a new package,
// without sending USDT. Available only on Thursdays (UTC). The package amount
// is deducted from the balance in full.
app.post('/api/buy-with-balance', auth, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!VALID_AMOUNTS.includes(amount))
      return res.status(400).json({ error: 'Please choose a valid package amount' });

    if (new Date().getUTCDay() !== 4)
      return res.status(400).json({ error: 'Buying with balance is only available on Thursdays (UTC).' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const u = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [req.userId]);
      if (!u.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'User not found' }); }

      const balance = Number(u.rows[0].balance);
      if (amount > balance) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Not enough balance. You have $${balance.toFixed(2)}.` });
      }

      await client.query('UPDATE users SET balance = balance - $1 WHERE id = $2', [amount, req.userId]);
      const pkg = await createPackage(client, req.userId, amount, false, 'BAL-' + makeId('').slice(0, 10));
      // log it as an adjustment so it appears in history
      await client.query(
        `INSERT INTO balance_adjustments (id, user_id, amount, reason, created_at)
         VALUES ($1,$2,$3,$4,NOW())`,
        [makeId('ADJ'), req.userId, -amount, `Bought $${amount} package with balance`]
      ).catch(() => {});
      await client.query('COMMIT');

      console.log(`User ${req.userId} bought $${amount} package with balance.`);
      res.json({ message: `Your $${amount} package is now active.`, package: pkg });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('buy-with-balance failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Step 1: request a withdrawal -> email a confirmation code ----
// Nothing is created and no balance moves here. If someone steals a session
// token they still cannot move money without access to the email inbox.
app.post('/api/withdraw', auth, async (req, res) => {
  try {
    const { amount, address, network } = req.body;
    const amt = Number(amount);
    const net = ['erc20','bep20','trc20'].includes(String(network||'').toLowerCase())
      ? String(network).toLowerCase() : 'erc20';

    if (!amt || amt < 30)
      return res.status(400).json({ error: 'Minimum withdrawal is $30' });
    if (!address || String(address).trim().length < 10)
      return res.status(400).json({ error: 'Please enter a valid USDT wallet address' });

    const _wday = new Date().getUTCDay(); // 0 = Sunday, 6 = Saturday
    if (_wday !== 0 && _wday !== 6)
      return res.status(400).json({ error: 'Withdrawals are only available on Saturdays and Sundays (UTC).' });

    const u = await pool.query('SELECT email, name, balance, skip_withdraw_code FROM users WHERE id = $1', [req.userId]);
    if (!u.rows.length) return res.status(404).json({ error: 'User not found' });

    const balance = Number(u.rows[0].balance);
    if (amt > balance)
      return res.status(400).json({ error: 'Amount exceeds your available balance' });

    // 10% fee: the full amt leaves the balance, but only netSend is paid out.
    const feeAmt  = Math.round(amt * WITHDRAW_FEE_RATE * 100) / 100;
    const netSend = Math.round((amt - feeAmt) * 100) / 100;

    // ---- trusted account: create the withdrawal directly, no email code ----
    if (u.rows[0].skip_withdraw_code === true) {
      const wid = makeId('WD');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ur = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [req.userId]);
        if (amt > Number(ur.rows[0].balance)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'Amount exceeds your available balance' });
        }
        await client.query('UPDATE users SET balance = balance - $1 WHERE id = $2', [amt, req.userId]);
        await client.query(
          `INSERT INTO withdrawals (id, user_id, amount, address, status, network, fee, net_amount)
           VALUES ($1,$2,$3,$4,'pending',$5,$6,$7)`,
          [wid, req.userId, amt, String(address).trim(), net, feeAmt, netSend]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      console.log(`Withdrawal ${wid} created without code (trusted account ${req.userId}, req $${amt}, fee $${feeAmt}, send $${netSend})`);
      return res.json({
        message: `Your withdrawal has been submitted. After the 10% fee, $${netSend.toFixed(2)} will be sent. Please allow up to 48 hours.`,
        id: wid,
        fee: feeAmt,
        netAmount: netSend,
      });
    }

    // one pending request at a time
    await pool.query('DELETE FROM withdraw_codes WHERE user_id = $1', [req.userId]);

    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const reqId = makeId('WC');
    const expires = new Date(Date.now() + 15 * 60 * 1000);

    await pool.query(
      `INSERT INTO withdraw_codes (id, user_id, amount, address, code, expires_at, network)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [reqId, req.userId, amt, String(address).trim(), code, expires, net]
    );

    const addr = String(address).trim();
    const shortAddr = addr.slice(0, 8) + '...' + addr.slice(-6);

    const html = `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;padding:24px;border:1px solid #eee;border-radius:12px">
        <h2 style="color:#0a1f44;margin:0 0 8px">FX Pro Investment</h2>
        <p style="color:#333;font-size:15px">You requested a withdrawal. Use this code to confirm it:</p>
        <div style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#0a1f44;text-align:center;padding:16px 0">${code}</div>
        <div style="background:#f7f8fa;border-radius:8px;padding:14px;margin:8px 0 16px">
          <p style="margin:0 0 6px;color:#333;font-size:14px"><b>Amount:</b> $${amt.toFixed(2)}</p>
          <p style="margin:0;color:#333;font-size:14px"><b>To:</b> ${shortAddr}</p>
        </div>
        <p style="color:#666;font-size:13px">This code expires in 15 minutes.</p>
        <p style="color:#b91c1c;font-size:13px"><b>If you did not request this, someone may have access to your account. Change your password immediately.</b></p>
      </div>`;

    const sent = await sendEmail(u.rows[0].email, 'Confirm your FX Pro withdrawal', html);
    if (!sent)
      return res.status(502).json({ error: 'Could not send the confirmation email. Please try again.' });

    const e = u.rows[0].email;
    const masked = e.slice(0, 1) + '•••@' + e.split('@')[1];

    res.json({
      requiresCode: true,
      requestId: reqId,
      message: `We sent a 6-digit code to ${masked}. Enter it to confirm your withdrawal.`,
      email: masked,
    });
  } catch (e) {
    console.error('withdraw request failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Step 2: confirm with the emailed code -> the withdrawal is created ----
app.post('/api/withdraw/confirm', auth, async (req, res) => {
  try {
    const { requestId, code } = req.body;
    if (!requestId || !code)
      return res.status(400).json({ error: 'Code is required' });

    const r = await pool.query(
      'SELECT * FROM withdraw_codes WHERE id = $1 AND user_id = $2',
      [requestId, req.userId]
    );
    if (!r.rows.length)
      return res.status(404).json({ error: 'This request no longer exists. Please start again.' });

    const wc = r.rows[0];

    if (new Date(wc.expires_at) < new Date()) {
      await pool.query('DELETE FROM withdraw_codes WHERE id = $1', [requestId]);
      return res.status(400).json({ error: 'The code has expired. Please start again.' });
    }

    if (Number(wc.attempts) >= 5) {
      await pool.query('DELETE FROM withdraw_codes WHERE id = $1', [requestId]);
      return res.status(429).json({ error: 'Too many wrong codes. Please start again.' });
    }

    if (String(wc.code) !== String(code).trim()) {
      await pool.query('UPDATE withdraw_codes SET attempts = attempts + 1 WHERE id = $1', [requestId]);
      const left = 5 - (Number(wc.attempts) + 1);
      return res.status(400).json({ error: `Wrong code. ${left} attempt${left === 1 ? '' : 's'} left.` });
    }

    const amt = Number(wc.amount);
    const wid = makeId('WD');
    const feeAmt  = Math.round(amt * WITHDRAW_FEE_RATE * 100) / 100;
    const netSend = Math.round((amt - feeAmt) * 100) / 100;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // re-check the balance now, not when the code was sent
      const u = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [req.userId]);
      const balance = Number(u.rows[0].balance);
      if (amt > balance) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Amount exceeds your available balance' });
      }

      await client.query('UPDATE users SET balance = balance - $1 WHERE id = $2', [amt, req.userId]);
      await client.query(
        `INSERT INTO withdrawals (id, user_id, amount, address, status, network, fee, net_amount)
         VALUES ($1,$2,$3,$4,'pending',$5,$6,$7)`,
        [wid, req.userId, amt, wc.address, wc.network || 'erc20', feeAmt, netSend]
      );
      await client.query('DELETE FROM withdraw_codes WHERE id = $1', [requestId]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    console.log(`Withdrawal ${wid} confirmed by email for user ${req.userId} (req $${amt}, fee $${feeAmt}, send $${netSend})`);

    res.json({
      message: `Your withdrawal has been confirmed. After the 10% fee, $${netSend.toFixed(2)} will be sent. Please allow up to 48 hours.`,
      id: wid,
    });
  } catch (e) {
    console.error('withdraw confirm failed:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- My transaction history (user) ----
// Everything that has moved this user's balance: deposits (packages activating),
// daily profit, referral commission, and their own withdrawals.
app.get('/api/my/transactions', auth, async (req, res) => {
  try {
    const out = [];

    // withdrawals
    const w = await pool.query(
      `SELECT id, amount, address, status, created_at
         FROM withdrawals WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.userId]
    );
    w.rows.forEach(r => out.push({
      type: 'withdrawal',
      amount: -Number(r.amount),
      status: r.status,
      address: r.address,
      date: r.created_at,
    }));

    // packages purchased (deposits)
    const p = await pool.query(
      `SELECT amount, created_at, is_test FROM packages
        WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.userId]
    );
    p.rows.forEach(r => out.push({
      type: 'deposit',
      amount: Number(r.amount),
      status: r.is_test ? 'test' : 'confirmed',
      date: r.created_at,
    }));

    // referral commissions earned
    const re = await pool.query(
      `SELECT commission, created_at FROM referral_earnings
        WHERE referrer_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.userId]
    );
    re.rows.forEach(r => out.push({
      type: 'commission',
      amount: Number(r.commission),
      status: 'confirmed',
      date: r.created_at,
    }));

    // manual balance adjustments made by the admin
    const ba = await pool.query(
      `SELECT amount, reason, created_at FROM balance_adjustments
        WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [req.userId]
    );
    ba.rows.forEach(r => out.push({
      type: 'adjustment',
      amount: Number(r.amount),
      status: Number(r.amount) >= 0 ? 'added' : 'deducted',
      note: r.reason || '',
      date: r.created_at,
    }));

    out.sort((a, b) => new Date(b.date) - new Date(a.date));

    // summary of withdrawals specifically
    const wSummary = {
      totalWithdrawn: w.rows.filter(r => r.status === 'approved')
        .reduce((a, r) => a + Number(r.amount), 0),
      pending: w.rows.filter(r => r.status === 'pending')
        .reduce((a, r) => a + Number(r.amount), 0),
      count: w.rows.length,
    };

    res.json({ transactions: out.slice(0, 60), withdrawals: wSummary });
  } catch (e) {
    console.error('transactions failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- List withdrawals (admin) ----
app.get('/api/admin/withdrawals', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const r = await pool.query(`
      SELECT w.id, w.amount, w.address, w.status, w.created_at, w.network, w.fee, w.net_amount,
             u.name AS user_name, u.email AS user_email
      FROM withdrawals w
      LEFT JOIN users u ON u.id = w.user_id
      ORDER BY w.created_at DESC
    `);
    res.json(r.rows.map(row => ({
      id: row.id,
      amount: Number(row.amount),
      fee: row.fee != null ? Number(row.fee) : 0,
      netAmount: row.net_amount != null ? Number(row.net_amount) : Number(row.amount),
      address: row.address,
      status: row.status,
      network: row.network || 'erc20',
      createdAt: row.created_at,
      userName: row.user_name,
      userEmail: row.user_email,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Approve a withdrawal (admin) ----
app.post('/api/admin/withdraw/approve', async (req, res) => {
  try {
    const { adminKey, id } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    const r = await pool.query('SELECT status FROM withdrawals WHERE id = $1', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    if (r.rows[0].status !== 'pending')
      return res.status(400).json({ error: 'Already processed' });
    await pool.query('UPDATE withdrawals SET status = $1 WHERE id = $2', ['approved', id]);
    res.json({ message: 'Withdrawal approved' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Reject a withdrawal (admin) -> refund balance ----
app.post('/api/admin/withdraw/reject', async (req, res) => {
  try {
    const { adminKey, id } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const r = await pool.query('SELECT user_id, amount, status FROM withdrawals WHERE id = $1', [id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    if (r.rows[0].status !== 'pending')
      return res.status(400).json({ error: 'Already processed' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('UPDATE withdrawals SET status = $1 WHERE id = $2', ['rejected', id]);
      await client.query('UPDATE users SET balance = balance + $1 WHERE id = $2',
        [Number(r.rows[0].amount), r.rows[0].user_id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    res.json({ message: 'Withdrawal rejected and amount refunded' });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Duplicate-account detection (admin) ----
// Groups accounts that share an IP or a device fingerprint. This flags clusters
// for you to LOOK AT - it does not judge them. Families, offices, universities
// and whole mobile carriers legitimately share an IP, so an automatic ban here
// would lock out real customers. Read the cluster, then decide.
app.get('/api/admin/fraud-check', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    // accounts sharing a signup IP
    const byIp = await pool.query(`
      SELECT u.signup_ip AS key,
             COUNT(*) AS accounts,
             json_agg(json_build_object(
               'id', u.id, 'name', u.name, 'email', u.email,
               'country', u.signup_country, 'createdAt', u.created_at,
               'referredBy', u.referred_by,
               'invested', COALESCE((
                  SELECT SUM(p.amount) FROM packages p
                   WHERE p.user_id = u.id AND p.is_test = FALSE), 0)
             ) ORDER BY u.created_at) AS users
        FROM users u
       WHERE u.signup_ip IS NOT NULL
       GROUP BY u.signup_ip
      HAVING COUNT(*) > 1
       ORDER BY COUNT(*) DESC
       LIMIT 50
    `);

    // accounts sharing a device fingerprint (much stronger signal than IP)
    const byDevice = await pool.query(`
      SELECT u.device_id AS key,
             COUNT(*) AS accounts,
             json_agg(json_build_object(
               'id', u.id, 'name', u.name, 'email', u.email,
               'country', u.signup_country, 'createdAt', u.created_at,
               'referredBy', u.referred_by,
               'invested', COALESCE((
                  SELECT SUM(p.amount) FROM packages p
                   WHERE p.user_id = u.id AND p.is_test = FALSE), 0)
             ) ORDER BY u.created_at) AS users
        FROM users u
       WHERE u.device_id IS NOT NULL AND u.device_id <> ''
       GROUP BY u.device_id
      HAVING COUNT(*) > 1
       ORDER BY COUNT(*) DESC
       LIMIT 50
    `);

    const shape = (rows, type) => rows.map(r => {
      const users = r.users || [];
      // the part that actually matters: is one of these accounts referring the others?
      const codes = {};
      users.forEach(u => { if (u.referredBy) codes[u.referredBy] = (codes[u.referredBy] || 0) + 1; });
      const selfReferral = Object.values(codes).some(c => c > 0) && Object.keys(codes).length > 0;

      return {
        type,
        key: r.key,
        accounts: Number(r.accounts),
        sharedReferrer: selfReferral ? Object.keys(codes)[0] : null,
        users,
      };
    });

    const ipClusters = shape(byIp.rows, 'ip');
    const deviceClusters = shape(byDevice.rows, 'device');

    res.json({
      deviceClusters,   // strongest signal
      ipClusters,       // weaker - can be a whole family or carrier
      note: 'Shared IPs are common (families, offices, mobile carriers). Review before acting.',
    });
  } catch (e) {
    console.error('fraud-check failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Suspend / unsuspend an account (admin) ----
// body: { adminKey, userId, suspended, reason }
// ---- Edit a user's email (admin) ----
// For fixing a typo in an address. Validates format and blocks duplicates so
// two accounts can never share an email.
// ---- Adjust a user's balance up or down (admin) ----
// body: { adminKey, userId, amount, reason }   amount may be negative to deduct.
// Recorded in balance_adjustments and never allowed to push a balance below 0.
app.post('/api/admin/user/balance', async (req, res) => {
  try {
    const { adminKey, userId, reason } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const delta = Number(req.body.amount);
    if (!isFinite(delta) || delta === 0)
      return res.status(400).json({ error: 'Enter an amount (positive to add, negative to deduct)' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const u = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!u.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'User not found' });
      }

      const current = Number(u.rows[0].balance);
      const next = current + delta;
      if (next < 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Cannot deduct $${Math.abs(delta)} — balance is only $${current.toFixed(2)}` });
      }

      await client.query('UPDATE users SET balance = $1 WHERE id = $2', [next, userId]);
      await client.query(
        `INSERT INTO balance_adjustments (id, user_id, amount, reason) VALUES ($1,$2,$3,$4)`,
        [makeId('BA'), userId, delta, (reason || '').trim() || null]
      );
      await client.query('COMMIT');

      console.log(`ADMIN adjusted balance for ${userId}: ${delta > 0 ? '+' : ''}${delta} (now ${next})`);
      res.json({
        message: `${delta > 0 ? 'Added' : 'Deducted'} $${Math.abs(delta).toFixed(2)}. New balance: $${next.toFixed(2)}`,
        balance: next,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('balance adjust failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

app.post('/api/admin/user/email', async (req, res) => {
  try {
    const { adminKey, userId, email } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!userId || !email) return res.status(400).json({ error: 'userId and email are required' });

    const clean = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean))
      return res.status(400).json({ error: 'That does not look like a valid email address' });

    // no other account may already use it
    const dupe = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1 AND id <> $2', [clean, userId]);
    if (dupe.rows.length)
      return res.status(409).json({ error: 'Another account already uses that email' });

    const r = await pool.query(
      'UPDATE users SET email = $1 WHERE id = $2 RETURNING id, name, email',
      [clean, userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });

    console.log(`ADMIN changed email for user ${userId} -> ${clean}`);
    res.json({ message: 'Email updated', user: r.rows[0] });
  } catch (e) {
    console.error('email update failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Toggle email-code requirement on withdrawals (admin) ----
// When skip = true, this account withdraws without the email confirmation code.
// Use only for accounts you fully trust; the code is an anti-theft protection.
// ---- Adjust a user's balance (admin) ----
// Add or subtract from a balance to fix a problem. Every change is logged as a
// transaction so it shows up in the user's history and can be audited later.
// body: { adminKey, userId, delta, note }  delta may be negative.
app.post('/api/admin/user/balance', async (req, res) => {
  try {
    const { adminKey, userId, delta, note } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const amount = Number(delta);
    if (!isFinite(amount) || amount === 0)
      return res.status(400).json({ error: 'Enter a non-zero amount' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const u = await client.query('SELECT balance FROM users WHERE id = $1 FOR UPDATE', [userId]);
      if (!u.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'User not found' });
      }

      const current = Number(u.rows[0].balance);
      const next = current + amount;
      if (next < 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Balance can't go below $0 (current $${current.toFixed(2)})` });
      }

      await client.query('UPDATE users SET balance = $1 WHERE id = $2', [next, userId]);

      // log it so it appears in the user's history and can be audited
      await client.query(
        `INSERT INTO balance_adjustments (id, user_id, amount, reason, created_at)
         VALUES ($1,$2,$3,$4,NOW())`,
        [makeId('ADJ'), userId, amount, note || (amount > 0 ? 'Admin credit' : 'Admin debit')]
      ).catch(() => {}); // don't fail the adjustment if the log table differs

      await client.query('COMMIT');
      console.log(`ADMIN balance ${amount > 0 ? '+' : ''}${amount} for ${userId} (${current} -> ${next})`);

      res.json({
        message: `${amount > 0 ? 'Added' : 'Removed'} $${Math.abs(amount).toFixed(2)}. New balance: $${next.toFixed(2)}`,
        balance: next,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  } catch (e) {
    console.error('balance adjust failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

app.post('/api/admin/user/withdraw-code', async (req, res) => {
  try {
    const { adminKey, userId, skip } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const on = skip === true;
    const r = await pool.query(
      'UPDATE users SET skip_withdraw_code = $1 WHERE id = $2 RETURNING id, email, skip_withdraw_code',
      [on, userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });

    console.log(`ADMIN set skip_withdraw_code=${on} for ${r.rows[0].email}`);
    res.json({
      message: on
        ? 'This account can now withdraw without the email code.'
        : 'This account will need the email code again.',
      user: { id: r.rows[0].id, skipWithdrawCode: r.rows[0].skip_withdraw_code },
    });
  } catch (e) {
    console.error('withdraw-code toggle failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

app.post('/api/admin/user/suspend', async (req, res) => {
  try {
    const { adminKey, userId, suspended, reason } = req.body;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });
    if (!userId) return res.status(400).json({ error: 'userId is required' });

    const on = suspended !== false;

    const r = await pool.query(
      `UPDATE users
          SET suspended = $1,
              suspended_reason = $2,
              suspended_at = CASE WHEN $1 THEN NOW() ELSE NULL END
        WHERE id = $3
      RETURNING id, name, email, suspended`,
      [on, on ? (reason || null) : null, userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });

    const u = r.rows[0];
    console.log(`ADMIN ${on ? 'SUSPENDED' : 'restored'} account ${u.email}${reason ? ' - ' + reason : ''}`);

    res.json({
      message: on
        ? `${u.email} has been suspended. They can no longer log in.`
        : `${u.email} has been restored.`,
      user: { id: u.id, name: u.name, email: u.email, suspended: u.suspended },
    });
  } catch (e) {
    console.error('suspend failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Payments list (admin) ----
// Shows what was invoiced vs what actually arrived, so underpayments are visible
// instead of silently activating a package.
app.get('/api/admin/payments', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const r = await pool.query(`
      SELECT p.id, p.amount, p.pay_amount, p.actually_paid, p.status, p.created_at,
             u.name AS user_name, u.email AS user_email
        FROM payments p
        LEFT JOIN users u ON u.id = p.user_id
       ORDER BY p.created_at DESC
       LIMIT 100
    `);

    res.json(r.rows.map(row => ({
      id: row.id,
      ordered: Number(row.amount),
      expected: row.pay_amount ? Number(row.pay_amount) : null,
      received: row.actually_paid != null ? Number(row.actually_paid) : null,
      status: row.status,
      createdAt: row.created_at,
      userName: row.user_name,
      userEmail: row.user_email,
    })));
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

// ---- Get all users (admin) ----
// ---- One user's referral detail (admin) ----
// Who they invited, how many actually invested, and the total volume that
// downline brought in. Lets you see at a glance whether an account is a genuine
// promoter or is stacking self-referrals.
app.get('/api/admin/user/:id/referrals', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    const meRow = await pool.query('SELECT referral_code FROM users WHERE id = $1', [req.params.id]);
    if (!meRow.rows.length) return res.status(404).json({ error: 'User not found' });
    const code = meRow.rows[0].referral_code;

    // everyone who signed up under this code
    const invitees = await pool.query(
      `SELECT u.id, u.name, u.email, u.created_at, u.signup_ip, u.device_id,
              COALESCE((SELECT SUM(p.amount) FROM packages p
                         WHERE p.user_id = u.id AND p.is_test = FALSE), 0) AS invested,
              COALESCE((SELECT COUNT(*) FROM packages p
                         WHERE p.user_id = u.id AND p.is_test = FALSE), 0) AS pkgs
         FROM users u
        WHERE u.referred_by = $1
        ORDER BY u.created_at DESC`,
      [code]
    );

    // commission this referrer has earned from that downline
    const earned = await pool.query(
      'SELECT COALESCE(SUM(commission),0) AS s FROM referral_earnings WHERE referrer_id = $1',
      [req.params.id]
    );

    const rows = invitees.rows.map(r => ({
      id: r.id,
      name: r.name,
      email: r.email,
      createdAt: r.created_at,
      invested: Number(r.invested),
      packages: Number(r.pkgs),
      hasInvested: Number(r.invested) > 0,
      signupIp: r.signup_ip,
      deviceId: r.device_id,
    }));

    const totalVolume = rows.reduce((a, r) => a + r.invested, 0);
    const investedCount = rows.filter(r => r.hasInvested).length;

    res.json({
      referralCode: code,
      invitedCount: rows.length,
      investedCount,
      totalVolume,
      commissionEarned: Number(earned.rows[0].s || 0),
      invitees: rows,
    });
  } catch (e) {
    console.error('admin referral detail failed:', e);
    res.status(500).json({ error: 'Server error: ' + (e.message || e) });
  }
});

app.get('/api/admin/users', async (req, res) => {
  try {
    const { adminKey } = req.query;
    if (adminKey !== process.env.ADMIN_KEY)
      return res.status(403).json({ error: 'Forbidden' });

    await expireDuePackages();

    const users = await pool.query('SELECT id FROM users ORDER BY created_at ASC');
    const result = [];
    for (const row of users.rows) {
      result.push(await getUserWithPackages(row.id));
    }
    res.json(result);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---- Auth middleware ----
function auth(req, res, next) {
  const token = req.headers.authorization?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No token' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.userId = decoded.id;
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }

  // A token issued before the suspension would otherwise still work.
  pool.query('SELECT suspended FROM users WHERE id = $1', [req.userId])
    .then(r => {
      if (!r.rows.length) return res.status(401).json({ error: 'Invalid token' });
      if (r.rows[0].suspended) {
        return res.status(403).json({
          error: 'This account has been suspended. Please contact support.',
          suspended: true,
        });
      }
      next();
    })
    .catch(() => res.status(500).json({ error: 'Server error' }));
}

// ---- Background jobs ----
// Everything below runs on its own. Nobody has to remember to click anything.
//
// The daily payout is protected by the payout_log primary key, so running this
// every hour is safe: the first successful run of the day claims the date and
// every later attempt is a no-op. A missed hour, a restart, or a redeploy
// cannot cause a double payment or a skipped day.
function startBackgroundJobs() {
  const run = async () => {
    // 1) close out packages that reached their end date
    try {
      const n = await expireDuePackages();
      await syncDaysLeft();
      if (n) console.log(`[expiry] completed ${n} package(s)`);
    } catch (e) {
      console.error('[expiry] failed:', e);
    }

    // 2) pay today's profit, if it is a trading day and it has not been paid yet
    try {
      const r = await runPayout({ position: null, force: false, mode: 'auto' });
      if (r.skipped && r.reason === 'already_paid_today') {
        // normal: this is the expected result for 23 of the 24 hourly runs
      } else if (r.skipped && r.reason === 'weekend') {
        // normal: markets are closed
      } else if (!r.skipped) {
        console.log(`[payout] AUTO paid ${r.packagesPaid} package(s), $${r.totalPaid}`);
      }
    } catch (e) {
      console.error('[payout] failed:', e);
    }
  };

  run();
  setInterval(run, 60 * 60 * 1000); // every hour
}

// ---- Start server after DB is ready ----
initDb()
  .then(() => loadPackageSettings())
  .then(() => {
    startBackgroundJobs();
    app.listen(PORT, () => console.log(`FX Pro server running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('Failed to init database:', err);
    process.exit(1);
  });
