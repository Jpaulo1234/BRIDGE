/**
 * Isolated WebSocket <-> TCP Bridge for Minecraft Web
 * Translates simple JSON events over WebSocket to/from a Paper server
 * (online-mode=false) running GeyserMC + Floodgate (and optional ViaVersion).
 */

import { createRequire } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';
import mc from 'minecraft-protocol';
import {
  blockNumToJavaName,
  javaNameToBlockNum,
  normalizeDimension,
  normalizeJavaBlockName,
} from './blockMap.js';

const require = createRequire(import.meta.url);

// ---------- Configuration ----------

function parsePort(raw, fallback) {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

const WS_HOST = (process.env.WS_HOST || '127.0.0.1').trim();
const WS_PORT = parsePort(process.env.WS_PORT, 8080);
const MC_HOST = (process.env.MC_HOST || '127.0.0.1').trim();
const MC_PORT = parsePort(process.env.MC_PORT, 25565);
const MC_VERSION = process.env.MC_VERSION ? process.env.MC_VERSION.trim() : undefined;
const MAX_WS_CLIENTS = Math.max(1, Math.min(256, parsePort(process.env.MAX_WS_CLIENTS, 32)));
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_MULTI_BLOCK_EVENTS = 512;

const ALLOWED_ORIGINS = process.env.WS_ALLOWED_ORIGINS
  ? new Set(
      process.env.WS_ALLOWED_ORIGINS.split(',')
        .map((o) => o.trim().toLowerCase())
        .filter(Boolean)
    )
  : null;

// ---------- Validation & Sanitization ----------

const USERNAME_RE = /^[A-Za-z0-9_]{3,16}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_WORLD_COORD = 30_000_000;
const MIN_WORLD_Y = -64;
const MAX_WORLD_Y = 320;
const MAX_CHAT_LEN = 256;

function safeJsonParse(rawText) {
  const parsed = JSON.parse(rawText, (key, value) => {
    if (DANGEROUS_KEYS.has(key)) return undefined;
    return value;
  });
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function sanitizeCoord(x, y, z) {
  if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) return null;
  if (Math.abs(x) > MAX_WORLD_COORD || Math.abs(z) > MAX_WORLD_COORD) return null;
  if (y < MIN_WORLD_Y || y > MAX_WORLD_Y) return null;
  return { x, y, z };
}

function sanitizeBlockCoord(x, y, z) {
  const c = sanitizeCoord(x, y, z);
  if (!c) return null;
  return {
    x: Math.floor(c.x),
    y: Math.floor(c.y),
    z: Math.floor(c.z),
  };
}

function sanitizeAngle(v, fallback = 0) {
  if (!isFiniteNumber(v)) return fallback;
  let deg = v % 360;
  if (deg > 180) deg -= 360;
  if (deg < -180) deg += 360;
  return deg;
}

function sanitizeChat(text) {
  if (typeof text !== 'string') return '';
  // Strip ASCII control characters and trim to Mojang's chat length limit.
  const cleaned = text.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return cleaned.slice(0, MAX_CHAT_LEN);
}

function sanitizeFace(face) {
  if (typeof face !== 'number' || !Number.isInteger(face) || face < 0 || face > 5) {
    return 1; // Top face (+Y)
  }
  return face;
}

function isBedrockUsername(name) {
  return typeof name === 'string' && name.startsWith('.');
}

function extractChatText(raw, depth = 0) {
  if (depth > 8 || raw == null) return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return extractChatText(safeJsonParse(trimmed), depth + 1);
      } catch {
        return trimmed.slice(0, MAX_CHAT_LEN);
      }
    }
    return raw.slice(0, MAX_CHAT_LEN);
  }
  if (Array.isArray(raw)) {
    return raw
      .map((part) => extractChatText(part, depth + 1))
      .join('')
      .slice(0, MAX_CHAT_LEN);
  }
  if (typeof raw === 'object') {
    let out = typeof raw.text === 'string' ? raw.text : '';
    if (typeof raw.translate === 'string' && Array.isArray(raw.with)) {
      const args = raw.with.map((w) => extractChatText(w, depth + 1)).filter(Boolean);
      out += args.length > 0 ? `${raw.translate}: ${args.join(', ')}` : raw.translate;
    } else if (typeof raw.translate === 'string' && !out) {
      out = raw.translate;
    }
    if (Array.isArray(raw.extra)) {
      out += raw.extra.map((e) => extractChatText(e, depth + 1)).join('');
    }
    return out.slice(0, MAX_CHAT_LEN);
  }
  return '';
}

