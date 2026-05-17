/**
 * Motor Town Discord Webhook
 *
 * Polls a Motor Town dedicated server Web API and posts live status
 * updates + player join/leave notifications to a Discord channel
 * via a webhook.
 *
 * Requirements: Node.js >= 18 (uses native fetch)
 * Usage:
 *   1. cp config.example.json config.json
 *   2. Fill in your values in config.json
 *   3. node index.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const CONFIG_PATH = path.join(__dirname, 'config.json');

if (!fs.existsSync(CONFIG_PATH)) {
  console.error(
    'config.json not found. Copy config.example.json to config.json and fill in your values.'
  );
  process.exit(1);
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));

const {
  motorTownApiUrl,
  motorTownApiPassword,
  discordWebhookUrl,
  discordStatusWebhookUrl,
  discordEventsWebhookUrl,
  serverName = 'Motor Town Server',
  pollIntervalSeconds = 120,
  notifyPlayerJoinLeave = true,
  maxPlayersShownInList = 20,
} = config;

if (!motorTownApiUrl || !motorTownApiPassword) {
  console.error('motorTownApiUrl and motorTownApiPassword are required in config.json');
  process.exit(1);
}

// Support either a single webhook or separate status/events webhooks.
// discordStatusWebhookUrl / discordEventsWebhookUrl take precedence.
const STATUS_WEBHOOK_URL = discordStatusWebhookUrl || discordWebhookUrl;
const EVENTS_WEBHOOK_URL = discordEventsWebhookUrl || discordWebhookUrl;

if (!STATUS_WEBHOOK_URL) {
  console.error('Provide discordWebhookUrl (or discordStatusWebhookUrl + discordEventsWebhookUrl) in config.json');
  process.exit(1);
}

// Strip trailing slash
const API_BASE = motorTownApiUrl.replace(/\/$/, '');

// ---------------------------------------------------------------------------
// Discord colours
// ---------------------------------------------------------------------------

const COLOR = {
  GREEN:  0x57f287,  // online / join
  RED:    0xed4245,  // offline / leave / fire
  YELLOW: 0xfee75c,  // warning
  BLUE:   0x5865f2,  // info
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Map of unique_id -> player object from the last successful poll */
let previousPlayers = new Map();
let serverWasOnline = null;    // null = unknown (first run)
let statusMessageId = null;    // ID of the pinned status message we edit

// ---------------------------------------------------------------------------
// Motor Town API helpers
// ---------------------------------------------------------------------------

async function apiGet(endpoint) {
  const url = `${API_BASE}${endpoint}?password=${encodeURIComponent(motorTownApiPassword)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${endpoint}`);
  const body = await res.json();
  if (!body.succeeded) throw new Error(body.message || `API error on ${endpoint}`);
  return body.data;
}

async function fetchServerSnapshot() {
  const [playerCount, playerList, version, townList, fireList] = await Promise.allSettled([
    apiGet('/player/count'),
    apiGet('/player/list'),
    apiGet('/version'),
    apiGet('/town/list'),
    apiGet('/fire/list'),
  ]);

  return {
    playerCount: playerCount.status === 'fulfilled' ? playerCount.value : null,
    playerList:  playerList.status  === 'fulfilled' ? playerList.value  : null,
    version:     version.status     === 'fulfilled' ? version.value     : null,
    townList:    townList.status    === 'fulfilled' ? townList.value    : null,
    fireList:    fireList.status    === 'fulfilled' ? fireList.value    : null,
  };
}

// ---------------------------------------------------------------------------
// Player list helpers
// ---------------------------------------------------------------------------

/** Convert the object-keyed player list `{ "0": {...}, "1": {...} }` to an array */
function playerListToArray(playerList) {
  if (!playerList || typeof playerList !== 'object') return [];
  return Object.values(playerList);
}

/** Return a Map keyed by unique_id */
function playerListToMap(players) {
  return new Map(players.map((p) => [p.unique_id, p]));
}

// ---------------------------------------------------------------------------
// Embed builders
// ---------------------------------------------------------------------------

