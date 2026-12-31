import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const SCRYPT_DKLEN = 32;

const SESSION_TTL_MS = 12 * 3600 * 1000;
const SESSION_MAX_AGE_MS = 24 * 3600 * 1000;
const MAX_SESSIONS = 256;
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_FAILURES = 10;

export class AuthHttpError extends Error {
  readonly statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

interface SavedAuthRecord {
  username: string;
  algorithm: string;
  salt: string;
  hash: string;
  updatedAt: string;
}

interface SessionEntry {
  username: string;
  createdAt: number;
  expiresAt: number;
}

function hashPassword(password: string, saltHex?: string): { salt: string; hash: string } {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, SCRYPT_DKLEN, SCRYPT_PARAMS);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyPasswordHash(password: string, saltHex: string, expectedHex: string): boolean {
  try {
    const { hash } = hashPassword(password, saltHex);
    return timingSafeEqualStr(hash, expectedHex);
  } catch {
    return false;
  }
}

function digestToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf-8').digest('hex');
}

function validateUsername(raw: unknown): string {
  const val = String(raw || '').trim();
  if (!USERNAME_RE.test(val)) {
    throw new AuthHttpError('Username must be 3–32 characters (letters, numbers, ., _, -).', 400);
  }
  return val;
}

function validatePassword(raw: unknown, label = 'Password'): string {
  const val = String(raw || '');
  if (val.length < 8 || val.length > 128 || CTRL_RE.test(val)) {
    throw new AuthHttpError(`${label} must be 8–128 printable characters.`, 400);
  }
  return val;
}

export class ExpressAuthManager {
  private readonly authFile: string;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly failures = new Map<string, number[]>();

  constructor(authFile: string) {
    this.authFile = authFile;
  }

  private getEnvCredentials(): { username: string; password: string } | null {
    const password = process.env.MULTISTAR_ADMIN_PASSWORD || '';
    if (!password) return null;
    const username = (process.env.MULTISTAR_ADMIN_USER || 'admin').trim() || 'admin';
    return { username, password };
  }

