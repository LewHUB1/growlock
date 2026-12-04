export const COLOR = {
  err: 0xef4444,
  ok: 0x22c55e,
};

export function errEmbed(msg) {
  return {
    title: "❌ Gagal",
    description: msg,
    color: COLOR.err,
  };
}

export function ephemeralReply(embed) {
  return {
    type: 4,
    data: {
      embeds: [embed],
      flags: 64,
    },
  };
}

const fmtNum = (n) => Math.floor(Number(n || 0)).toLocaleString("en-US");

function fmtDur(sec) {
  if (sec === undefined || sec === null) return "Tumbuh";
  const s = Math.max(0, Math.floor(sec));
  if (s <= 0) return "Siap";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const remS = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${remS}s`;
  return `${remS}s`;
}

export function formatWibHHMM(ms) {
  const d = new Date(ms + 7 * 3600 * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function clipQuotedLines(lines, emptyLine, maxChars) {
  if (!lines.length) return `> ${emptyLine}`;
  const out = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const qLine = `> ${lines[i]}`;
    const addLen = qLine.length + (out.length > 0 ? 1 : 0);
    if (used + addLen > maxChars - 35) {
      const rem = lines.length - i;
      out.push(`> • ...dan ${rem} item lainnya`);
      break;
    }
    out.push(qLine);
    used += addLen;
  }
  return out.join("\n");
}

function buildWorldOptions(state) {
  const cur = (state?.currentWorld || "").trim().toUpperCase();
  const seen = new Set();
  const options = [];

  const pushWorld = (raw, tag) => {
    const w = String(raw || "")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .slice(0, 24);
    if (!w || seen.has(w) || options.length >= 25) return;
    seen.add(w);
    const isCur = cur !== "" && w === cur;
    const prefix = isCur ? "📍" : tag === "owned" ? "👑" : tag === "custom" ? "⭐" : "🕒";
    const descBase =
      tag === "owned"
        ? "World milik kamu (Owned)"
        : tag === "custom"
        ? "World favorit tersimpan"
        : "Terakhir dikunjungi (Recent)";
    options.push({
      label: `${prefix} ${w}`.slice(0, 100),
      value: w,
      description: (isCur ? `World aktif sekarang • ${descBase}` : descBase).slice(0, 100),
    });
  };

  for (const w of state?.ownedWorlds || []) pushWorld(w, "owned");
  for (const w of state?.customWorlds || []) pushWorld(w, "custom");
  for (const w of state?.recentWorlds || []) pushWorld(w, "recent");
  if (cur) pushWorld(cur, "recent");

  if (!options.length) {
    options.push({
      label: "Belum ada daftar world (menunggu sinkron otomatis)",
      value: "__NONE__",
      description: "Aktifkan Discord Remote di KuyHUB (sinkron realtime)",
    });
  }
  return options;
}

function buildStatusTextBlock(summary) {
  const { meta, state, lastSeenAt, pendingCount } = summary;
  const now = Date.now();
  const isOnline = lastSeenAt > 0 && now - lastSeenAt <= 28_000;
  const pendingActive = meta && meta.pendingUntil > now ? meta.pendingNote : "";

  const ownedList = state?.ownedWorlds || [];
  const ownedSummary = ownedList.length
    ? `${ownedList.slice(0, 8).join(", ")}${ownedList.length > 8 ? ` (+${ownedList.length - 8})` : ""}`
    : "-";

  const activeMode = state?.activeMode || "Idle";
  const detailStatus = state?.status || (isOnline ? "Idle" : "Disconnect");
  const aktivitasText =
    activeMode.toLowerCase() === detailStatus.toLowerCase()
      ? activeMode
      : `${activeMode} (${detailStatus})`;

  const statusConn = isOnline
    ? `Connect (Online • <t:${Math.floor(lastSeenAt / 1000)}:R>)`
    : lastSeenAt > 0
    ? `Disconnect (terakhir <t:${Math.floor(lastSeenAt / 1000)}:R>)`
    : "Menunggu Koneksi KuyHUB";

  let lastAct = "Siap menerima perintah";
  if (pendingActive) {
    lastAct = pendingCount > 0 ? `${pendingActive} (antrean: ${pendingCount})` : pendingActive;
  } else if (pendingCount > 0) {
    lastAct = `Menunggu Roblox mengambil perintah (antrean: ${pendingCount})`;
  } else if (meta?.lastResult) {
    lastAct = `${meta.lastResult}${meta.lastResultAt ? ` (<t:${Math.floor(meta.lastResultAt / 1000)}:R>)` : ""}`;
  }

  return [
    "```",
    "STATUS AKUN / STATUS BOT",
    "```",
    `> Account : ${state?.playerName || "-"}`,
    `> World : ${state?.currentWorld || "-"}  |  Owned (${ownedList.length}) : ${ownedSummary}`,
    `> Status : ${statusConn}`,
    `> Aktivitas : ${aktivitasText}`,
    `> Gems : ${state ? fmtNum(state.gems) : "-"}  |  WL : ${state ? fmtNum(state.wls) : "-"}  |  Level : ${state ? state.level || 0 : "-"}`,
    `> Guard : ${state?.playerGuard ? "ON" : "OFF"}  |  Rejoin : ${state?.autoRejoin ? "ON" : "OFF"}`,
    `> Update : ${lastAct}`,
  ].join("\n");
}

