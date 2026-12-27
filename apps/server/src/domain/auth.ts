import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type pg from "pg";
import type { Clock } from "../clock.ts";
import { tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { CITIES, haversineKm, normalizeAllergens, type City, type Diet, type Profile } from "./rules.ts";

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
async function hashPassword(p: string) { const s = randomBytes(16); return `${s.toString("hex")}:${(await scrypt(p, s, 64)).toString("hex")}`; }
const DUMMY = `${"00".repeat(16)}:${"00".repeat(64)}`;
async function verifyPassword(p: string, stored: string) {
  const [s, h] = stored.split(":");
  return timingSafeEqual(await scrypt(p, Buffer.from(s, "hex"), 64), Buffer.from(h, "hex"));
}
export interface NewProfile { diet: Diet; allergens: string[]; city: City; budget?: number | null }
export interface ProfilePatch { diet?: Diet; allergens?: string[]; city?: City; budget?: number | null; address?: string | null; lat?: number | null; lng?: number | null }
type Kind = "session" | "mcp" | "eval";
const TTL_HOURS: Record<Kind, number> = { session: 24 * 7, mcp: 24 * 30, eval: 24 };

export function authService(pool: pg.Pool, clock: Clock) {
  async function issue(db: pg.Pool | pg.PoolClient, userId: string, kind: Kind) {
    const token = `tg_${randomBytes(32).toString("base64url")}`;
    await db.query("insert into auth_tokens(token_hash,user_id,kind,expires_at) values ($1,$2,$3,$4)", [sha(token), userId, kind, new Date(clock.now().getTime() + TTL_HOURS[kind] * 3600_000)]);
    return token;
  }
  async function createUser(kind: "normal" | "guest" | "eval", p: NewProfile, email: string | null, password: string | null) {
    const hash = password ? await hashPassword(password) : null;
    return tx(pool, async (c) => {
      const u = await c.query("insert into users(email,password_hash,kind) values ($1,$2,$3) on conflict (email) do nothing returning id", [email, hash, kind]);
      if (!u.rowCount) throw new AppError("EMAIL_TAKEN", "An account with this email already exists");
      const id: string = u.rows[0].id;
      await c.query("insert into profiles(user_id,diet,allergens,city,budget) values ($1,$2,$3,$4,$5)", [id, p.diet, normalizeAllergens(p.allergens), p.city, p.budget ?? null]);
      await c.query("insert into carts(user_id) values ($1)", [id]);
      return { userId: id, token: await issue(c, id, kind === "eval" ? "eval" : "session") };
    });
  }
  return {
    register: (email: string, password: string, p: NewProfile) => createUser("normal", p, email.toLowerCase(), password),
    guest: (p: NewProfile) => createUser("guest", p, null, null),
    evalToken: async (p: NewProfile) => (await createUser("eval", p, null, null)).token,
    async login(email: string, password: string) {
      const u = (await pool.query("select id,password_hash from users where email=$1", [email.toLowerCase()])).rows[0];
      const ok = await verifyPassword(password, u?.password_hash ?? DUMMY);
      if (!u?.password_hash || !ok) throw new AppError("INVALID_CREDENTIALS", "Email or password is incorrect", 401);
      return { userId: u.id as string, token: await issue(pool, u.id, "session") };
    },
    mcpToken: (userId: string) => issue(pool, userId, "mcp"),
    async logout(token: string) { await pool.query("update auth_tokens set revoked_at=$2 where token_hash=$1", [sha(token), clock.now()]); },
    async authenticate(token: string | undefined): Promise<string> {
      const r = token ? (await pool.query("select user_id from auth_tokens where token_hash=$1 and revoked_at is null and expires_at>$2", [sha(token), clock.now()])).rows[0] : null;
      if (!r) throw new AppError("UNAUTHENTICATED", "A valid bearer token is required", 401);
      return r.user_id;
    },
    async updateProfile(userId: string, patch: ProfilePatch) {
      return tx(pool, async (c) => {
        await c.query("select 1 from carts where user_id=$1 for update", [userId]);
        const cur = await getProfile(c, userId);
        const moved = patch.city !== undefined && patch.city !== cur.city;
        const base = moved ? { ...cur, address: null, lat: null, lng: null } : cur;
        const next: Profile = { ...base, ...patch, allergens: patch.allergens ? normalizeAllergens(patch.allergens) : cur.allergens };
        // A new address without coordinates must not keep the old address's coordinates.
        if (patch.address !== undefined && patch.lat === undefined) { next.lat = null; next.lng = null; }
        if ((next.lat === null) !== (next.lng === null)) throw new AppError("VALIDATION_ERROR", "Provide both lat and lng, or neither", 400);
        if (next.lat !== null && haversineKm({ lat: next.lat, lng: next.lng! }, CITIES[next.city]) > 60)
          throw new AppError("VALIDATION_ERROR", `Those coordinates are not in ${next.city}`, 400);
        await c.query("update profiles set diet=$2,allergens=$3,city=$4,budget=$5,address=$6,lat=$7,lng=$8 where user_id=$1", [userId, next.diet, next.allergens, next.city, next.budget, next.address, next.lat, next.lng]);
        await c.query("update carts set version=version+1 where user_id=$1", [userId]); // invalidates pending confirmations
        return next;
      });
    },
  };
}
export async function getProfile(db: pg.Pool | pg.PoolClient, userId: string): Promise<Profile> {
  const p = (await db.query("select diet,allergens,city,budget,address,lat,lng from profiles where user_id=$1", [userId])).rows[0];
  if (!p) throw new AppError("NOT_FOUND", "Profile not found", 404);
  return p;
}