  private readSavedRecord(): SavedAuthRecord | null {
    if (!fs.existsSync(this.authFile)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.authFile, 'utf-8'));
      if (
        parsed &&
        typeof parsed === 'object' &&
        typeof parsed.username === 'string' &&
        typeof parsed.salt === 'string' &&
        typeof parsed.hash === 'string' &&
        parsed.username &&
        parsed.salt &&
        parsed.hash
      ) {
        return parsed as SavedAuthRecord;
      }
    } catch {
      return null;
    }
    return null;
  }

  private writeSavedRecord(username: string, salt: string, hash: string): void {
    fs.mkdirSync(path.dirname(this.authFile), { recursive: true });
    const record: SavedAuthRecord = {
      username,
      algorithm: 'scrypt',
      salt,
      hash,
      updatedAt: new Date().toISOString(),
    };
    const tmpFile = `${this.authFile}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmpFile, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmpFile, 0o600);
    fs.renameSync(tmpFile, this.authFile);
  }

  private pruneSessions(now: number): void {
    for (const [key, sess] of this.sessions.entries()) {
      if (now >= sess.expiresAt) {
        this.sessions.delete(key);
      }
    }
    if (this.sessions.size > MAX_SESSIONS) {
      const sorted = [...this.sessions.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt);
      for (const [key] of sorted.slice(0, this.sessions.size - MAX_SESSIONS)) {
        this.sessions.delete(key);
      }
    }
  }

  private createSession(username: string): { token: string; username: string; expiresAt: string } {
    const now = Date.now();
    this.pruneSessions(now);
    const token = crypto.randomBytes(32).toString('base64url');
    const digest = digestToken(token);
    const expiresAt = now + SESSION_TTL_MS;
    this.sessions.set(digest, { username, createdAt: now, expiresAt });
    return {
      token,
      username,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  private checkRateLimit(clientIp: string, now: number): void {
    const list = (this.failures.get(clientIp) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
    if (list.length > 0) this.failures.set(clientIp, list);
    else this.failures.delete(clientIp);
    if (list.length >= RATE_MAX_FAILURES) {
      throw new AuthHttpError('Too many failed login attempts. Please wait 5 minutes and try again.', 429);
    }
  }

  private recordFailure(clientIp: string, now: number): void {
    const list = (this.failures.get(clientIp) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
    list.push(now);
    this.failures.set(clientIp, list);
  }

  verifyBearer(authHeader: string | undefined): { username: string; expiresAt: string } | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
    const token = authHeader.slice(7).trim();
    if (!token || token.length > 256) return null;
    const digest = digestToken(token);
    const sess = this.sessions.get(digest);
    if (!sess) return null;
    const now = Date.now();
    if (now >= sess.expiresAt) {
      this.sessions.delete(digest);
      return null;
    }
    const maxExp = sess.createdAt + SESSION_MAX_AGE_MS;
    sess.expiresAt = Math.min(maxExp, now + SESSION_TTL_MS);
    return {
      username: sess.username,
      expiresAt: new Date(sess.expiresAt).toISOString(),
    };
  }

  getStatus(authHeader: string | undefined, httpsActive: boolean) {
    const envCreds = this.getEnvCredentials();
    const saved = this.readSavedRecord();
    const session = this.verifyBearer(authHeader);
    const envConfigured = envCreds !== null;
    const needsSetup = !envConfigured && saved === null;
    const defaultUsername =
      envCreds?.username || saved?.username || (process.env.MULTISTAR_ADMIN_USER || 'admin').trim() || 'admin';
    return {
      authenticated: session !== null,
      needsSetup,
      envPasswordConfigured: envConfigured,
      httpsActive,
      username: session?.username || null,
      defaultUsername,
      expiresAt: session?.expiresAt || null,
    };
  }

  setupAdmin(usernameRaw: unknown, passwordRaw: unknown) {
    const username = validateUsername(usernameRaw);
    const password = validatePassword(passwordRaw);
    if (this.getEnvCredentials() !== null) {
      throw new AuthHttpError('Admin credentials are already configured via environment variables.', 409);
    }
    if (this.readSavedRecord() !== null) {
      throw new AuthHttpError('Admin account has already been configured. Please sign in.', 409);
    }
    const { salt, hash } = hashPassword(password);
    this.writeSavedRecord(username, salt, hash);
    const session = this.createSession(username);
    return {
      ok: true,
      message: `Admin account '${username}' created and signed in.`,
      ...session,
    };
  }

  login(usernameRaw: unknown, passwordRaw: unknown, clientIp: string) {
    const username = String(usernameRaw || '').trim();
    const password = String(passwordRaw || '');
    const now = Date.now();
    this.checkRateLimit(clientIp, now);

    const envCreds = this.getEnvCredentials();
    const saved = this.readSavedRecord();
    if (!envCreds && !saved) {
      throw new AuthHttpError('Admin account is not set up yet. Complete first-run setup first.', 409);
    }

    let valid = false;
    let resolvedUser = username;
    if (envCreds) {
      const userOk = timingSafeEqualStr(username.toLowerCase(), envCreds.username.toLowerCase());
      const pwOk = timingSafeEqualStr(password, envCreds.password);
      valid = userOk && pwOk;
      resolvedUser = envCreds.username;
    } else if (saved) {
      const userOk = timingSafeEqualStr(username.toLowerCase(), saved.username.toLowerCase());
      const pwOk = verifyPasswordHash(password, saved.salt, saved.hash);
      valid = userOk && pwOk;
      resolvedUser = saved.username;
    }

    if (!valid) {
      this.recordFailure(clientIp, now);
      throw new AuthHttpError('Invalid username or password.', 401);
    }

    this.failures.delete(clientIp);
    const session = this.createSession(resolvedUser);
    return {
      ok: true,
      message: `Signed in as ${resolvedUser}.`,
      ...session,
    };
  }

  logout(authHeader: string | undefined) {
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        this.sessions.delete(digestToken(token));
      }
    }
    return { ok: true, message: 'Signed out.' };
  }

  changePassword(
    authHeader: string | undefined,
    currentPasswordRaw: unknown,
    newPasswordRaw: unknown,
    newUsernameRaw?: unknown,
  ) {
    const session = this.verifyBearer(authHeader);
    if (!session) {
      throw new AuthHttpError('Authentication required.', 401);
    }
    const currentPassword = String(currentPasswordRaw || '');
    const newPassword = validatePassword(newPasswordRaw, 'New password');

    if (this.getEnvCredentials() !== null) {
      throw new AuthHttpError(
        'Password is controlled by the MULTISTAR_ADMIN_PASSWORD environment variable. Update it there to change the password.',
        400,
      );
    }
    const saved = this.readSavedRecord();
    if (!saved) {
      throw new AuthHttpError('No saved admin account found.', 400);
    }
    if (!verifyPasswordHash(currentPassword, saved.salt, saved.hash)) {
      throw new AuthHttpError('Current password is incorrect.', 401);
    }

    const nextUser =
      newUsernameRaw && String(newUsernameRaw).trim() ? validateUsername(newUsernameRaw) : saved.username;
    const { salt, hash } = hashPassword(newPassword);
    this.writeSavedRecord(nextUser, salt, hash);
    this.sessions.clear();
    const fresh = this.createSession(nextUser);
    return {
      ok: true,
      message: 'Credentials updated successfully.',
      ...fresh,
    };
  }
}