function createRateLimiter(maxPerWindow, windowMs = 1000) {
  let count = 0;
  let windowStart = Date.now();
  return () => {
    const now = Date.now();
    if (now - windowStart >= windowMs) {
      windowStart = now;
      count = 0;
    }
    if (count >= maxPerWindow) return false;
    count += 1;
    return true;
  };
}

let cachedMcDataByVersion = new Map();
function getMcData(version) {
  if (!version) return null;
  if (cachedMcDataByVersion.has(version)) return cachedMcDataByVersion.get(version);
  try {
    const mcDataFactory = require('minecraft-data');
    const data = mcDataFactory(version);
    cachedMcDataByVersion.set(version, data || null);
    return data || null;
  } catch {
    cachedMcDataByVersion.set(version, null);
    return null;
  }
}

function resolveBlockFromStateId(mcData, stateId) {
  if (!mcData || typeof stateId !== 'number' || !Number.isInteger(stateId)) {
    return { block: null, blockNum: null, stateId: typeof stateId === 'number' ? stateId : undefined };
  }
  try {
    const blockEntry = mcData.blocksByStateId?.[stateId];
    if (!blockEntry?.name) return { block: null, blockNum: null, stateId };
    const clean = normalizeJavaBlockName(blockEntry.name);
    const block = clean ? `minecraft:${clean}` : null;
    const blockNum = clean ? javaNameToBlockNum(clean) : null;
    return { block, blockNum, stateId };
  } catch {
    return { block: null, blockNum: null, stateId };
  }
}

function safeWrite(mcClient, packetName, payload) {
  if (!mcClient || mcClient.ended) return false;
  try {
    mcClient.write(packetName, payload);
    return true;
  } catch {
    return false;
  }
}

function sendJson(ws, message) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(message));
  } catch {
    // Ignore send errors on closing sockets.
  }
}

function sendError(ws, code, message) {
  sendJson(ws, { type: 'error', code, message });
}

// ---------- Connection Handler ----------

