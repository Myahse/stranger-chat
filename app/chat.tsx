"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Gender = "man" | "woman";
type Phase = "start" | "waiting" | "chatting" | "ended";

interface Msg {
  id: number | string; // string = not yet confirmed by the server
  mine: boolean;
  body: string;
  pending?: boolean;
}

type ServerState =
  | { status: "idle" }
  | { status: "waiting" }
  | { status: "chatting"; roomId: string; messages: Msg[] }
  | { status: "ended"; roomId: string; reason: "left" | "disconnected"; messages: Msg[] };

interface Session {
  id: string;
  token: string;
  gender: Gender;
}

const SESSION_KEY = "strangr.session";
const GENDER_KEY = "strangr.gender";
const MAX_LENGTH = 1000;

class SessionLost extends Error {}

async function api<T>(path: string, payload: object): Promise<{ ok: boolean; data: T }> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    cache: "no-store",
  });
  if (res.status === 401) throw new SessionLost();
  const data = (await res.json().catch(() => ({}))) as T;
  return { ok: res.ok, data };
}

export default function Chat() {
  const [gender, setGender] = useState<Gender | null>(null);
  const [phase, setPhase] = useState<Phase>("start");
  const [messages, setMessages] = useState<Msg[]>([]);
  const [endReason, setEndReason] = useState<"left" | "disconnected" | "you">("left");
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const session = useRef<Session | null>(null);
  const gen = useRef(0); // bumped on every Next/Leave; late responses from an older generation are ignored
  const roomId = useRef<string | null>(null);
  const after = useRef(0);
  const phaseRef = useRef<Phase>("start");
  const logEnd = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  const go = useCallback((p: Phase) => {
    phaseRef.current = p;
    setPhase(p);
  }, []);

  useEffect(() => {
    const g = localStorage.getItem(GENDER_KEY);
    if (g === "man" || g === "woman") setGender(g);
    try {
      const s = JSON.parse(sessionStorage.getItem(SESSION_KEY) ?? "null");
      if (s?.id && s?.token) session.current = s;
    } catch {}
  }, []);

  const lost = useCallback(() => {
    gen.current++;
    session.current = null;
    sessionStorage.removeItem(SESSION_KEY);
    roomId.current = null;
    go("start");
    setNotice("Your session expired. Start again.");
  }, [go]);

  const merge = useCallback((incoming: Msg[]) => {
    if (incoming.length === 0) return;
    after.current = Math.max(after.current, ...incoming.map((m) => Number(m.id)));
    setMessages((prev) => {
      const next = [...prev];
      const known = new Set(prev.map((m) => m.id));
      for (const m of incoming) {
        if (known.has(m.id)) continue;
        // Our own message came back before the send finished: swap it in for the pending copy.
        const pendingIdx = m.mine ? next.findIndex((p) => p.pending && p.body === m.body) : -1;
        if (pendingIdx >= 0) next[pendingIdx] = m;
        else next.push(m);
      }
      return next;
    });
  }, []);

  const apply = useCallback(
    (state: ServerState, forGen: number) => {
      if (forGen !== gen.current) return;
      switch (state.status) {
        case "waiting":
          go("waiting");
          break;
        case "chatting":
          if (roomId.current !== state.roomId) {
            roomId.current = state.roomId;
            after.current = 0;
            setMessages([]);
            go("chatting");
          }
          merge(state.messages);
          break;
        case "ended":
          if (roomId.current === state.roomId) merge(state.messages);
          setEndReason(state.reason);
          go("ended");
          break;
        case "idle":
          if (phaseRef.current !== "start") {
            setEndReason("left");
            go("ended");
          }
          break;
      }
    },
    [go, merge],
  );

  const next = useCallback(async () => {
    const s = session.current;
    if (!s) return;
    const myGen = ++gen.current;
    roomId.current = null;
    after.current = 0;
    setMessages([]);
    setDraft("");
    go("waiting");
    try {
      const { data } = await api<ServerState>("/api/next", s);
      apply(data, myGen);
    } catch (e) {
      if (e instanceof SessionLost) lost();
    }
  }, [apply, go, lost]);

  async function start() {
    if (!gender || busy) return;
    setBusy(true);
    setNotice(null);
    localStorage.setItem(GENDER_KEY, gender);
    try {
      if (!session.current || session.current.gender !== gender) {
        const { ok, data } = await api<{ id: string; token: string }>("/api/session", { gender });
        if (!ok) throw new Error();
        session.current = { ...data, gender };
        sessionStorage.setItem(SESSION_KEY, JSON.stringify(session.current));
      }
      await next();
    } catch {
      setNotice("Couldn't connect. Check your connection and try again.");
      go("start");
    } finally {
      setBusy(false);
    }
  }

  async function leave() {
    gen.current++;
    roomId.current = null;
    go("start");
    const s = session.current;
    if (s) await api("/api/leave", s).catch(() => {});
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const body = draft.trim();
    const s = session.current;
    if (!body || !s || phaseRef.current !== "chatting") return;
    const tempId = `tmp-${Date.now()}-${Math.random()}`;
    setDraft("");
    setMessages((prev) => [...prev, { id: tempId, mine: true, body, pending: true }]);
    try {
      const { ok, data } = await api<{ ok: boolean; message?: Msg; error?: string }>("/api/send", { ...s, body });
      if (ok && data.message) {
        const real = data.message;
        setMessages((prev) =>
          prev.some((m) => m.id === real.id)
            ? prev.filter((m) => m.id !== tempId)
            : prev.map((m) => (m.id === tempId ? real : m)),
        );
      } else {
        setMessages((prev) => prev.filter((m) => m.id !== tempId));
        if (data.error) setNotice(data.error);
      }
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      if (err instanceof SessionLost) lost();
      else setNotice("Message not sent. Check your connection.");
    }
  }

  // Poll the server while waiting for a match or chatting.
  useEffect(() => {
    if (phase !== "waiting" && phase !== "chatting") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      const s = session.current;
      const myGen = gen.current;
      if (!s) return;
      try {
        const { data } = await api<ServerState>("/api/poll", { ...s, after: after.current });
        if (!stopped) apply(data, myGen);
      } catch (e) {
        if (e instanceof SessionLost) return lost();
      }
      if (!stopped) timer = setTimeout(tick, phase === "waiting" ? 1500 : 1000);
    };
    timer = setTimeout(tick, phase === "waiting" ? 1500 : 600);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [phase, apply, lost]);

  // Esc = Next, from anywhere in the chat.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && (phaseRef.current === "chatting" || phaseRef.current === "ended")) {
        e.preventDefault();
        void next();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [next]);

  // Tell the server we left when the tab closes, so the stranger isn't left waiting.
  useEffect(() => {
    const onHide = () => {
      const s = session.current;
      if (s && phaseRef.current !== "start") {
        navigator.sendBeacon("/api/leave", new Blob([JSON.stringify(s)], { type: "application/json" }));
      }
    };
    window.addEventListener("pagehide", onHide);
    return () => window.removeEventListener("pagehide", onHide);
  }, []);

  useEffect(() => {
    if (phase === "chatting") input.current?.focus();
  }, [phase]);

  useEffect(() => {
    logEnd.current?.scrollIntoView({ block: "end" });
  }, [messages, phase]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const lookingFor = gender === "man" ? "a woman" : "a man";

  if (phase === "start") {
    return (
      <main className="start">
        <div className="start-inner">
          <p className="brand">
            <span className="logo" aria-hidden>
              <ChatIcon />
            </span>
            strangr
          </p>
          <h1>Talk to a stranger.</h1>
          <p className="lede">No sign-up, no profile. Say who you are and we&rsquo;ll pair you with someone at random.</p>

          <fieldset className="genders">
            <legend>I am a</legend>
            {(["man", "woman"] as const).map((g) => (
              <label key={g} className="gender">
                <input type="radio" name="gender" value={g} checked={gender === g} onChange={() => setGender(g)} />
                <span className="gender-name">{g === "man" ? "Man" : "Woman"}</span>
                <span className="gender-hint">You&rsquo;ll meet {g === "man" ? "women" : "men"}</span>
              </label>
            ))}
          </fieldset>

          <button className="btn btn-primary btn-lg" onClick={start} disabled={!gender || busy}>
            {busy ? "Connecting…" : "Start chatting"}
          </button>
          {notice && <p className="notice" role="alert">{notice}</p>}
          <p className="fine">18+ only. Be kind. Press Next any time to move on.</p>
        </div>
      </main>
    );
  }

  const ended = phase === "ended";
  const status =
    phase === "waiting" ? `Looking for ${lookingFor}…` : ended ? "Chat ended" : "Connected to a stranger";

  return (
    <div className="chat">
      <header className="bar">
        <div className={`peer peer-${phase}`}>
          <span className="avatar" aria-hidden>
            ?
          </span>
          <span className="peer-text">
            <span className="peer-name">{phase === "waiting" ? "Searching…" : "Stranger"}</span>
            <span className="status">{status}</span>
          </span>
        </div>
        <button className="btn btn-ghost" onClick={leave}>
          Leave
        </button>
      </header>

      <section className="log" aria-live="polite">
        {phase === "waiting" ? (
          <div className="waiting">
            <div className="pulse" aria-hidden />
            <p>Looking for {lookingFor}…</p>
            <p className="fine">This can take a moment if few people are online.</p>
          </div>
        ) : (
          <>
            <p className="system">You&rsquo;re now chatting with a stranger. Say hi!</p>
            {messages.map((m) => (
              <div key={m.id} className={`msg ${m.mine ? "msg-mine" : "msg-theirs"}${m.pending ? " msg-pending" : ""}`}>
                <span className="sr-only">{m.mine ? "You:" : "Stranger:"}</span>
                {m.body}
              </div>
            ))}
            {ended && (
              <p className="system system-end">
                {endReason === "disconnected" ? "The stranger disconnected." : "The stranger left the chat."}
              </p>
            )}
          </>
        )}
        <div ref={logEnd} />
      </section>

      {notice && <p className="notice notice-float" role="alert">{notice}</p>}

      <footer className="composer">
        <button
          className={`btn ${ended ? "btn-primary" : "btn-secondary"} btn-next`}
          onClick={next}
          disabled={phase === "waiting"}
          title="Next stranger (Esc)"
        >
          Next <kbd>Esc</kbd>
        </button>
        <form className="send" onSubmit={send}>
          <input
            ref={input}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            maxLength={MAX_LENGTH}
            placeholder={phase === "chatting" ? "Type a message…" : ended ? "Press Next for someone new" : "Waiting…"}
            disabled={phase !== "chatting"}
            aria-label="Message"
            autoComplete="off"
          />
          <button
            className="btn btn-primary btn-icon"
            type="submit"
            disabled={phase !== "chatting" || !draft.trim()}
            aria-label="Send"
            title="Send"
          >
            <SendIcon />
          </button>
        </form>
      </footer>
    </div>
  );
}

function ChatIcon() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
    </svg>
  );
}

function SendIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  );
}
