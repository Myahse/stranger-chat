import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { query, tx } from "./db";

export type Gender = "man" | "woman";

export interface User {
  id: string;
  gender: Gender;
  status: "idle" | "waiting" | "chatting";
  room_id: string | null;
}

export interface Message {
  id: number;
  mine: boolean;
  body: string;
  at: string;
}

export type ChatState =
  | { status: "idle" }
  | { status: "waiting" }
  | { status: "chatting"; roomId: string; messages: Message[] }
  | { status: "ended"; roomId: string; reason: "left" | "disconnected"; messages: Message[] };

/** A partner not heard from for this long is treated as gone. */
const PARTNER_TIMEOUT = "20 seconds";
/** Only people who polled this recently are offered as matches. */
const WAITING_FRESHNESS = "10 seconds";
const MATCH_LOCK = 727001;
export const MAX_MESSAGE_LENGTH = 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export async function createSession(gender: Gender) {
  const token = randomBytes(24).toString("base64url");
  const [row] = await query<{ id: string }>(
    "INSERT INTO chat_users (token_hash, gender) VALUES ($1, $2) RETURNING id",
    [hash(token), gender],
  );
  if (Math.random() < 0.05) void cleanup().catch(() => {});
  return { id: row.id, token };
}

/** Checks the credentials and records that the user is still here. */
export async function authenticate(id: unknown, token: unknown): Promise<User | null> {
  if (typeof id !== "string" || typeof token !== "string" || !UUID_RE.test(id)) return null;
  const [user] = await query<User>(
    `UPDATE chat_users SET last_seen = now()
      WHERE id = $1 AND token_hash = $2
      RETURNING id, gender, status, room_id`,
    [id, hash(token)],
  );
  return user ?? null;
}

async function endRoom(roomId: string, reason: "left" | "disconnected") {
  await query(
    "UPDATE chat_rooms SET ended_at = now(), ended_reason = $2 WHERE id = $1 AND ended_at IS NULL",
    [roomId, reason],
  );
}

/** Pairs a waiting user with the longest-waiting person of the opposite gender, if any. */
async function tryMatch(userId: string) {
  await tx(async (q) => {
    // One matcher at a time, so two people can never grab the same partner.
    await q("SELECT pg_advisory_xact_lock($1)", [MATCH_LOCK]);
    const [me] = await q<{ gender: Gender; status: string; last_partner_id: string | null }>(
      "SELECT gender, status, last_partner_id FROM chat_users WHERE id = $1",
      [userId],
    );
    if (!me || me.status !== "waiting") return;

    const wanted: Gender = me.gender === "man" ? "woman" : "man";
    const [partner] = await q<{ id: string }>(
      `SELECT id FROM chat_users
        WHERE status = 'waiting' AND gender = $1
          AND last_seen > now() - interval '${WAITING_FRESHNESS}'
        ORDER BY (id IS NOT DISTINCT FROM $2::uuid),          -- avoid the stranger you just skipped
                 (last_partner_id IS NOT DISTINCT FROM $3::uuid), -- and the one who just skipped you
                 waiting_since
        LIMIT 1`,
      [wanted, me.last_partner_id, userId],
    );
    if (!partner) return;

    const [manId, womanId] = me.gender === "man" ? [userId, partner.id] : [partner.id, userId];
    const [room] = await q<{ id: string }>(
      "INSERT INTO chat_rooms (man_id, woman_id) VALUES ($1, $2) RETURNING id",
      [manId, womanId],
    );
    await q(
      `UPDATE chat_users SET status = 'chatting', room_id = $1, waiting_since = NULL
        WHERE id IN ($2, $3)`,
      [room.id, userId, partner.id],
    );
  });
}

/** Ends the current chat (if any) and remembers who it was with. */
async function leaveRoom(user: User) {
  if (!user.room_id) return null;
  const [room] = await query<{ man_id: string; woman_id: string }>(
    "SELECT man_id, woman_id FROM chat_rooms WHERE id = $1",
    [user.room_id],
  );
  await endRoom(user.room_id, "left");
  return room ? (room.man_id === user.id ? room.woman_id : room.man_id) : null;
}

/** "Next": leave the current stranger and start looking for a new one. */
export async function next(user: User): Promise<ChatState> {
  const lastPartner = await leaveRoom(user);
  await query(
    `UPDATE chat_users
        SET status = 'waiting', room_id = NULL, waiting_since = now(),
            last_partner_id = COALESCE($2, last_partner_id)
      WHERE id = $1`,
    [user.id, lastPartner],
  );
  await tryMatch(user.id);
  return poll(user.id, 0);
}

