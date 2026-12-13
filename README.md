# Strangr — anonymous stranger chat

No sign-up. Pick **Man** or **Woman**, and you're paired with a random stranger of the opposite gender. Chat, then press **Next** (or `Esc`) to move on to someone else.

- **Frontend + backend:** one Next.js app, deployed on Vercel (pages + API routes).
- **Database:** Neon Postgres. The tables are created automatically on the first request — no migration step.
- **Realtime:** the browser polls the API every ~1 s, so no extra service (no WebSocket server, no Pusher) is needed.

## Run it locally

```powershell
npm install
npm run dev
```

Open http://localhost:3000 in two browser tabs (one as Man, one as Woman).
Without `DATABASE_URL`, it runs on an in-memory database (dev only, data lost on restart).
To use Neon locally instead, copy `.env.example` to `.env.local` and paste your connection string.

## Deploy to Vercel + Neon

1. **Create the database:** on https://console.neon.tech create a project, then on its dashboard click **Connect**, tick **Connection pooling**, and copy the connection string (its host contains `-pooler`).
2. **Push this folder to a GitHub repository.**
3. **Import it on Vercel:** https://vercel.com/new → pick the repository → framework is detected as Next.js.
4. Under **Environment Variables**, add `DATABASE_URL` = the Neon connection string. Deploy.

(Alternatively, add Neon from Vercel's **Storage** tab / Marketplace — it sets `DATABASE_URL` for you.)

## How it works

| Table | Holds |
| --- | --- |
| `chat_users` | One anonymous session per browser tab: gender, status (`idle` / `waiting` / `chatting`), current room, last seen. Only a hash of the session token is stored. |
| `chat_rooms` | A pairing of one man and one woman, and when/why it ended. |
| `chat_messages` | Messages of a room. |

- **Matching** (`lib/chat.ts → tryMatch`): runs under a Postgres advisory lock so two people can never grab the same partner. It picks the opposite-gender person who has waited longest, and avoids putting you straight back with the stranger you just skipped (unless nobody else is online).
- **Leaving:** pressing Next, Leave or closing the tab ends the chat; the stranger sees "The stranger left the chat". If someone's browser goes silent for 20 s, the stranger sees "disconnected".
- **Limits:** messages up to 1000 characters, at most 20 messages per 10 s per person.
- **Cleanup:** chats that ended over an hour ago (with their messages) and sessions idle for a day are deleted.

## API

All `POST`, JSON body. Every call except `/api/session` carries `{ id, token }` from `/api/session`.

| Route | Body | Does |
| --- | --- | --- |
| `/api/session` | `{ gender: "man" \| "woman" }` | Creates an anonymous session → `{ id, token }` |
| `/api/next` | | Leaves the current chat and looks for a new stranger |
| `/api/poll` | `{ after }` | Current state + messages with id > `after` |
| `/api/send` | `{ body }` | Sends a message in the current chat |
| `/api/leave` | | Ends the chat and stops looking |