function buildStatusEmbed(snapshot, isOnline) {
  if (!isOnline) {
    return {
      title: `🔴  ${serverName}`,
      description: 'Server is **offline** or unreachable.',
      color: COLOR.RED,
      timestamp: new Date().toISOString(),
    };
  }

  const { playerCount, playerList, version, townList, fireList } = snapshot;
  const players = playerListToArray(playerList);
  const numPlayers = playerCount?.num_players ?? players.length;

  const fields = [];

  // --- Players ---
  if (players.length === 0) {
    fields.push({ name: '👥 Players', value: `0 online`, inline: true });
  } else {
    const shown = players.slice(0, maxPlayersShownInList);
    const lines = shown.map((p) => {
      const vehicle = p.vehicle ? ` · 🚗 ${p.vehicle.name}` : '';
      return `• **${escapeMarkdown(p.name)}**${vehicle}`;
    });
    if (players.length > maxPlayersShownInList) {
      lines.push(`_…and ${players.length - maxPlayersShownInList} more_`);
    }
    fields.push({
      name: `👥 Players (${numPlayers})`,
      value: lines.join('\n'),
      inline: false,
    });
  }

  // --- Fires ---
  if (fireList && fireList.num_fires > 0) {
    const fireLines = fireList.fires.map((f) => {
      const extInfo = f.extinguish_started
        ? `🚒 Being extinguished by ${f.num_extinguishing_players} player(s)`
        : f.spotted
        ? '🔥 Spotted, not yet tackled'
        : '🔥 Active';
      return `${extInfo} · ${f.num_cells} cells · ~${Math.round(f.predicted_duration_seconds)}s remaining`;
    });
    fields.push({
      name: `🔥 Active Fires (${fireList.num_fires})`,
      value: fireLines.join('\n'),
      inline: false,
    });
  }

  // --- Towns (top 3 by population bonus) ---
  if (townList?.towns?.length) {
    const sorted = [...townList.towns]
      .filter((t) => parseFloat(t.population_bonus) > 0)
      .sort((a, b) => parseFloat(b.population_bonus) - parseFloat(a.population_bonus))
      .slice(0, 3);

    if (sorted.length > 0) {
      const townLines = sorted.map(
        (t) =>
          `**${t.name}** · Pop +${t.population_bonus} · Prod +${t.production_bonus} · Pay +${t.payment_bonus}`
      );
      fields.push({
        name: '🏙️ Top Towns',
        value: townLines.join('\n'),
        inline: false,
      });
    }
  }

  const embed = {
    title: `🟢  ${serverName}`,
    color: players.length > 0 ? COLOR.GREEN : COLOR.BLUE,
    fields,
    timestamp: new Date().toISOString(),
    footer: { text: 'Last updated' },
  };

  if (version?.version) {
    embed.description = `Version \`${version.version}\``;
  }

  return embed;
}

function buildJoinEmbed(player) {
  return {
    title: '➡️  Player Joined',
    description: `**${escapeMarkdown(player.name)}** joined the server.`,
    color: COLOR.GREEN,
    timestamp: new Date().toISOString(),
  };
}

function buildLeaveEmbed(player) {
  return {
    title: '⬅️  Player Left',
    description: `**${escapeMarkdown(player.name)}** left the server.`,
    color: COLOR.RED,
    timestamp: new Date().toISOString(),
  };
}

function buildServerOnlineEmbed(version) {
  return {
    title: `✅  ${serverName} is Online`,
    description: version ? `Version \`${version.version}\`` : undefined,
    color: COLOR.GREEN,
    timestamp: new Date().toISOString(),
  };
}

