// 같이 공부방 — 방 코드 하나로 두 사람이 같은 타이머·할 일·공부 시간을 본다.
// 방마다 Durable Object 하나가 상태를 들고 있고, WebSocket으로 바뀔 때마다 둘에게 보낸다.
import { DurableObject } from "cloudflare:workers";

const SLOTS = ["left", "right"];
const ROOM_RE = /^[a-z0-9]{4,16}$/;

// 화면은 GitHub Pages(hyunra.kr)에서만 열린다. 다른 사이트에서 이 서버로 붙는 걸 막는다.
function originOk(origin) {
  if (!origin) return false;
  if (origin === "https://hyunra.kr" || origin === "https://www.hyunra.kr" || origin === "https://hyunra94.github.io") return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin); // 로컬 개발
}

// ---- 방 비밀번호: PBKDF2-SHA256 + 방마다 다른 소금 ----
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
async function hashPass(pass, saltHex) {
  const salt = new Uint8Array(saltHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey("raw", enc.encode(pass), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 }, key, 256);
  return hex(bits);
}
async function makeAuth(pass) {
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await hashPass(pass, salt) };
}
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
const PASS_MIN = 4, PASS_MAX = 64;
const FAIL_WINDOW = 15 * 60000, FAIL_MAX = 8;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const m = url.pathname.match(/^\/api\/room\/([^/]+)\/ws$/);
    if (m) {
      const code = m[1].toLowerCase();
      if (!ROOM_RE.test(code)) return new Response("방 코드가 올바르지 않아요", { status: 400 });
      if (!originOk(request.headers.get("Origin"))) return new Response("허용되지 않은 곳이에요", { status: 403 });
      if (request.headers.get("Upgrade") !== "websocket") return new Response("WebSocket만 받아요", { status: 426 });
      const stub = env.ROOM.get(env.ROOM.idFromName(code));
      return stub.fetch(request);
    }
    if (url.pathname.startsWith("/api/")) return new Response("Not found", { status: 404 });
    return new Response("Not found", { status: 404 });
  },
};

// 한국 시간 기준 날짜 (YYYY-MM-DD)
function dayKey(ms) {
  return new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

function freshState() {
  return {
    settings: { focusMin: 25, breakMin: 5, autoNext: true },
    timer: { mode: "idle", running: false, endsAt: 0, left: 0, segStart: 0, round: 0 },
    people: {
      left: { name: "뇽", avatar: "🐰", todos: [] },
      right: { name: "양", avatar: "🐻", todos: [] },
    },
    log: {}, // { "2026-12-24": { left: ms, right: ms, rounds: n } }
  };
}

const clampText = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);
const AVATARS = ["🐰","🐻","🐱","🐶","🦊","🐼","🐹","🐧","🐥","🐨","🦁","🐯","🐸","🦄","🍓","🌷","⭐","☁️"];
const DEFAULT_NAME = { left: "뇽", right: "양" };
const newId = () => Math.random().toString(36).slice(2, 10);

