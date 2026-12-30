# Ponte Multiplayer Java / Bedrock (`bridge/`)

Proxy Node.js isolado que traduz **WebSocket (JSON)** ↔ **TCP (`minecraft-protocol`)** para conectar o **Minecraft Web** ao mesmo servidor **Paper** com jogadores de **Minecraft Java** e **Minecraft Bedrock** (via GeyserMC + Floodgate).

> Esta pasta é completamente independente do build Vite (`npm run build` / `vercel.json` / PWA não são afetados).

---

## 1. Preparar o servidor Paper

1. Baixe e execute um servidor **Paper** (ex.: 1.21.x) em uma pasta separada.
2. Em `server.properties`, ajuste:
   ```properties
   online-mode=false
   server-port=25565
   ```
   > **Segurança:** use `online-mode=false` apenas em rede local/privada ou atrás de firewall. Não exponha a porta TCP `25565` diretamente na internet sem proteção (ex.: proxy/VPN).
3. Baixe e coloque na pasta `plugins/` do Paper:
   - **GeyserMC** (`Geyser-Spigot.jar`) — permite entrada de jogadores Bedrock (celular/console/Windows).
   - **Floodgate** (`floodgate-spigot.jar`) — permite jogadores Bedrock entrarem sem conta Java (prefixo padrão `.` no nick).
   - **ViaVersion** (`ViaVersion.jar`, *opcional*) — compatibilidade com versões mais recentes do cliente Java/Bedrock.
4. Reinicie o servidor Paper uma vez para gerar os arquivos de configuração dos plugins.

---

## 2. Subir a ponte WebSocket ↔ TCP

Requer **Node.js 18+**.

```bash
cd bridge
npm install
npm start
```

Por padrão a ponte sobe em `ws://127.0.0.1:8080` e conecta em `127.0.0.1:25565` com detecção automática de versão.

### Variáveis de ambiente opcionais

| Variável | Padrão | Descrição |
| --- | --- | --- |
| `WS_HOST` | `127.0.0.1` | Endereço de bind do servidor WebSocket |
| `WS_PORT` | `8080` | Porta WebSocket local |
| `WS_ALLOWED_ORIGINS` | *(vazio)* | Lista separada por vírgula de origens permitidas (ex.: `http://localhost:3000`) |
| `MC_HOST` | `127.0.0.1` | Host do servidor Paper |
| `MC_PORT` | `25565` | Porta TCP do servidor Paper |
| `MC_VERSION` | *(auto)* | Versão fixa do protocolo (ex.: `1.21.1`) |
| `MAX_WS_CLIENTS` | `32` | Máximo de conexões WebSocket simultâneas |

Exemplo em Linux/macOS:

```bash
WS_PORT=8080 MC_HOST=127.0.0.1 MC_PORT=25565 MC_VERSION=1.21.1 npm start
```

Exemplo em PowerShell (Windows):

```powershell
$env:WS_PORT="8080"; $env:MC_HOST="127.0.0.1"; $env:MC_PORT="25565"; npm start
```

---

## 3. Conectar pelo Minecraft Web

O modo local e o multiplayer atual permanecem 100% intactos por padrão. A integração no cliente fica no módulo opcional `src/game/bridgeAdapter.ts` (`PaperBridgeAdapter`), ativado apenas quando uma URL `ws://` ou `wss://` é fornecida explicitamente.

---

## 4. Protocolo JSON da ponte (`mcwe-bridge-v1`)

### Cliente → Ponte (C2S)

- `login`: `{ type: "login", username }`
- `move`: `{ type: "move", x, y, z, yaw, pitch, onGround? }`
- `chat`: `{ type: "chat", text }`
- `block_break`: `{ type: "block_break", x, y, z, face? }`
- `block_place`: `{ type: "block_place", x, y, z, face?, block?, blockNum? }`
- `swing`: `{ type: "swing" }`
- `ping`: `{ type: "ping", ts? }`
- `logout`: `{ type: "logout" }`

### Ponte → Cliente (S2C)

- `welcome`: `{ type: "welcome", protocol, mcHost, mcPort, mcVersion }`
- `login_ok`: `{ type: "login_ok", username, entityId, dimension, version }`
- `player_join`: `{ type: "player_join", uuid, username, isBedrock }`
- `player_leave`: `{ type: "player_leave", uuid, username }`
- `player_move`: `{ type: "player_move", uuid?, username, x, y, z, yaw, pitch, isSelf? }`
- `chat`: `{ type: "chat", sender?, text, system? }`
- `block_update`: `{ type: "block_update", x, y, z, block, blockNum, stateId? }`
- `state_update`: `{ type: "state_update", dimension?, health?, food?, timeOfDay?, raining? }`
- `pong`: `{ type: "pong", ts }`
- `error`: `{ type: "error", code, message }`

---

## 5. Observações de segurança e rede

- Para testar em LAN ou produção atrás de proxy TLS, prefira `wss://` e configure `WS_ALLOWED_ORIGINS`.
- A ponte valida tamanho de payload (64 KB), nomes de usuário, coordenadas, comprimento de chat, remove chaves perigosas do JSON e aplica limites simples de taxa por cliente.
- Em browsers HTTPS (ex.: deploy na Vercel), navegadores bloqueiam `ws://` sem TLS; use `http://localhost:3000` em desenvolvimento local ou um túnel `wss://`.