function buildServerOfflineEmbed() {
  return {
    title: `❌  ${serverName} is Offline`,
    description: 'The server is no longer reachable.',
    color: COLOR.RED,
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Discord webhook helpers
// ---------------------------------------------------------------------------

/** Parse base URL from a webhook URL: https://discord.com/api/webhooks/{id}/{token} */
function webhookBase(url) {
  const match = url.match(/(https:\/\/discord\.com\/api\/webhooks\/\d+\/[^/?#]+)/);
  if (!match) throw new Error(`Could not parse Discord webhook URL: ${url}`);
  return match[1];
}

const STATUS_BASE = webhookBase(STATUS_WEBHOOK_URL);
const EVENTS_BASE = webhookBase(EVENTS_WEBHOOK_URL);

async function sendEmbedTo(base, embed) {
  const res = await fetch(`${base}?wait=true`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [embed] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Discord POST failed: ${res.status} ${text}`);
  }
  return res.json();
}

async function editStatusEmbed(messageId, embed) {
  const res = await fetch(`${STATUS_BASE}/messages/${messageId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [embed] }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Discord PATCH failed: ${res.status} ${text}`);
  }
  return res.json();
}

// ---------------------------------------------------------------------------
// Utility
// ---------------------------------------------------------------------------

function escapeMarkdown(str) {
  return String(str).replace(/([_*~`|\\<>[\]()#!])/g, '\\$1');
}

// ---------------------------------------------------------------------------
// Main poll loop
// ---------------------------------------------------------------------------

async function poll() {
  let snapshot;
  let isOnline = false;

  try {
    snapshot = await fetchServerSnapshot();
    // Consider the server online if we got at least a player count back
    isOnline = snapshot.playerCount !== null || snapshot.version !== null;
  } catch (err) {
    console.error(`[${now()}] Failed to reach server:`, err.message);
    isOnline = false;
  }

  // ----- Server came online / went offline -----
  if (serverWasOnline !== null && serverWasOnline !== isOnline) {
    const notifEmbed = isOnline
      ? buildServerOnlineEmbed(snapshot?.version)
      : buildServerOfflineEmbed();
    await sendEmbedTo(EVENTS_BASE, notifEmbed).catch((e) =>
      console.error(`[${now()}] Failed to send online/offline notification:`, e.message)
    );
    // Invalidate status message when server goes offline so a fresh one is created on recovery
    if (!isOnline) statusMessageId = null;
  }
  serverWasOnline = isOnline;

  // ----- Player join / leave notifications (events channel) -----
  if (notifyPlayerJoinLeave && isOnline) {
    const currentPlayers = playerListToMap(playerListToArray(snapshot.playerList));

    for (const [id, player] of currentPlayers) {
      if (!previousPlayers.has(id)) {
        console.log(`[${now()}] Player joined: ${player.name}`);
        await sendEmbedTo(EVENTS_BASE, buildJoinEmbed(player)).catch((e) =>
          console.error(`[${now()}] Failed to send join notification:`, e.message)
        );
      }
    }

    for (const [id, player] of previousPlayers) {
      if (!currentPlayers.has(id)) {
        console.log(`[${now()}] Player left: ${player.name}`);
        await sendEmbedTo(EVENTS_BASE, buildLeaveEmbed(player)).catch((e) =>
          console.error(`[${now()}] Failed to send leave notification:`, e.message)
        );
      }
    }

    previousPlayers = currentPlayers;
  }

  // ----- Status embed (status channel — always edited in place) -----
  const statusEmbed = buildStatusEmbed(snapshot, isOnline);

  if (statusMessageId) {
    await editStatusEmbed(statusMessageId, statusEmbed).catch(async (e) => {
      console.warn(`[${now()}] Could not edit status message (${e.message}), creating a new one.`);
      statusMessageId = null;
      const msg = await sendEmbedTo(STATUS_BASE, statusEmbed).catch((e2) =>
        console.error(`[${now()}] Failed to send status embed:`, e2.message)
      );
      if (msg?.id) statusMessageId = msg.id;
    });
  } else {
    const msg = await sendEmbedTo(STATUS_BASE, statusEmbed).catch((e) => {
      console.error(`[${now()}] Failed to send status embed:`, e.message);
      return null;
    });
    if (msg?.id) statusMessageId = msg.id;
  }

  console.log(`[${now()}] Poll complete — online=${isOnline}, players=${snapshot?.playerCount?.num_players ?? '?'}, statusMsgId=${statusMessageId ?? 'none'}`);
}

function now() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

(async () => {
  console.log(`Motor Town Discord Webhook starting`);
  console.log(`  Server   : ${API_BASE}`);
  console.log(`  Interval : ${pollIntervalSeconds}s`);
  console.log(`  Status   → ${STATUS_BASE === EVENTS_BASE ? 'same channel' : 'dedicated channel'}`);
  console.log(`  Events   → ${STATUS_BASE === EVENTS_BASE ? 'same channel' : 'dedicated channel'}`);
  console.log(`  Join/leave notifications: ${notifyPlayerJoinLeave}`);

  // Run immediately, then on interval
  await poll();
  setInterval(poll, pollIntervalSeconds * 1000);
})();