export class StudyRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.state = null;
    this.auth = null;
    this.fails = []; // 비밀번호 틀린 시각들 (메모리에만)
    ctx.blockConcurrencyWhile(async () => {
      this.state = (await ctx.storage.get("state")) || freshState();
      this.auth = (await ctx.storage.get("auth")) || null;
      // 예전 기본 이름(나/너, 자리 1/2)은 뇽/양으로
      for (const [s, olds] of [["left", ["나", "자리 1"]], ["right", ["너", "자리 2"]]]) {
        if (olds.includes(this.state.people[s].name)) this.state.people[s].name = DEFAULT_NAME[s];
      }
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    let slot = url.searchParams.get("slot");
    if (!SLOTS.includes(slot)) slot = "view";

    // 비밀번호를 맞히기 전까지는 아무것도 보내지 않고, 보낸 것도 받지 않는다
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [slot]);
    server.serializeAttachment({ slot, authed: false });
    server.send(JSON.stringify({ type: "hello", hasPassword: !!this.auth }));
    return new Response(null, { status: 101, webSocket: client });
  }

  // 지금 연결된 자리(left/right). exclude: 막 닫히는 소켓
  onlineSlots(exclude) {
    const set = new Set();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude || ws.readyState > 1) continue;
      const a = ws.deserializeAttachment();
      if (a && a.authed && SLOTS.includes(a.slot)) set.add(a.slot);
    }
    return set;
  }

  // 집중 중이면 segStart부터 지금까지를, 접속해 있는 사람에게 공부 시간으로 더한다
  settle(now, exclude) {
    const t = this.state.timer;
    if (t.mode !== "focus" || !t.running || !t.segStart) return;
    const delta = Math.max(0, Math.min(now, t.endsAt) - t.segStart);
    if (delta > 0) {
      const day = (this.state.log[dayKey(now)] ||= { left: 0, right: 0, rounds: 0 });
      for (const s of this.onlineSlots(exclude)) day[s] = (day[s] || 0) + delta;
    }
    t.segStart = Math.min(now, t.endsAt);
  }

  async save() {
    // 오래된 기록은 60일만 남긴다
    const keys = Object.keys(this.state.log).sort();
    while (keys.length > 60) delete this.state.log[keys.shift()];
    await this.ctx.storage.put("state", this.state);
  }

  broadcast(extra = {}) {
    const online = [...this.onlineSlots()];
    const msg = JSON.stringify({ type: "state", state: this.state, online, now: Date.now(), ...extra });
    this.sendAuthed(msg);
  }

  sendAuthed(msg) {
    for (const ws of this.ctx.getWebSockets()) {
      if (!ws.deserializeAttachment()?.authed) continue;
      try { ws.send(msg); } catch {}
    }
  }

  async handleAuth(ws, msg) {
    const now = Date.now();
    const reply = (o) => ws.send(JSON.stringify({ type: "authFail", ...o }));
    this.fails = this.fails.filter((t) => now - t < FAIL_WINDOW);
    if (this.fails.length >= FAIL_MAX) return reply({ reason: "locked" });

    const pass = typeof msg.pass === "string" ? msg.pass : "";
    if (!this.auth) {
      // 아직 비밀번호가 없는 방: 처음 정하는 사람이 정한다
      if (!msg.create) return reply({ reason: "needSet" });
      if (pass.length < PASS_MIN || pass.length > PASS_MAX) return reply({ reason: "short" });
      this.auth = await makeAuth(pass);
      await this.ctx.storage.put("auth", this.auth);
    } else {
      const h = await hashPass(pass, this.auth.salt);
      if (!sameText(h, this.auth.hash)) {
        this.fails.push(now);
        return reply({ reason: "wrong", left: Math.max(0, FAIL_MAX - this.fails.length) });
      }
    }

    this.settle(now); // 새 사람이 들어오기 전까지의 공부 시간을 먼저 정리
    const a = ws.deserializeAttachment() || {};
    ws.serializeAttachment({ ...a, authed: true });
    ws.send(JSON.stringify({ type: "authOk" }));
    await this.save();
    this.broadcast();
  }

  async setAlarm() {
    const t = this.state.timer;
    if (t.running && t.endsAt) await this.ctx.storage.setAlarm(t.endsAt);
    else await this.ctx.storage.deleteAlarm();
  }

  // 집중 → 휴식, 휴식 → 집중(자동 이어가기가 꺼져 있으면 대기)
  transition(now) {
    const t = this.state.timer;
    const st = this.state.settings;
    if (t.mode === "focus") {
      this.settle(now);
      t.round += 1;
      const day = (this.state.log[dayKey(now)] ||= { left: 0, right: 0, rounds: 0 });
      day.rounds = (day.rounds || 0) + 1;
      t.mode = "break";
      t.running = true;
      t.endsAt = now + st.breakMin * 60000;
      t.segStart = 0;
      return "break";
    }
    if (t.mode === "break") {
      if (st.autoNext) {
        t.mode = "focus";
        t.running = true;
        t.endsAt = now + st.focusMin * 60000;
        t.segStart = now;
        return "focus";
      }
      t.mode = "idle";
      t.running = false;
      t.endsAt = 0;
      t.segStart = 0;
      return "breakEnd";
    }
    return null;
  }

  async alarm() {
    const now = Date.now();
    const t = this.state.timer;
    if (!t.running) return;
    if (now + 300 < t.endsAt) { await this.setAlarm(); return; }
    const event = this.transition(Math.max(now, t.endsAt));
    await this.save();
    await this.setAlarm();
    this.broadcast({ event });
  }

  async webSocketMessage(ws, raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    const att = ws.deserializeAttachment() || {};
    if (msg.type === "auth") { if (!att.authed) await this.handleAuth(ws, msg); return; }
    if (!att.authed) return;
    const me = att.slot;
    const now = Date.now();
    const s = this.state;
    const t = s.timer;
    let event = null;

    switch (msg.type) {
      case "setPass": {
        // 비밀번호 바꾸기: 지금 비밀번호를 한 번 더 확인
        const reply = (o) => ws.send(JSON.stringify({ type: "passResult", ...o }));
        if (typeof msg.old !== "string" || typeof msg.pass !== "string") return reply({ ok: false, reason: "wrong" });
        if (!sameText(await hashPass(msg.old, this.auth.salt), this.auth.hash)) {
          this.fails.push(now);
          return reply({ ok: false, reason: "wrong" });
        }
        if (msg.pass.length < PASS_MIN || msg.pass.length > PASS_MAX) return reply({ ok: false, reason: "short" });
        this.auth = await makeAuth(msg.pass);
        await this.ctx.storage.put("auth", this.auth);
        return reply({ ok: true });
      }

      case "ping":
        ws.send(JSON.stringify({ type: "pong", now }));
        return;

      case "start":
        if (t.mode === "idle") {
          t.mode = "focus"; t.running = true;
          t.endsAt = now + s.settings.focusMin * 60000; t.segStart = now;
          event = "focus";
        }
        break;
      case "pause":
        if (t.running) {
          this.settle(now);
          t.left = Math.max(0, t.endsAt - now); t.running = false; t.segStart = 0;
        }
        break;
      case "resume":
        if (!t.running && t.mode !== "idle") {
          t.running = true; t.endsAt = now + t.left;
          if (t.mode === "focus") t.segStart = now;
        }
        break;
      case "skip":
        if (t.mode !== "idle") {
          if (!t.running) { t.running = true; t.endsAt = now; if (t.mode === "focus") t.segStart = now; }
          event = this.transition(now);
        }
        break;
      case "reset":
        this.settle(now);
        t.mode = "idle"; t.running = false; t.endsAt = 0; t.left = 0; t.segStart = 0;
        break;

      case "settings": {
        const f = Math.round(Number(msg.focusMin)), b = Math.round(Number(msg.breakMin));
        if (f >= 1 && f <= 180) s.settings.focusMin = f;
        if (b >= 1 && b <= 60) s.settings.breakMin = b;
        if (typeof msg.autoNext === "boolean") s.settings.autoNext = msg.autoNext;
        break;
      }

      case "name":
        if (SLOTS.includes(msg.slot)) s.people[msg.slot].name = clampText(msg.name, 12) || DEFAULT_NAME[msg.slot];
        break;

      case "avatar":
        if (SLOTS.includes(msg.slot) && msg.slot === me && AVATARS.includes(msg.avatar)) s.people[msg.slot].avatar = msg.avatar;
        else return;
        break;

      case "todoAdd": {
        const who = SLOTS.includes(msg.slot) ? msg.slot : me;
        const text = clampText(msg.text, 80);
        if (!SLOTS.includes(who) || !text) return;
        const list = s.people[who].todos;
        if (list.length >= 40) return;
        list.push({ id: newId(), text, done: false });
        break;
      }
      case "todoToggle":
      case "todoDel": {
        if (!SLOTS.includes(msg.slot)) return;
        const list = s.people[msg.slot].todos;
        const i = list.findIndex((x) => x.id === msg.id);
        if (i < 0) return;
        if (msg.type === "todoToggle") list[i].done = !list[i].done;
        else list.splice(i, 1);
        break;
      }
      case "todoClearDone":
        if (!SLOTS.includes(msg.slot)) return;
        s.people[msg.slot].todos = s.people[msg.slot].todos.filter((x) => !x.done);
        break;

      case "poke": {
        // 저장 없이 둘에게만 알림
        const out = JSON.stringify({ type: "poke", from: me, kind: msg.kind === "cheer" ? "cheer" : "poke", now });
        this.sendAuthed(out);
        return;
      }
      default:
        return;
    }

    await this.save();
    await this.setAlarm();
    this.broadcast(event ? { event } : {});
  }

  async webSocketClose(ws) {
    this.settle(Date.now(), ws); // 나간 사람 몫까지 정리
    try { ws.close(1000, "bye"); } catch {}
    await this.save();
    this.broadcast();
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