function buildDataItemTextBlock(scan, curWorld, maxBudget) {
  const header = "```\nDATA ITEM\n```";
  if (!scan) {
    return `${header}\n> Belum ada data scan world. Tekan **DATA ITEM** / **REFRESH** atau tunggu sinkron otomatis.`;
  }

  const scanSec = Math.floor(scan.scannedAt / 1000);
  const staleNote =
    curWorld && scan.worldName && curWorld.toUpperCase() !== scan.worldName.toUpperCase()
      ? `\n> ⚠️ Data milik world ${scan.worldName} (sekarang ${curWorld})`
      : "";

  const dropItems = (scan.drops || []).map(
    (it) => `• ${it.name} (x${fmtNum(it.qty)} • ${it.piles} tumpuk)`
  );
  const readyItems = (scan.readyTrees || []).map(
    (tr) => `• ${tr.name} (x${fmtNum(tr.count)})`
  );
  const growItems = (scan.growingTrees || []).map((tr) => {
    const a = fmtDur(tr.minRem);
    const b = fmtDur(tr.maxRem ?? tr.minRem);
    const t = a === b ? a : `${a}-${b}`;
    return `• ${tr.name} (x${fmtNum(tr.count)} • ${t})`;
  });

  const summaryLine = `> World : ${scan.worldName || curWorld || "?"}  |  Drop : ${fmtNum(scan.totalDropQty)}  |  Ready : ${fmtNum(scan.totalReady)}  |  Unready : ${fmtNum(scan.totalGrowing)} (<t:${scanSec}:R>)${staleNote}`;
  const secBudget = Math.max(180, Math.floor((maxBudget - header.length - summaryLine.length - 120) / 3));

  return [
    header,
    summaryLine,
    ">",
    `> ITEM DROPPED (${scan.drops?.length || 0}) :`,
    clipQuotedLines(dropItems, "• Tidak ada item drop", secBudget),
    ">",
    `> POHON READY (${scan.readyTrees?.length || 0}) :`,
    clipQuotedLines(readyItems, "• Tidak ada pohon ready", secBudget),
    ">",
    `> POHON UNREADY (${scan.growingTrees?.length || 0}) :`,
    clipQuotedLines(growItems, "• Tidak ada pohon unready", secBudget),
  ].join("\n");
}

export function buildPanelMessage(summary) {
  const { meta, state, scan } = summary;
  const panelId = meta?.panelId || "unlinked";
  const ownedList = state?.ownedWorlds || [];
  const recentList = state?.recentWorlds || [];

  const statusBlock = buildStatusTextBlock(summary);
  const remaining = Math.max(400, 1950 - statusBlock.length - 4);
  const dataBlock = buildDataItemTextBlock(scan, state?.currentWorld || "", remaining);
  const content = `${statusBlock}\n\n${dataBlock}`.slice(0, 1990);

  const row1 = {
    type: 1,
    components: [
      { type: 2, style: 3, label: "🧺 HARVEST", custom_id: `gl:act:${panelId}:harvest` },
      { type: 2, style: 1, label: "🌱 PLANT", custom_id: `gl:act:${panelId}:plant` },
      { type: 2, style: 1, label: "⛏️ BREAK", custom_id: `gl:act:${panelId}:break` },
      { type: 2, style: 4, label: "🛑 STOP", custom_id: `gl:act:${panelId}:stop` },
    ],
  };

  const row2 = {
    type: 1,
    components: [
      { type: 2, style: 2, label: "📦 DATA ITEM", custom_id: `gl:act:${panelId}:scan` },
      { type: 2, style: 2, label: "🔄 REFRESH", custom_id: `gl:act:${panelId}:refresh` },
    ],
  };

  const row3 = {
    type: 1,
    components: [
      {
        type: 3,
        custom_id: `gl:world:${panelId}`,
        placeholder: `🌍 PINDAH WORLD (${ownedList.length} owned · ${recentList.length} recent)...`,
        min_values: 1,
        max_values: 1,
        options: buildWorldOptions(state),
      },
    ],
  };

  return {
    content,
    embeds: [],
    components: [row1, row2, row3],
  };
}

export function buildGuardLogMessage(entries) {
  const header = ["```", "LOGS PLAYER JOIN WORLD", "```"].join("\n");
  if (!entries.length) {
    return {
      content: `${header}\n> Belum ada aktivitas player join world.`,
      embeds: [],
    };
  }

  const lines = [];
  let totalLen = header.length + 2;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    const line = `> ${e.hhmm} - ${e.blocker} - JOIN WORLD ( ${e.account} )`;
    if (totalLen + line.length + 1 > 1950) break;
    lines.unshift(line);
    totalLen += line.length + 1;
  }

  return {
    content: `${header}\n${lines.join("\n")}`,
    embeds: [],
  };
}
