import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildGuardLogMessage,
  buildPanelMessage,
  COLOR,
  ephemeralReply,
  errEmbed,
  formatWibHHMM,
} from "./discord-ui.js";
import { GrowlockMemoryStore } from "./store.js";

const DISCORD_API = "https://discord.com/api/v10";
const DISCORD_UA = "DiscordBot (https://kuyhub-growlock-render.onrender.com, 1.0)";

const PORT = Number(process.env.PORT || 10000);
const BOT_TOKEN = (process.env.DISCORD_BOT_TOKEN || "").trim();
const PUBLIC_KEY = (process.env.DISCORD_PUBLIC_KEY || "").trim();
const RELAY_TOKEN = (process.env.RELAY_TOKEN || process.env.ADMIN_TOKEN || "").trim();
const PREMIUM_ORIGIN = (
  process.env.PREMIUM_ORIGIN || "https://kuyhub-premium.nafsu1121.workers.dev"
)
  .trim()
  .replace(/\/+$/, "");

const ALLOW_PUBLIC_SERVERS =
  String(process.env.ALLOW_PUBLIC_SERVERS || "true").toLowerCase() !== "false";
const ALLOW_NON_ADMIN_GROWLUCK =
  String(process.env.ALLOW_NON_ADMIN_GROWLUCK || "true").toLowerCase() !== "false";