function handleWsConnection(ws) {
  let mcClient = null;
  let mcData = null;
  let closed = false;
  let loggedIn = false;
  let localUsername = '';
  let selfEntityId = null;
  let currentDim = 'overworld';
  let currentPos = { x: 0, y: 64, z: 0, yaw: 0, pitch: 0, onGround: true };
  let blockSequence = 0;

  /** @type {Map<string, { uuid: string, username: string, entityId: number | null, x: number, y: number, z: number, yaw: number, pitch: number, isBedrock: boolean }>} */
  const playersByUuid = new Map();
  /** @type {Map<number, string>} */
  const entityIdToUuid = new Map();

  const allowChat = createRateLimiter(10, 1000);
  const allowBlock = createRateLimiter(40, 1000);
  const allowMove = createRateLimiter(40, 1000);

  sendJson(ws, {
    type: 'welcome',
    protocol: 'mcwe-bridge-v1',
    mcHost: MC_HOST,
    mcPort: MC_PORT,
    mcVersion: MC_VERSION || 'auto',
  });

  function cleanupMcClient() {
    if (!mcClient) return;
    const client = mcClient;
    mcClient = null;
    loggedIn = false;
    try {
      client.removeAllListeners();
      if (!client.ended) client.end('bridge_disconnect');
    } catch {
      // Safe shutdown.
    }
    playersByUuid.clear();
    entityIdToUuid.clear();
  }

  function removePlayerByUuid(uuid) {
    const info = playersByUuid.get(uuid);
    if (!info) return;
    playersByUuid.delete(uuid);
    if (info.entityId != null) entityIdToUuid.delete(info.entityId);
    sendJson(ws, {
      type: 'player_leave',
      uuid: info.uuid,
      username: info.username,
    });
  }

  function upsertPlayer(uuid, username, entityId = null) {
    if (!uuid || typeof uuid !== 'string') return null;
    const existing = playersByUuid.get(uuid);
    if (existing) {
      if (username && existing.username !== username) existing.username = username;
      if (entityId != null && existing.entityId !== entityId) {
        if (existing.entityId != null) entityIdToUuid.delete(existing.entityId);
        existing.entityId = entityId;
        entityIdToUuid.set(entityId, uuid);
      }
      return existing;
    }
    const cleanName = typeof username === 'string' && username ? username.slice(0, 32) : uuid.slice(0, 8);
    const entry = {
      uuid,
      username: cleanName,
      entityId,
      x: 0,
      y: 64,
      z: 0,
      yaw: 0,
      pitch: 0,
      isBedrock: isBedrockUsername(cleanName),
    };
    playersByUuid.set(uuid, entry);
    if (entityId != null) entityIdToUuid.set(entityId, uuid);
    if (cleanName !== localUsername) {
      sendJson(ws, {
        type: 'player_join',
        uuid: entry.uuid,
        username: entry.username,
        isBedrock: entry.isBedrock,
      });
    }
    return entry;
  }

  function emitBlockUpdate(x, y, z, stateId) {
    const pos = sanitizeBlockCoord(x, y, z);
    if (!pos) return;
    const resolved = resolveBlockFromStateId(mcData, stateId);
    sendJson(ws, {
      type: 'block_update',
      x: pos.x,
      y: pos.y,
      z: pos.z,
      block: resolved.block,
      blockNum: resolved.blockNum,
      stateId: resolved.stateId,
    });
  }

  function startMcLogin(username) {
    if (mcClient) {
      sendError(ws, 'ALREADY_LOGGED_IN', 'Ja conectado ao servidor Paper.');
      return;
    }
    if (!USERNAME_RE.test(username)) {
      sendError(ws, 'INVALID_USERNAME', 'Username invalido (use 3-16 letras, numeros ou _).');
      return;
    }
    localUsername = username;

    const options = {
      host: MC_HOST,
      port: MC_PORT,
      username,
      auth: 'offline',
      hideErrors: true,
    };
    if (MC_VERSION) options.version = MC_VERSION;

    try {
      mcClient = mc.createClient(options);
    } catch {
      sendError(ws, 'MC_CONNECT_FAILED', 'Falha ao iniciar conexao TCP com o servidor Paper.');
      return;
    }

    mcClient.on('login', (packet) => {
      loggedIn = true;
      selfEntityId = packet?.entityId ?? null;
      mcData = getMcData(mcClient?.version || MC_VERSION);
      currentDim = normalizeDimension(
        packet?.worldState?.name ?? packet?.dimension ?? packet?.worldType
      );
      sendJson(ws, {
        type: 'login_ok',
        username: localUsername,
        entityId: selfEntityId,
        dimension: currentDim,
        version: mcClient?.version || MC_VERSION || 'unknown',
      });
      sendJson(ws, {
        type: 'state_update',
        dimension: currentDim,
      });
    });

    mcClient.on('respawn', (packet) => {
      const nextDim = normalizeDimension(
        packet?.worldState?.name ?? packet?.dimension ?? currentDim
      );
      currentDim = nextDim;
      sendJson(ws, { type: 'state_update', dimension: currentDim });
    });

    mcClient.on('position', (packet) => {
      if (!packet) return;
      const flags = typeof packet.flags === 'number' ? packet.flags : 0;
      const nextX = (flags & 0x01) ? currentPos.x + (packet.x || 0) : (packet.x ?? currentPos.x);
      const nextY = (flags & 0x02) ? currentPos.y + (packet.y || 0) : (packet.y ?? currentPos.y);
      const nextZ = (flags & 0x04) ? currentPos.z + (packet.z || 0) : (packet.z ?? currentPos.z);
      const nextYaw = (flags & 0x08) ? currentPos.yaw + (packet.yaw || 0) : (packet.yaw ?? currentPos.yaw);
      const nextPitch = (flags & 0x10) ? currentPos.pitch + (packet.pitch || 0) : (packet.pitch ?? currentPos.pitch);

      const cleanPos = sanitizeCoord(nextX, nextY, nextZ);
      if (cleanPos) {
        currentPos = {
          x: cleanPos.x,
          y: cleanPos.y,
          z: cleanPos.z,
          yaw: sanitizeAngle(nextYaw, currentPos.yaw),
          pitch: sanitizeAngle(nextPitch, currentPos.pitch),
          onGround: true,
        };
      }
      if (packet.teleportId !== undefined) {
        safeWrite(mcClient, 'teleport_confirm', { teleportId: packet.teleportId });
      }
      sendJson(ws, {
        type: 'player_move',
        isSelf: true,
        username: localUsername,
        x: currentPos.x,
        y: currentPos.y,
        z: currentPos.z,
        yaw: currentPos.yaw,
        pitch: currentPos.pitch,
      });
    });

    mcClient.on('player_info', (packet) => {
      const data = Array.isArray(packet?.data) ? packet.data : [];
      const action = packet?.action;
      for (const item of data) {
        const uuid = item?.uuid || item?.UUID;
        if (!uuid) continue;
        // Legacy format (action === 4 is remove_player, 0 is add_player).
        if (typeof action === 'number') {
          if (action === 4) {
            removePlayerByUuid(uuid);
            continue;
          }
          const name = item?.player?.name ?? item?.name;
          if (action === 0 && name) upsertPlayer(uuid, name, null);
        } else {
          // Modern 1.19.3+ bitmask object: { add_player?: boolean, ... }
          const name = item?.player?.name ?? item?.name;
          if (name) upsertPlayer(uuid, name, null);
        }
      }
    });

    mcClient.on('player_remove', (packet) => {
      const players = Array.isArray(packet?.players) ? packet.players : [];
      for (const uuid of players) {
        removePlayerByUuid(uuid);
      }
    });

    mcClient.on('named_entity_spawn', (packet) => {
      const uuid = packet?.playerUUID || packet?.uuid;
      const entityId = packet?.entityId;
      if (!uuid || typeof entityId !== 'number') return;
      const info = upsertPlayer(uuid, playersByUuid.get(uuid)?.username, entityId);
      if (!info) return;
      const pos = sanitizeCoord(packet.x, packet.y, packet.z);
      if (pos) {
        info.x = pos.x;
        info.y = pos.y;
        info.z = pos.z;
        info.yaw = sanitizeAngle((packet.yaw || 0) * (360 / 256));
        info.pitch = sanitizeAngle((packet.pitch || 0) * (360 / 256));
        if (info.username !== localUsername) {
          sendJson(ws, {
            type: 'player_move',
            uuid: info.uuid,
            username: info.username,
            x: info.x,
            y: info.y,
            z: info.z,
            yaw: info.yaw,
            pitch: info.pitch,
          });
        }
      }
    });

    mcClient.on('spawn_entity', (packet) => {
      // 1.20.2+ spawns players through spawn_entity with objectUUID matching player_info UUID.
      const uuid = packet?.objectUUID;
      const entityId = packet?.entityId;
      if (!uuid || typeof entityId !== 'number' || !playersByUuid.has(uuid)) return;
      const info = upsertPlayer(uuid, playersByUuid.get(uuid)?.username, entityId);
      if (!info) return;
      const pos = sanitizeCoord(packet.x, packet.y, packet.z);
      if (pos && info.username !== localUsername) {
        info.x = pos.x;
        info.y = pos.y;
        info.z = pos.z;
        info.yaw = sanitizeAngle((packet.yaw || 0) * (360 / 256));
        info.pitch = sanitizeAngle((packet.pitch || 0) * (360 / 256));
        sendJson(ws, {
          type: 'player_move',
          uuid: info.uuid,
          username: info.username,
          x: info.x,
          y: info.y,
          z: info.z,
          yaw: info.yaw,
          pitch: info.pitch,
        });
      }
    });

    function handleEntityMove(packet, hasDelta, hasLook) {
      const entityId = packet?.entityId;
      if (typeof entityId !== 'number') return;
      const uuid = entityIdToUuid.get(entityId);
      if (!uuid) return;
      const info = playersByUuid.get(uuid);
      if (!info || info.username === localUsername) return;
      if (hasDelta) {
        info.x += (packet.dX || 0) / 4096;
        info.y += (packet.dY || 0) / 4096;
        info.z += (packet.dZ || 0) / 4096;
      }
      if (hasLook) {
        info.yaw = sanitizeAngle((packet.yaw || 0) * (360 / 256));
        info.pitch = sanitizeAngle((packet.pitch || 0) * (360 / 256));
      }
      sendJson(ws, {
        type: 'player_move',
        uuid: info.uuid,
        username: info.username,
        x: info.x,
        y: info.y,
        z: info.z,
        yaw: info.yaw,
        pitch: info.pitch,
      });
    }

    mcClient.on('rel_entity_move', (p) => handleEntityMove(p, true, false));
    mcClient.on('entity_move_look', (p) => handleEntityMove(p, true, true));
    mcClient.on('entity_look', (p) => handleEntityMove(p, false, true));

    mcClient.on('entity_teleport', (packet) => {
      const uuid = entityIdToUuid.get(packet?.entityId);
      if (!uuid) return;
      const info = playersByUuid.get(uuid);
      if (!info || info.username === localUsername) return;
      const pos = sanitizeCoord(packet.x, packet.y, packet.z);
      if (!pos) return;
      info.x = pos.x;
      info.y = pos.y;
      info.z = pos.z;
      info.yaw = sanitizeAngle((packet.yaw || 0) * (360 / 256));
      info.pitch = sanitizeAngle((packet.pitch || 0) * (360 / 256));
      sendJson(ws, {
        type: 'player_move',
        uuid: info.uuid,
        username: info.username,
        x: info.x,
        y: info.y,
        z: info.z,
        yaw: info.yaw,
        pitch: info.pitch,
      });
    });

    mcClient.on('entity_destroy', (packet) => {
      const ids = Array.isArray(packet?.entityIds) ? packet.entityIds : [];
      for (const id of ids) {
        const uuid = entityIdToUuid.get(id);
        if (!uuid) continue;
        entityIdToUuid.delete(id);
        const info = playersByUuid.get(uuid);
        if (info) info.entityId = null;
      }
    });

    function emitChatMessage(raw, sender = null, isSystem = false) {
      const text = sanitizeChat(extractChatText(raw));
      if (!text) return;
      sendJson(ws, {
        type: 'chat',
        sender: typeof sender === 'string' && sender ? sender.slice(0, 32) : undefined,
        text,
        system: isSystem || undefined,
      });
    }

    mcClient.on('system_chat', (packet) => {
      if (packet?.isActionBar) return;
      emitChatMessage(packet?.content, null, true);
    });

    mcClient.on('player_chat', (packet) => {
      const sender = extractChatText(packet?.networkName) || packet?.senderUuid || null;
      const body = packet?.plainMessage ?? packet?.unsignedChatContent ?? packet?.formattedMessage;
      emitChatMessage(body, sender, false);
    });

    mcClient.on('chat', (packet) => {
      emitChatMessage(packet?.message, null, true);
    });

    mcClient.on('block_change', (packet) => {
      const loc = packet?.location;
      if (!loc) return;
      emitBlockUpdate(loc.x, loc.y, loc.z, packet.type);
    });

    mcClient.on('multi_block_change', (packet) => {
      const chunk = packet?.chunkCoordinates;
      const records = Array.isArray(packet?.records) ? packet.records : [];
      if (!chunk) return;
      const baseX = (chunk.x || 0) * 16;
      const baseY = (chunk.y || 0) * 16;
      const baseZ = (chunk.z || 0) * 16;
      const limit = Math.min(records.length, MAX_MULTI_BLOCK_EVENTS);
      for (let i = 0; i < limit; i += 1) {
        const rec = records[i];
        if (typeof rec !== 'number' && typeof rec !== 'bigint') continue;
        const val = BigInt(rec);
        const localZ = Number(val & 0x0fn);
        const localX = Number((val >> 4n) & 0x0fn);
        const localY = Number((val >> 8n) & 0x0fn);
        const stateId = Number(val >> 12n);
        emitBlockUpdate(baseX + localX, baseY + localY, baseZ + localZ, stateId);
      }
    });

    mcClient.on('update_health', (packet) => {
      if (!packet) return;
      sendJson(ws, {
        type: 'state_update',
        health: isFiniteNumber(packet.health) ? packet.health : undefined,
        food: isFiniteNumber(packet.food) ? packet.food : undefined,
      });
    });

    mcClient.on('update_time', (packet) => {
      if (!packet || packet.time == null) return;
      const rawTime = Number(packet.time);
      if (!Number.isFinite(rawTime)) return;
      const timeOfDay = ((Math.abs(rawTime) % 24000) + 24000) % 24000;
      sendJson(ws, {
        type: 'state_update',
        timeOfDay,
      });
    });

    mcClient.on('game_state_change', (packet) => {
      if (!packet) return;
      if (packet.reason === 1) {
        sendJson(ws, { type: 'state_update', raining: false });
      } else if (packet.reason === 2) {
        sendJson(ws, { type: 'state_update', raining: true });
      }
    });

    mcClient.on('kick_disconnect', (packet) => {
      const reason = sanitizeChat(extractChatText(packet?.reason)) || 'Desconectado pelo servidor Paper.';
      sendError(ws, 'MC_KICKED', reason);
      cleanupMcClient();
    });

    mcClient.on('disconnect', (packet) => {
      const reason = sanitizeChat(extractChatText(packet?.reason)) || 'Conexao encerrada pelo servidor Paper.';
      sendError(ws, 'MC_DISCONNECTED', reason);
      cleanupMcClient();
    });

    mcClient.on('error', () => {
      sendError(ws, 'MC_ERROR', 'Erro de comunicacao com o servidor Paper.');
    });

    mcClient.on('end', () => {
      if (!closed && loggedIn) {
        sendError(ws, 'MC_ENDED', 'Sessao TCP com o servidor Paper finalizada.');
      }
      cleanupMcClient();
    });
  }

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      sendError(ws, 'UNSUPPORTED_FORMAT', 'Apenas mensagens JSON de texto sao aceitas.');
      return;
    }
    const text = data.toString('utf8');
    if (text.length > MAX_PAYLOAD_BYTES) {
      sendError(ws, 'PAYLOAD_TOO_LARGE', 'Mensagem acima do limite permitido.');
      return;
    }
    let msg;
    try {
      msg = safeJsonParse(text);
    } catch {
      sendError(ws, 'INVALID_JSON', 'JSON invalido.');
      return;
    }
    if (!msg || typeof msg.type !== 'string') {
      sendError(ws, 'INVALID_MESSAGE', 'Campo "type" obrigatorio.');
      return;
    }

    switch (msg.type) {
      case 'ping': {
        sendJson(ws, {
          type: 'pong',
          ts: isFiniteNumber(msg.ts) ? msg.ts : Date.now(),
        });
        break;
      }

      case 'login': {
        startMcLogin(typeof msg.username === 'string' ? msg.username.trim() : '');
        break;
      }

      case 'logout': {
        cleanupMcClient();
        ws.close(1000, 'logout');
        break;
      }

      case 'move': {
        if (!loggedIn || !mcClient) return;
        if (!allowMove()) return;
        const pos = sanitizeCoord(msg.x, msg.y, msg.z);
        if (!pos) return;
        const yaw = sanitizeAngle(msg.yaw, currentPos.yaw);
        const pitch = sanitizeAngle(msg.pitch, currentPos.pitch);
        const onGround = typeof msg.onGround === 'boolean' ? msg.onGround : true;
        currentPos = { ...pos, yaw, pitch, onGround };
        safeWrite(mcClient, 'position_look', {
          x: pos.x,
          y: pos.y,
          z: pos.z,
          yaw,
          pitch,
          onGround,
        });
        break;
      }

      case 'chat': {
        if (!loggedIn || !mcClient) {
          sendError(ws, 'NOT_LOGGED_IN', 'Faca login antes de enviar chat.');
          return;
        }
        if (!allowChat()) {
          sendError(ws, 'RATE_LIMIT', 'Limite de mensagens atingido.');
          return;
        }
        const chatText = sanitizeChat(msg.text);
        if (!chatText) return;
        if (chatText.startsWith('/')) {
          const command = chatText.slice(1).trim();
          if (command) {
            const wrote = safeWrite(mcClient, 'chat_command', { command });
            if (!wrote) safeWrite(mcClient, 'chat', { message: chatText });
          }
        } else {
          const wrote = safeWrite(mcClient, 'chat_message', {
            message: chatText,
            timestamp: BigInt(Date.now()),
            salt: 0n,
            signature: undefined,
            offset: 0,
            acknowledged: Buffer.alloc(3),
          });
          if (!wrote) safeWrite(mcClient, 'chat', { message: chatText });
        }
        break;
      }

      case 'block_break': {
        if (!loggedIn || !mcClient) return;
        if (!allowBlock()) return;
        const pos = sanitizeBlockCoord(msg.x, msg.y, msg.z);
        if (!pos) return;
        const face = sanitizeFace(msg.face);
        blockSequence = (blockSequence + 1) & 0x7fffffff;
        safeWrite(mcClient, 'block_dig', { status: 0, location: pos, face, sequence: blockSequence });
        blockSequence = (blockSequence + 1) & 0x7fffffff;
        safeWrite(mcClient, 'block_dig', { status: 2, location: pos, face, sequence: blockSequence });
        break;
      }

      case 'block_place': {
        if (!loggedIn || !mcClient) return;
        if (!allowBlock()) return;
        const pos = sanitizeBlockCoord(msg.x, msg.y, msg.z);
        if (!pos) return;
        const face = sanitizeFace(msg.face);
        // Normalize requested block ID for sanity check (actual placed block comes from player's hand on Paper).
        const _blockName =
          normalizeJavaBlockName(msg.block) ||
          (typeof msg.blockNum === 'number' ? normalizeJavaBlockName(blockNumToJavaName(msg.blockNum)) : null);
        void _blockName;
        blockSequence = (blockSequence + 1) & 0x7fffffff;
        safeWrite(mcClient, 'block_place', {
          location: pos,
          direction: face,
          hand: 0,
          cursorX: 0.5,
          cursorY: 0.5,
          cursorZ: 0.5,
          insideBlock: false,
          sequence: blockSequence,
        });
        break;
      }

      case 'swing': {
        if (!loggedIn || !mcClient) return;
        if (!allowBlock()) return;
        safeWrite(mcClient, 'arm_animation', { hand: 0 });
        break;
      }

      default:
        sendError(ws, 'UNKNOWN_TYPE', 'Tipo de mensagem nao suportado.');
    }
  });

  ws.on('close', () => {
    closed = true;
    cleanupMcClient();
  });

  ws.on('error', () => {
    closed = true;
    cleanupMcClient();
  });
}

