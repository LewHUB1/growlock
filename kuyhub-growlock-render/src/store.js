import fs from "node:fs";
import path from "node:path";

export class GrowlockMemoryStore {
  constructor(options = {}) {
    this.dataDir = options.dataDir || path.resolve("data");
    this.localFile = path.join(this.dataDir, "state.json");
    this.premiumOrigin = (options.premiumOrigin || "").trim().replace(/\/+$/, "");
    this.relayToken = (options.relayToken || "").trim();
    this.panelEditDebounceMs = Math.max(2000, Number(options.panelEditDebounceMs || 5000));

    this.kv = new Map();
    this.sessions = new Map();
    this.cmdSeq = 1;
    this.backupTimer = null;
    this.backupDirty = false;
  }

  ensureSess(syncKey) {
    let sess = this.sessions.get(syncKey);
    if (!sess) {
      sess = {
        meta: null,
        state: null,
        scan: null,
        commands: [],
        lastSeenAt: 0,
        lastPanelEditAt: 0,
      };
      this.sessions.set(syncKey, sess);
    }
    return sess;
  }

  exportDurableSnapshot() {
    const kvObj = {};
    for (const [k, v] of this.kv.entries()) {
      kvObj[k] = v;
    }
    const metas = {};
    for (const [syncKey, sess] of this.sessions.entries()) {
      if (sess.meta) {
        metas[syncKey] = {
          meta: sess.meta,
          lastPanelEditAt: sess.lastPanelEditAt || 0,
          playerName: sess.state?.playerName || "",
          currentWorld: sess.state?.currentWorld || "",
        };
      }
    }
    return { v: 1, kv: kvObj, metas, savedAt: Date.now() };
  }

  importDurableSnapshot(snap) {
    if (!snap || typeof snap !== "object") return;
    if (snap.kv && typeof snap.kv === "object") {
      for (const [k, v] of Object.entries(snap.kv)) {
        this.kv.set(k, v);
      }
    }
    if (snap.metas && typeof snap.metas === "object") {
      for (const [syncKey, entry] of Object.entries(snap.metas)) {
        if (!entry || !entry.meta) continue;
        const sess = this.ensureSess(syncKey);
        sess.meta = entry.meta;
        sess.lastPanelEditAt = Number(entry.lastPanelEditAt || 0);
        if (!sess.state && (entry.playerName || entry.currentWorld)) {
          sess.state = {
            playerName: entry.playerName || "Unknown",
            userId: 0,
            currentWorld: entry.currentWorld || "",
            status: "Disconnect",
            activeMode: "Idle",
            phMode: "PLANT",
            breakMode: "PLACE_BREAK",
            gems: 0,
            wls: 0,
            level: 0,
            ownedWorlds: [],
            recentWorlds: entry.currentWorld ? [entry.currentWorld] : [],
            customWorlds: [],
            playerGuard: false,
            autoRejoin: false,
            updatedAt: 0,
          };
        }
      }
    }
  }