const ALLOWED_GUILDS = (process.env.DISCORD_GUILD_ID || "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "" && s !== "-");
const ADMIN_IDS = (process.env.DISCORD_ADMIN_IDS || "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s !== "" && s !== "-");
const OWNER_GUILD_ID = (process.env.OWNER_GUILD_ID || "1577426380256190484").trim();
const DEFAULT_GUARD_CHANNEL_ID = (
  process.env.DISCORD_GUARD_CHANNEL_ID || "1577848947458707637"
).trim();

const PANEL_EDIT_DEBOUNCE_MS = Math.max(
  2500,
  Number(process.env.PANEL_EDIT_DEBOUNCE_MS || 5000)
);
const POLL_IDLE_MS = Math.max(2500, Number(process.env.POLL_IDLE_MS || 6000));
const POLL_FAST_MS = Math.max(800, Number(process.env.POLL_FAST_MS || 1200));

const store = new GrowlockMemoryStore({
  dataDir: path.resolve("data"),
  premiumOrigin: PREMIUM_ORIGIN,
  relayToken: RELAY_TOKEN,
  panelEditDebounceMs: PANEL_EDIT_DEBOUNCE_MS,
});

function cleanSyncKey(raw) {
  const s = String(raw || "").trim();
  return /^[A-Za-z0-9_-]{10,64}$/.test(s) ? s : "";
}

function normWorldName(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 24);
}

function genPanelId() {
  return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
}

function timingSafeEqualStr(a, b) {
  const ea = Buffer.from(String(a || ""), "utf8");
  const eb = Buffer.from(String(b || ""), "utf8");
  if (ea.length !== eb.length) return false;
  return crypto.timingSafeEqual(ea, eb);
}

function hexToBytes(hex) {
  const pairs = String(hex || "").match(/.{1,2}/g) || [];
  return new Uint8Array(pairs.map((b) => parseInt(b, 16)));
}

async function verifyDiscordSignature(headers, rawBody) {
  const sig = headers["x-signature-ed25519"];
  const ts = headers["x-signature-timestamp"];
  if (!sig || !ts || !PUBLIC_KEY) return false;
  try {
    const key = await crypto.webcrypto.subtle.importKey(
      "raw",
      hexToBytes(PUBLIC_KEY),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const msg = new TextEncoder().encode(String(ts) + rawBody);
    return await crypto.webcrypto.subtle.verify("Ed25519", key, hexToBytes(String(sig)), msg);
  } catch {
    return false;
  }
}

function isDiscordAdmin(it) {
  const userId = it.member?.user?.id || it.user?.id || "";
  const permsStr = it.member?.permissions || "0";
  let isPermAdmin = false;
  try {
    isPermAdmin = (BigInt(permsStr) & 8n) === 8n;
  } catch {
    isPermAdmin = false;
  }
  return {
    isBotAdmin: userId !== "" && ADMIN_IDS.includes(userId),
    isAnyAdmin: isPermAdmin || (userId !== "" && ADMIN_IDS.includes(userId)),
  };
}

// Discord REST wrapper with automatic single retry on HTTP 429 rate-limit
async function discordRest(method, apiPath, body, retryCount = 0) {
  if (!BOT_TOKEN) {
    return { ok: false, status: 500, data: { message: "DISCORD_BOT_TOKEN belum diset" } };
  }
  const res = await fetch(`${DISCORD_API}${apiPath}`, {
    method,
    headers: {
      Authorization: `Bot ${BOT_TOKEN}`,
      "User-Agent": DISCORD_UA,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const txt = await res.text();
  let parsed = txt;
  try {
    parsed = JSON.parse(txt);
  } catch {}

  if (res.status === 429 && retryCount < 2) {
    const retryAfterSec =
      Number(res.headers.get("retry-after") || parsed?.retry_after || 1.5);
    const waitMs = Math.min(8000, Math.max(500, Math.ceil(retryAfterSec * 1000) + 120));
    await new Promise((r) => setTimeout(r, waitMs));
    return discordRest(method, apiPath, body, retryCount + 1);
  }

  return { ok: res.ok, status: res.status, data: parsed };
}

// Coalesced per-panel PATCH scheduler (protects against Discord 429)
const panelJobs = new Map();

async function executePanelRefresh(syncKey) {
  const summary = store.getSummary(syncKey);
  const meta = summary.meta;
  if (!meta?.channelId || !meta?.messageId || !BOT_TOKEN) return;

  const res = await discordRest(
    "PATCH",
    `/channels/${meta.channelId}/messages/${meta.messageId}`,
    buildPanelMessage(summary)
  );
  if (res.ok) {
    store.markPanelEditedNow(syncKey);
  } else if (res.status === 404) {
    store.updatePanelMessageRef(syncKey, meta.channelId, "");
  } else {
    console.error(`[PANEL] PATCH gagal ${syncKey}: status=${res.status}`);
  }
}

function schedulePanelRefresh(syncKey, urgent = false) {
  const summary = store.getSummary(syncKey);
  if (!summary.meta?.channelId || !summary.meta?.messageId || !BOT_TOKEN) return;

  let job = panelJobs.get(syncKey);
  if (!job) {
    job = { timer: null, inFlight: false, dirty: false };
    panelJobs.set(syncKey, job);
  }

  job.dirty = true;
  if (job.inFlight) return;

  const sess = store.ensureSess(syncKey);
  const elapsed = Date.now() - (sess.lastPanelEditAt || 0);
  const minGap = urgent ? 350 : PANEL_EDIT_DEBOUNCE_MS;
  const waitMs = Math.max(urgent ? 200 : 250, minGap - elapsed);

  if (job.timer && urgent) {
    clearTimeout(job.timer);
    job.timer = null;
  }
  if (job.timer) return;

  job.timer = setTimeout(async () => {
    job.timer = null;
    if (!job.dirty || job.inFlight) return;
    job.dirty = false;
    job.inFlight = true;
    try {
      await executePanelRefresh(syncKey);
    } finally {
      job.inFlight = false;
      if (job.dirty) {
        schedulePanelRefresh(syncKey, false);
      }
    }
  }, waitMs);
}

// Serialized per-user / per-channel Guard Log updater
let guardChain = Promise.resolve();
const dmChannelCache = new Map();

function enqueueGuardUpdate(meta, input) {
  guardChain = guardChain
    .then(() => updateGuardLogTarget(meta, input))
    .catch((err) => console.error("[GUARD] Error:", err?.message || err));
}

async function resolveGuardDestination(meta) {
  if (meta?.guardChannelId) {
    return { bucket: `ch:${meta.guardChannelId}`, channelId: meta.guardChannelId };
  }
  const isOwnerGuild =
    !meta ||
    meta.guildId === OWNER_GUILD_ID ||
    ADMIN_IDS.includes(meta.ownerDiscordId || "");
  if (isOwnerGuild && DEFAULT_GUARD_CHANNEL_ID) {
    return { bucket: `ch:${DEFAULT_GUARD_CHANNEL_ID}`, channelId: DEFAULT_GUARD_CHANNEL_ID };
  }
  if (meta?.ownerDiscordId) {
    let dmCh = dmChannelCache.get(meta.ownerDiscordId);
    if (!dmCh) {
      const dm = await discordRest("POST", "/users/@me/channels", {
        recipient_id: meta.ownerDiscordId,
      });
      if (dm.ok && dm.data && typeof dm.data === "object" && "id" in dm.data) {
        dmCh = String(dm.data.id);
        dmChannelCache.set(meta.ownerDiscordId, dmCh);
      }
    }
    if (dmCh) {
      return { bucket: `dm:${meta.ownerDiscordId}`, channelId: dmCh };
    }
  }
  return null;
}

async function updateGuardLogTarget(meta, { blocker, account, world }) {
  if (!BOT_TOKEN) return;
  const dest = await resolveGuardDestination(meta);
  if (!dest) return;

  const rec = store.recordGuardEvent(dest.bucket, {
    hhmm: formatWibHHMM(Date.now()),
    blocker,
    account,
    world,
  });
  if (rec.deduped) return;

  const msgPayload = buildGuardLogMessage(rec.entries);
  if (rec.messageId) {
    const edited = await discordRest(
      "PATCH",
      `/channels/${dest.channelId}/messages/${rec.messageId}`,
      msgPayload
    );
    if (edited.ok) return;
    if (edited.status !== 404) {
      console.error(`[GUARD] PATCH gagal: status=${edited.status}`);
      return;
    }
  }

  const created = await discordRest("POST", `/channels/${dest.channelId}/messages`, msgPayload);
  if (created.ok && created.data && typeof created.data === "object" && "id" in created.data) {
    store.setGuardMessageId(dest.bucket, String(created.data.id));
  }
}

async function processDiscordInteraction(it) {
  if (it.type === 1) return { type: 1 };
  if (it.type !== 2 && it.type !== 3) return { error: "Not found", status: 404 };

  if (
    !ALLOW_PUBLIC_SERVERS &&
    ALLOWED_GUILDS.length > 0 &&
    it.guild_id &&
    !ALLOWED_GUILDS.includes(it.guild_id)
  ) {
    return ephemeralReply(
      errEmbed("Server/grup Discord ini belum diizinkan untuk memakai KuyHUB Growlock Remote.")
    );
  }

  const user = it.member?.user || it.user || { id: "", username: "?" };
  const userId = user.id || "";
  const { isBotAdmin, isAnyAdmin } = isDiscordAdmin(it);

  // Component interactions
  if (it.type === 3) {
    const cid = it.data?.custom_id || "";
    const parts = cid.split(":");
    if (parts[0] !== "gl" || parts.length < 3) {
      return ephemeralReply(errEmbed("Tombol tidak dikenal."));
    }

    const kind = parts[1];
    const panelId = parts[2];
    const mapped = store.getKv(`PANEL:${panelId}`);
    const syncKey = cleanSyncKey(mapped?.syncKey);
    if (!syncKey) {
      return ephemeralReply(
        errEmbed("Panel ini belum terhubung atau sudah kedaluwarsa. Jalankan `/growlock` ulang.")
      );
    }

    const summary = store.getSummary(syncKey);
    if (summary.meta?.ownerDiscordId !== userId && !isAnyAdmin) {
      return ephemeralReply(
        errEmbed("Hanya pemilik panel ini (`Sync Key` milik sendiri) yang dapat mengontrol bot.")
      );
    }

    if (kind === "act") {
      const act = parts[3] || "";
      const labelMap = {
        harvest: "⏳ Mengirim perintah HARVEST ke Roblox...",
        plant: "⏳ Mengirim perintah PLANT ke Roblox...",
        break: "⏳ Mengirim perintah BREAK ke Roblox...",
        stop: "⏳ Menghentikan semua aktivitas bot (Harvest/Plant/Break/dll)...",
        scan: "⏳ Memindai DATA ITEM di world...",
        refresh: "⏳ Menyegarkan status, data item & daftar world dari Roblox...",
      };
      if (!(act in labelMap)) {
        return ephemeralReply(errEmbed("Aksi tombol tidak valid."));
      }

      const nextSummary = store.enqueueCommand(syncKey, {
        action: act,
        requestedBy: user.username || userId,
        pendingNote: labelMap[act],
      });
      store.markPanelEditedNow(syncKey);

      return {
        type: 7,
        data: buildPanelMessage(nextSummary),
      };
    }

    if (kind === "world") {
      const picked = normWorldName(it.data?.values?.[0]);
      if (!picked || picked === "NONE") {
        return ephemeralReply(
          errEmbed("Belum ada world di daftar. Pastikan Discord Remote aktif agar world tersinkron otomatis.")
        );
      }

      const nextSummary = store.enqueueCommand(syncKey, {
        action: "switch_world",
        payload: { world: picked },
        requestedBy: user.username || userId,
        pendingNote: `⏳ Pindah ke world \`${picked}\`...`,
      });
      store.markPanelEditedNow(syncKey);

      return {
        type: 7,
        data: buildPanelMessage(nextSummary),
      };
    }

    return ephemeralReply(errEmbed("Komponen tidak dikenal."));
  }

  // Slash command /growlock
  if (it.data?.name !== "growlock") {
    return ephemeralReply(errEmbed("Slash command tidak dikenal."));
  }

  if (!ALLOW_NON_ADMIN_GROWLUCK && !isAnyAdmin) {
    return ephemeralReply(errEmbed("Hanya Admin server yang dapat membuka panel `/growlock`."));
  }

  const opts = Object.fromEntries((it.data.options || []).map((o) => [o.name, o.value]));
  let syncKey = cleanSyncKey(opts.key);
  if (syncKey) {
    store.setKv(`USER:${userId}`, { syncKey });
  } else {
    const prevMap = store.getKv(`USER:${userId}`);
    syncKey = cleanSyncKey(prevMap?.syncKey);
  }

  if (!syncKey) {
    return ephemeralReply(
      errEmbed(
        "Belum ada **Sync Key** tersambung ke akun Discord kamu.\n\n" +
          "1. Buka **KuyHUB -> Other -> DISCORD** di Roblox\n" +
          "2. Salin **Sync Key** dan aktifkan **Discord Remote** (URL mode `AUTO`)\n" +
          "3. Jalankan `/growlock key:<SYNC_KEY>` di channel ini"
      )
    );
  }

  const prevSummary = store.getSummary(syncKey);
  if (
    prevSummary.meta?.ownerDiscordId &&
    prevSummary.meta.ownerDiscordId !== userId &&
    !isBotAdmin
  ) {
    return ephemeralReply(
      errEmbed(
        "Sync Key ini sedang terhubung dengan akun Discord lain.\n" +
          "Klik tombol **RESET** di menu **KuyHUB -> Other -> DISCORD** jika ingin membuat Sync Key baru."
      )
    );
  }

  const panelId = prevSummary.meta?.panelId || genPanelId();
  store.setKv(`PANEL:${panelId}`, { syncKey });

  const requestedWorld = normWorldName(opts.world);
  if (requestedWorld) {
    store.enqueueCommand(syncKey, {
      action: "switch_world",
      payload: { world: requestedWorld },
      requestedBy: user.username || userId,
      pendingNote: `⏳ Pindah ke world \`${requestedWorld}\`...`,
    });
  } else {
    store.enqueueCommand(syncKey, {
      action: "refresh",
      requestedBy: user.username || userId,
      pendingNote: "⏳ Meminta sinkronisasi terbaru dari Roblox...",
    });
  }

  const channelId = it.channel_id || "";
  const guardChannelId = opts.guard_channel ? String(opts.guard_channel) : undefined;
  const previewSummary = store.bindDiscordPanel({
    syncKey,
    panelId,
    guildId: it.guild_id || "",
    channelId,
    messageId: prevSummary.meta?.messageId || "",
    guardChannelId,
    ownerDiscordId: userId,
  });

  const payload = buildPanelMessage(previewSummary);
  if (channelId && BOT_TOKEN) {
    if (prevSummary.meta?.channelId === channelId && prevSummary.meta?.messageId) {
      const edited = await discordRest(
        "PATCH",
        `/channels/${channelId}/messages/${prevSummary.meta.messageId}`,
        payload
      );
      if (edited.ok) {
        store.markPanelEditedNow(syncKey);
        return {
          type: 4,
          data: {
            embeds: [
              {
                title: "✅ Panel Diperbarui",
                color: COLOR.ok,
                description: `Panel remote di <#${channelId}> sudah diperbarui otomatis pada pesan yang sama.`,
              },
            ],
            flags: 64,
          },
        };
      }
    }

    const sent = await discordRest("POST", `/channels/${channelId}/messages`, payload);
    if (sent.ok && sent.data && typeof sent.data === "object" && "id" in sent.data) {
      store.updatePanelMessageRef(syncKey, channelId, String(sent.data.id));
      store.markPanelEditedNow(syncKey);
      return {
        type: 4,
        data: {
          embeds: [
            {
              title: "✅ Panel Kontrol Growlock Aktif",
              color: COLOR.ok,
              description:
                `Panel remote kontrol sudah dipasang di <#${channelId}>.\n` +
                (guardChannelId ? `• Guard log diarahkan ke <#${guardChannelId}>.\n` : "") +
                `Terhubung lewat cloud server Render (unlimited request).`,
            },
          ],
          flags: 64,
        },
      };
    }
  }

  return {
    type: 4,
    data: { ...payload, flags: 0 },
  };
}

function sendJson(res, obj, status = 200) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("Payload too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function handleReportPayload(syncKey, body) {
  const saved = store.saveReport(syncKey, {
    state: body.state,
    scan: body.scan,
    ackId: body.ackId,
    ackOk: body.ackOk,
    ackMsg: body.ackMsg,
    noteResult: body.noteResult,
  });

  if (body.alert && (body.alert.blocker || body.alert.description)) {
    const blockerName = String(body.alert.blocker || body.alert.description || "UNKNOWN").trim();
    const accountName = String(
      body.alert.account || saved.summary.state?.playerName || "Unknown"
    ).trim();
    const worldName = String(body.alert.world || saved.summary.state?.currentWorld || "-").trim();
    enqueueGuardUpdate(saved.summary.meta, {
      blocker: blockerName,
      account: accountName,
      world: worldName,
    });
  }

  if (saved.summary.meta?.channelId && saved.summary.meta?.messageId) {
    schedulePanelRefresh(syncKey, saved.urgentRefresh);
  }

  return {
    ok: true,
    bound: Boolean(saved.summary.meta?.channelId),
  };
}

export function createAppServer() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

      if ((url.pathname === "/health" || url.pathname === "/") && req.method === "GET") {
        return sendJson(res, {
          ok: true,
          service: "kuyhub-growlock-render",
          sessions: store.sessions.size,
          uptimeSec: Math.floor(process.uptime()),
        });
      }

      if (url.pathname === "/discord" && req.method === "POST") {
        const rawBody = await readBody(req);
        if (!(await verifyDiscordSignature(req.headers, rawBody))) {
          res.writeHead(401, { "Content-Type": "text/plain" });
          res.end("invalid request signature");
          return;
        }
        const it = JSON.parse(rawBody);
        const out = await processDiscordInteraction(it);
        return sendJson(res, out, out.status || 200);
      }

      if (url.pathname === "/relay" && req.method === "POST") {
        const tok = req.headers["x-admin-token"] || "";
        if (!RELAY_TOKEN || !timingSafeEqualStr(tok, RELAY_TOKEN)) {
          return sendJson(res, { ok: false, error: "Unauthorized" }, 401);
        }
        const rawBody = await readBody(req);
        const it = JSON.parse(rawBody);
        const out = await processDiscordInteraction(it);
        return sendJson(res, out, out.status || 200);
      }

      if (url.pathname === "/roblox/poll" && req.method === "GET") {
        const p = url.searchParams;
        const syncKey = cleanSyncKey(p.get("key"));
        if (!syncKey) return sendJson(res, { ok: false, error: "Invalid sync key" }, 400);

        const result = store.pollFromRoblox({
          syncKey,
          playerName: p.get("player") || undefined,
          userId: p.get("uid") ? Number(p.get("uid")) : undefined,
          world: p.get("world") || undefined,
          status: p.get("status") || undefined,
          mode: p.get("mode") || undefined,
          gems: p.get("gems") !== null ? Number(p.get("gems")) : undefined,
          wls: p.get("wls") !== null ? Number(p.get("wls")) : undefined,
          level: p.get("level") !== null ? Number(p.get("level")) : undefined,
          ackId: p.get("ack") ? Number(p.get("ack")) : undefined,
          ackOk: p.get("ackOk") !== "0",
          ackMsg: p.get("ackMsg") || undefined,
        });

        if (result.needPanelRefresh) {
          schedulePanelRefresh(syncKey, result.urgentRefresh);
        }

        return sendJson(res, {
          ok: true,
          commands: result.commands,
          pollMs: result.fastPolling ? POLL_FAST_MS : POLL_IDLE_MS,
          bound: Boolean(result.summary.meta?.channelId),
        });
      }

      if (url.pathname === "/roblox/report" && req.method === "POST") {
        const raw = await readBody(req);
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch {
          return sendJson(res, { ok: false, error: "Invalid JSON" }, 400);
        }
        const syncKey = cleanSyncKey(
          parsed?.key || url.searchParams.get("key") || req.headers["x-sync-key"]
        );
        if (!syncKey) return sendJson(res, { ok: false, error: "Invalid sync key" }, 400);
        return sendJson(res, handleReportPayload(syncKey, parsed));
      }

      if (url.pathname === "/roblox/report_get" && req.method === "GET") {
        const syncKey = cleanSyncKey(url.searchParams.get("key"));
        if (!syncKey) return sendJson(res, { ok: false, error: "Invalid sync key" }, 400);
        const rawData = url.searchParams.get("data");
        if (!rawData) return sendJson(res, { ok: false, error: "Missing data" }, 400);
        let parsed;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          return sendJson(res, { ok: false, error: "Invalid data JSON" }, 400);
        }
        return sendJson(res, handleReportPayload(syncKey, parsed));
      }

      return sendJson(res, { ok: false, error: "Not found" }, 404);
    } catch (err) {
      console.error("[HTTP] Unhandled error:", err?.message || err);
      return sendJson(res, { ok: false, error: "Internal server error" }, 500);
    }
  });
}

async function main() {
  await store.init();
  const server = createAppServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[RENDER] kuyhub-growlock-render listening on 0.0.0.0:${PORT}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error("[FATAL]", err);
    process.exit(1);
  });
}