// ---------- Server Bootstrap ----------

const wss = new WebSocketServer({
  host: WS_HOST,
  port: WS_PORT,
  maxPayload: MAX_PAYLOAD_BYTES,
  verifyClient: ({ origin }, done) => {
    if (wss.clients.size >= MAX_WS_CLIENTS) {
      done(false, 503, 'Bridge lotado');
      return;
    }
    if (ALLOWED_ORIGINS && origin) {
      if (!ALLOWED_ORIGINS.has(origin.toLowerCase())) {
        done(false, 403, 'Origin nao permitido');
        return;
      }
    }
    done(true);
  },
});

wss.on('connection', handleWsConnection);

wss.on('listening', () => {
  console.log(
    `[mcwe-bridge] WebSocket escutando em ws://${WS_HOST}:${WS_PORT} -> Paper ${MC_HOST}:${MC_PORT} (versao: ${MC_VERSION || 'auto'})`
  );
  if (WS_HOST !== '127.0.0.1' && WS_HOST !== 'localhost' && !ALLOWED_ORIGINS) {
    console.warn(
      '[mcwe-bridge] Aviso: WS_HOST nao e loopback e WS_ALLOWED_ORIGINS nao foi definido. Defina WS_ALLOWED_ORIGINS em rede compartilhada.'
    );
  }
});

function shutdown(signal) {
  console.log(`[mcwe-bridge] Encerrando (${signal})...`);
  for (const client of wss.clients) {
    try {
      client.close(1001, 'server_shutdown');
    } catch {
      // Ignore.
    }
  }
  wss.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