/** Stop chatting and stop looking. */
export async function leave(user: User) {
  const lastPartner = await leaveRoom(user);
  await query(
    `UPDATE chat_users
        SET status = 'idle', room_id = NULL, waiting_since = NULL,
            last_partner_id = COALESCE($2, last_partner_id)
      WHERE id = $1`,
    [user.id, lastPartner],
  );
}

/** Current state plus any messages newer than `after`. */
export async function poll(userId: string, after: number): Promise<ChatState> {
  let [user] = await query<User>("SELECT id, gender, status, room_id FROM chat_users WHERE id = $1", [userId]);
  if (!user) return { status: "idle" };

  if (user.status === "waiting") {
    await tryMatch(user.id);
    [user] = await query<User>("SELECT id, gender, status, room_id FROM chat_users WHERE id = $1", [userId]);
  }
  if (user.status !== "chatting" || !user.room_id) return { status: user.status === "waiting" ? "waiting" : "idle" };

  const roomId = user.room_id;
  const [room] = await query<{ ended_at: string | null; ended_reason: string | null; partner_fresh: boolean }>(
    `SELECT r.ended_at, r.ended_reason,
            p.last_seen > now() - interval '${PARTNER_TIMEOUT}' AS partner_fresh
       FROM chat_rooms r
       LEFT JOIN chat_users p ON p.id = CASE WHEN r.man_id = $2 THEN r.woman_id ELSE r.man_id END
      WHERE r.id = $1`,
    [roomId, user.id],
  );

  let ended = !room || room.ended_at !== null;
  let reason = (room?.ended_reason as "left" | "disconnected" | null) ?? "left";
  if (room && !ended && !room.partner_fresh) {
    await endRoom(roomId, "disconnected");
    ended = true;
    reason = "disconnected";
  }

  const rows = await query<{ id: string; sender_id: string; body: string; created_at: Date | string }>(
    `SELECT id, sender_id, body, created_at FROM chat_messages
      WHERE room_id = $1 AND id > $2 ORDER BY id LIMIT 200`,
    [roomId, after],
  );
  const messages: Message[] = rows.map((m) => ({
    id: Number(m.id),
    mine: m.sender_id === user.id,
    body: m.body,
    at: new Date(m.created_at).toISOString(),
  }));

  if (!ended) return { status: "chatting", roomId, messages };

  // The stranger is gone: this user is free again until they press Next.
  await query("UPDATE chat_users SET status = 'idle', room_id = NULL WHERE id = $1 AND room_id = $2", [user.id, roomId]);
  return { status: "ended", roomId, reason, messages };
}

export type SendResult = { ok: true; message: Message } | { ok: false; error: string };

export async function send(user: User, raw: unknown): Promise<SendResult> {
  const body = typeof raw === "string" ? raw.trim() : "";
  if (!body) return { ok: false, error: "Message is empty." };
  if (body.length > MAX_MESSAGE_LENGTH) return { ok: false, error: `Messages are limited to ${MAX_MESSAGE_LENGTH} characters.` };
  if (user.status !== "chatting" || !user.room_id) return { ok: false, error: "You are not chatting with anyone." };

  const [{ recent }] = await query<{ recent: number }>(
    `SELECT count(*)::int AS recent FROM chat_messages
      WHERE sender_id = $1 AND created_at > now() - interval '10 seconds'`,
    [user.id],
  );
  if (recent >= 20) return { ok: false, error: "Slow down a little." };

  const [row] = await query<{ id: string; created_at: Date | string }>(
    `INSERT INTO chat_messages (room_id, sender_id, body)
     SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM chat_rooms WHERE id = $1 AND ended_at IS NULL)
     RETURNING id, created_at`,
    [user.room_id, user.id, body],
  );
  if (!row) return { ok: false, error: "The stranger has left." };
  return { ok: true, message: { id: Number(row.id), mine: true, body, at: new Date(row.created_at).toISOString() } };
}

/** Removes old sessions, and chats (with their messages) that ended over an hour ago. */
async function cleanup() {
  await query("DELETE FROM chat_rooms WHERE ended_at < now() - interval '1 hour'");
  await query(
    `UPDATE chat_rooms SET ended_at = now(), ended_reason = 'disconnected'
      WHERE ended_at IS NULL AND created_at < now() - interval '1 day'`,
  );
  await query("DELETE FROM chat_users WHERE last_seen < now() - interval '1 day'");
}
