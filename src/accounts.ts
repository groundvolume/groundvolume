// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: AGPL-3.0-only
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const SESSION_DAYS = 30;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
// Verified against when the email is unknown, so a login attempt costs the same either way.
const DUMMY_HASH = "s1.AAAAAAAAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export class SignupClosedError extends Error {
  constructor() {
    super("sign-up is closed on this server");
    this.name = "SignupClosedError";
  }
}
export class EmailTakenError extends Error {
  constructor() {
    super("an account with this email already exists");
    this.name = "EmailTakenError";
  }
}
export class WeakPasswordError extends Error {
  constructor() {
    super("password must be at least 10 characters");
    this.name = "WeakPasswordError";
  }
}

export interface User {
  id: number;
  email: string;
  caller: string;
}

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `s1.${salt.toString("base64url")}.${(await scrypt(pw, salt, 32)).toString("base64url")}`;
}

export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [v, salt, hash] = stored.split(".");
  if (v !== "s1" || !salt || !hash) return false;
  const want = Buffer.from(hash, "base64url");
  const got = await scrypt(pw, Buffer.from(salt, "base64url"), want.length);
  return want.length === got.length && timingSafeEqual(want, got);
}

export class AccountService {
  constructor(private readonly db: Db, private readonly opts: { allowSignup: boolean; now?: () => Date } = { allowSignup: false }) {}

  private now() {
    return this.opts.now ? this.opts.now() : new Date();
  }

  /** Creates a user and the caller (tenant) that owns their data. The first account is always allowed; later ones need ALLOW_SIGNUP. */
  async register(emailRaw: string, password: string): Promise<User> {
    const email = emailRaw.trim().toLowerCase();
    if (password.length < 10) throw new WeakPasswordError();
    const count = Number((await this.db.query<{ n: string }>("SELECT count(*) AS n FROM users"))[0]!.n);
    if (count > 0 && !this.opts.allowSignup) throw new SignupClosedError();
    if ((await this.db.query("SELECT 1 FROM users WHERE email = $1", [email])).length > 0) throw new EmailTakenError();
    const caller = `u-${randomBytes(6).toString("hex")}`;
    // The caller starts with an unusable key; the user mints a real one from the dashboard.
    await this.db.query("INSERT INTO callers (id, key_hash) VALUES ($1,$2)", [caller, sha256(randomBytes(32).toString("hex"))]);
    const rows = await this.db.query<{ id: string }>("INSERT INTO users (email, password_hash, caller) VALUES ($1,$2,$3) RETURNING id", [email, await hashPassword(password), caller]);
    return { id: Number(rows[0]!.id), email, caller };
  }

  /** Returns a session token (shown once) or null for a wrong email or password. */
  async login(emailRaw: string, password: string): Promise<{ token: string; user: User } | null> {
    const email = emailRaw.trim().toLowerCase();
    const rows = await this.db.query<{ id: string; password_hash: string; caller: string }>("SELECT id, password_hash, caller FROM users WHERE email = $1", [email]);
    const row = rows[0];
    const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
    if (!row || !ok) return null;
    const token = `gvs_${randomBytes(32).toString("hex")}`;
    const expires = new Date(this.now().getTime() + SESSION_DAYS * 86_400_000);
    await this.db.query("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1,$2,$3)", [sha256(token), row.id, expires.toISOString()]);
    return { token, user: { id: Number(row.id), email, caller: row.caller } };
  }

  async userForSession(token: string): Promise<User | null> {
    if (!token.startsWith("gvs_")) return null;
    const rows = await this.db.query<{ id: string; email: string; caller: string }>(
      "SELECT u.id, u.email, u.caller FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > $2",
      [sha256(token), this.now().toISOString()],
    );
    return rows[0] ? { id: Number(rows[0].id), email: rows[0].email, caller: rows[0].caller } : null;
  }

  async logout(token: string): Promise<void> {
    await this.db.query("DELETE FROM sessions WHERE token_hash = $1", [sha256(token)]);
  }

  /** Mints a new API key for the user's caller (for MCP, OpenAPI tools, apps). Replaces the old key. Shown once. */
  async rotateApiKey(user: User): Promise<string> {
    const key = `gv_${randomBytes(24).toString("hex")}`;
    await this.db.query("UPDATE callers SET key_hash = $1 WHERE id = $2", [sha256(key), user.caller]);
    return key;
  }
}