  async init() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      if (fs.existsSync(this.localFile)) {
        const parsed = JSON.parse(fs.readFileSync(this.localFile, "utf8"));
        this.importDurableSnapshot(parsed);
      }
    } catch (err) {
      console.warn("[STORE] Local restore skipped:", err?.message || err);
    }

    if (this.premiumOrigin && this.relayToken) {
      try {
        const res = await fetch(`${this.premiumOrigin}/admin/remote-state`, {
          method: "GET",
          headers: { "x-admin-token": this.relayToken },
        });
        if (res.ok) {
          const data = await res.json();
          if (data?.ok && data.backup) {
            this.importDurableSnapshot(data.backup);
            console.log(
              `[STORE] Restored ${this.sessions.size} session(s) & ${this.kv.size} kv key(s) from remote KV backup.`
            );
          }
        }
      } catch (err) {
        console.warn("[STORE] Remote backup restore failed:", err?.message || err);
      }
    }
  }

  scheduleDurableBackup() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      fs.writeFileSync(this.localFile, JSON.stringify(this.exportDurableSnapshot()));
    } catch {}

    if (!this.premiumOrigin || !this.relayToken) return;
    this.backupDirty = true;
    if (this.backupTimer) return;

    this.backupTimer = setTimeout(async () => {
      this.backupTimer = null;
      if (!this.backupDirty) return;
      this.backupDirty = false;
      try {
        await fetch(`${this.premiumOrigin}/admin/remote-state`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-admin-token": this.relayToken,
          },
          body: JSON.stringify(this.exportDurableSnapshot()),
        });
      } catch (err) {
        console.warn("[STORE] Remote backup save failed:", err?.message || err);
      }
    }, 2500);
  }

  getKv(key) {
    return this.kv.get(key) ?? null;
  }

  setKv(key, val) {
    this.kv.set(key, val);
    this.scheduleDurableBackup();
  }

  getSummary(syncKey) {
    const sess = this.ensureSess(syncKey);
    return {
      meta: sess.meta,
      state: sess.state,
      scan: sess.scan,
      lastSeenAt: sess.lastSeenAt,
      pendingCount: sess.commands.length,
    };
  }

  bindDiscordPanel(input) {
    const now = Date.now();
    const sess = this.ensureSess(input.syncKey);
    const prev = sess.meta;
    const sameChannel = prev?.channelId === input.channelId;
    sess.meta = {
      syncKey: input.syncKey,
      panelId: input.panelId,
      guildId: input.guildId,
      channelId: input.channelId,
      messageId: sameChannel ? input.messageId || prev?.messageId || "" : "",
      guardChannelId:
        input.guardChannelId !== undefined
          ? input.guardChannelId
          : prev?.guardChannelId || "",
      ownerDiscordId: input.ownerDiscordId,
      fastUntil: now + 22_000,
      pendingNote: prev?.pendingNote || "",
      pendingUntil: prev?.pendingUntil || 0,
      lastResult: prev?.lastResult || "Panel terhubung ke server Render.",
      lastResultAt: now,
      updatedAt: now,
    };
    this.scheduleDurableBackup();
    return this.getSummary(input.syncKey);
  }

  updatePanelMessageRef(syncKey, channelId, messageId) {
    const sess = this.ensureSess(syncKey);
    if (!sess.meta) return;
    sess.meta = {
      ...sess.meta,
      channelId,
      messageId,
      updatedAt: Date.now(),
    };
    this.scheduleDurableBackup();
  }

  markPanelEditedNow(syncKey) {
    const sess = this.ensureSess(syncKey);
    sess.lastPanelEditAt = Date.now();
  }

  enqueueCommand(syncKey, input) {
    const now = Date.now();
    const sess = this.ensureSess(syncKey);
    const payloadStr = JSON.stringify(input.payload || {});

    if (input.action === "switch_world") {
      sess.commands = sess.commands.filter((c) => c.action !== "switch_world");
    } else if (input.action === "stop") {
      sess.commands = sess.commands.filter(
        (c) => !["harvest", "plant", "break", "switch_world"].includes(c.action)
      );
    }

    const dup = sess.commands.some(
      (c) =>
        c.action === input.action &&
        JSON.stringify(c.payload || {}) === payloadStr &&
        c.createdAt > now - 2500
    );
    if (!dup) {
      sess.commands.push({
        id: this.cmdSeq++,
        action: input.action,
        payload: input.payload || {},
        requestedBy: input.requestedBy,
        createdAt: now,
      });
    }

    if (sess.meta) {
      sess.meta = {
        ...sess.meta,
        fastUntil: now + 22_000,
        pendingNote: input.pendingNote,
        pendingUntil: now + 15_000,
        updatedAt: now,
      };
    }

    return this.getSummary(syncKey);
  }

  pollFromRoblox(input) {
    const now = Date.now();
    const sess = this.ensureSess(input.syncKey);
    let needPanelRefresh = false;
    let urgentRefresh = false;
    let stateChanged = false;

    const ackId = Number(input.ackId || 0);
    if (ackId > 0) {
      sess.commands = sess.commands.filter((c) => c.id > ackId);
      if (sess.meta) {
        const prefix = input.ackOk === false ? "⚠️" : "✅";
        const msg = (input.ackMsg || "Perintah dijalankan").trim();
        sess.meta = {
          ...sess.meta,
          pendingNote: "",
          pendingUntil: 0,
          lastResult: `${prefix} ${msg}`,
          lastResultAt: now,
          updatedAt: now,
        };
        needPanelRefresh = true;
        urgentRefresh = true;
      }
    }

    const prevState = sess.state;
    const prevWasOffline = sess.lastSeenAt === 0 || now - sess.lastSeenAt > 28_000;
    const curWorld = (input.world || prevState?.currentWorld || "").trim().toUpperCase();
    const curMode = (input.mode || prevState?.activeMode || "Idle").trim();
    const curStatus = (input.status || prevState?.status || "Idle").trim();

    if (
      !prevState ||
      prevState.currentWorld !== curWorld ||
      prevState.activeMode !== curMode ||
      prevState.status !== curStatus ||
      (input.playerName && prevState.playerName !== input.playerName)
    ) {
      stateChanged = true;
      if (prevState && (prevState.currentWorld !== curWorld || prevState.activeMode !== curMode)) {
        needPanelRefresh = true;
        urgentRefresh = true;
      }
    }

    if (prevWasOffline && sess.meta?.channelId && sess.meta?.messageId) {
      needPanelRefresh = true;
      urgentRefresh = true;
    }

    if (
      sess.meta?.channelId &&
      sess.meta?.messageId &&
      now - sess.lastPanelEditAt >= this.panelEditDebounceMs &&
      (stateChanged || prevState?.gems !== input.gems)
    ) {
      needPanelRefresh = true;
    }

    if (!sess.state) {
      sess.state = {
        playerName: input.playerName || "Unknown",
        userId: Number(input.userId || 0),
        currentWorld: curWorld,
        status: curStatus,
        activeMode: curMode,
        phMode: "PLANT",
        breakMode: "PLACE_BREAK",
        gems: Number(input.gems || 0),
        wls: Number(input.wls || 0),
        level: Number(input.level || 0),
        ownedWorlds: [],
        recentWorlds: curWorld ? [curWorld] : [],
        customWorlds: [],
        playerGuard: false,
        autoRejoin: false,
        updatedAt: now,
      };
    } else {
      sess.state = {
        ...sess.state,
        playerName: input.playerName || sess.state.playerName,
        userId: Number(input.userId || sess.state.userId || 0),
        currentWorld: curWorld,
        status: curStatus,
        activeMode: curMode,
        gems: input.gems !== undefined ? Number(input.gems) : sess.state.gems,
        wls: input.wls !== undefined ? Number(input.wls) : sess.state.wls,
        level: input.level !== undefined ? Number(input.level) : sess.state.level,
        updatedAt: now,
      };
    }

    sess.commands = sess.commands.filter((c) => c.createdAt >= now - 120_000);
    sess.lastSeenAt = now;

    const fastPolling =
      sess.commands.length > 0 || (sess.meta ? now < sess.meta.fastUntil : false);

    return {
      commands: sess.commands.slice(0, 5),
      fastPolling,
      needPanelRefresh: needPanelRefresh && Boolean(sess.meta?.messageId),
      urgentRefresh,
      summary: this.getSummary(input.syncKey),
    };
  }

  saveReport(syncKey, input) {
    const now = Date.now();
    const sess = this.ensureSess(syncKey);

    const ackId = Number(input.ackId || 0);
    if (ackId > 0) {
      sess.commands = sess.commands.filter((c) => c.id > ackId);
    }

    if (input.state) {
      const prev = sess.state;
      sess.state = {
        playerName: input.state.playerName || prev?.playerName || "Unknown",
        userId: Number(input.state.userId ?? prev?.userId ?? 0),
        currentWorld: String(
          input.state.currentWorld ?? prev?.currentWorld ?? ""
        ).toUpperCase(),
        status: String(input.state.status ?? prev?.status ?? "Idle"),
        activeMode: String(input.state.activeMode ?? prev?.activeMode ?? "Idle"),
        phMode: String(input.state.phMode ?? prev?.phMode ?? "PLANT"),
        breakMode: String(input.state.breakMode ?? prev?.breakMode ?? "PLACE_BREAK"),
        gems: Number(input.state.gems ?? prev?.gems ?? 0),
        wls: Number(input.state.wls ?? prev?.wls ?? 0),
        level: Number(input.state.level ?? prev?.level ?? 0),
        ownedWorlds: Array.isArray(input.state.ownedWorlds)
          ? input.state.ownedWorlds
          : prev?.ownedWorlds || [],
        recentWorlds: Array.isArray(input.state.recentWorlds)
          ? input.state.recentWorlds
          : prev?.recentWorlds || [],
        customWorlds: Array.isArray(input.state.customWorlds)
          ? input.state.customWorlds
          : prev?.customWorlds || [],
        playerGuard: Boolean(input.state.playerGuard ?? prev?.playerGuard ?? false),
        autoRejoin: Boolean(input.state.autoRejoin ?? prev?.autoRejoin ?? false),
        lastAlert: input.state.lastAlert ?? prev?.lastAlert,
        updatedAt: now,
      };
    }

    if (input.scan) {
      sess.scan = {
        ...input.scan,
        scannedAt: now,
      };
    }

    if (sess.meta && (ackId > 0 || input.noteResult)) {
      const prefix = input.ackOk === false ? "⚠️" : "✅";
      const text = input.noteResult || input.ackMsg || "Data diperbarui";
      sess.meta = {
        ...sess.meta,
        pendingNote: "",
        pendingUntil: 0,
        lastResult: `${prefix} ${text}`,
        lastResultAt: now,
        updatedAt: now,
      };
    }

    sess.lastSeenAt = now;
    return {
      summary: this.getSummary(syncKey),
      urgentRefresh: ackId > 0 || Boolean(input.noteResult),
    };
  }

  recordGuardEvent(bucketKey, input) {
    const now = Date.now();
    const key = `GUARD_LOG:${bucketKey}`;
    let stored = this.getKv(key) || { messageId: "", entries: [] };
    if (!Array.isArray(stored.entries)) stored.entries = [];

    const last = stored.entries[stored.entries.length - 1];
    if (
      last &&
      last.blocker === input.blocker &&
      last.account === input.account &&
      now - last.at < 8_000
    ) {
      return { messageId: stored.messageId || "", entries: stored.entries, deduped: true };
    }

    stored.entries.push({
      hhmm: input.hhmm,
      blocker: input.blocker,
      account: input.account,
      world: input.world,
      at: now,
    });
    if (stored.entries.length > 25) {
      stored.entries = stored.entries.slice(-25);
    }
    this.setKv(key, stored);
    return { messageId: stored.messageId || "", entries: stored.entries, deduped: false };
  }

  setGuardMessageId(bucketKey, messageId) {
    const key = `GUARD_LOG:${bucketKey}`;
    const stored = this.getKv(key) || { messageId: "", entries: [] };
    stored.messageId = messageId;
    this.setKv(key, stored);
  }
}
