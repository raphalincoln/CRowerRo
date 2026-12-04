# SAPD · Torre de Controle (UI)

UI em Vanilla JS (ES modules), sem dependências e sem etapa de build. Todo o código que conhece o backend nativo fica em `js/core/CoreBridge.js`.

## Rodar isolado (com mock)

ES modules não carregam via `file://`, então sirva a pasta por HTTP:

```powershell
py -m http.server 5173 --bind 127.0.0.1
```

Abra `http://127.0.0.1:5173/`. Sem `window.nativeCore`, o `main.js` carrega `js/mock/mockNativeCore.js` sozinho. Com `?mock` na URL, o mock é usado mesmo que exista um host real.

Botões do mock na barra superior:
- **Inject fault**: leva o core para `ERROR`.
- **Drop events**: descarta 5 `seq`, o que dispara a ressincronização por snapshot.

## Dados do mundo (rAthena Renewal)

`data/world.json` é gerado por `tools/build_world.py` a partir do rAthena (GPL-3.0). Ele tem 381 mapas, 1.336 monstros e os drops com chance. O simulador serve esse arquivo em `world.listMaps` e `world.mapMonsters`; sem ele, usa `js/mock/sampleWorld.js`.

Para atualizar, baixe só os arquivos necessários e rode o conversor:

```powershell
git clone --depth 1 --filter=blob:none --no-checkout https://github.com/rathena/rathena.git rathena-src
cd rathena-src
git sparse-checkout set --no-cone /db/re/mob_db.yml /db/re/item_db_equip.yml /db/re/item_db_etc.yml /db/re/item_db_usable.yml /npc/re/mobs/
git checkout
cd ..
py tools/build_world.py rathena-src data/world.json
```

Observações:
- Os nomes de mapas e itens vêm em inglês, como no rAthena. Os nomes "bonitos" dos mapas ficam no cliente do jogo, por isso os mapas aparecem pelo ID.
- `chance` está em %, a taxa base do DB, antes dos multiplicadores de drop do servidor.
- Quando o mesmo item ocupa mais de um slot de drop, os slots viram uma entrada só, com a chance combinada (`rolls` = quantos sorteios).
- Spawns com ID negativo (monstro aleatório) são ignorados.

### Licença dos dados

`data/world.json` é derivado do [rAthena](https://github.com/rathena/rathena) (commit `1c33058`, 03/12/2026), distribuído sob **GPL-3.0**. Os nomes e atributos de jogo pertencem aos seus respectivos detentores.

## Estrutura

```
index.html
css/main.css               tema, layout em grid, estados (IDLE/RUNNING/PAUSED/ERROR)
js/main.js                 composição, fila de eventos e loop de rAF
js/core/CoreBridge.js      transporte, RPC, seq/gap e assinatura de eventos
js/core/store.js           reducer (event sourcing)
js/mock/mockNativeCore.js  simulação do core (10 Hz)
js/ui/StatusPanel.js       health, barras vitais, sparkline
js/ui/EventConsole.js      event stream
js/ui/StrategyMatrix.js    formulário de estratégia
js/ui/NavMap.js            canvas do espaço de trabalho
js/ui/Controls.js          comandos e badge de estado
```

## Decisões de arquitetura

| Decisão | Motivo |
|---|---|
| Estado = `reduce(state, event)`; fatias imutáveis | Event sourcing direto. O componente compara por referência e só toca no DOM quando a sua fatia muda. O snapshot do core substitui o estado inteiro. |
| Eventos entram numa fila e são drenados uma vez por frame (rAF) | Uma rajada de N eventos gera 1 reduce em lote e 1 passada de layout, não N. |
| Canvas redesenhado a todo frame, com posições interpoladas | O core publica a ~10 Hz; a UI interpola a 60 FPS com `p += (alvo − p)·(1 − e^(−dt/τ))`. Não depende do FPS e não precisa de buffer de snapshots. |
| Grade do mapa em canvas offscreen | Fundo estático, desenhado de novo só no resize. |
| Halo dos nós com círculo translúcido em vez de `shadowBlur` | `shadowBlur` é caro por chamada em Canvas 2D. |
| Barras com `transform: scaleX()` | Só compositing, sem reflow. A cor é contínua: hue = valor × 1,2 (vermelho → amarelo → verde). |
| Console: inserção em lote (`DocumentFragment`), limite de 800 nós, filtro via classe CSS no container | Filtrar é O(1) e não re-renderiza nada. A classe de animação sai no `animationend`, para a linha não animar de novo quando um filtro a re-exibe. |
| Comandos otimistas (`ui:command_pending`) | O badge e o painel reagem no frame seguinte ao clique. A confirmação vem de `system:state`; se falhar, `ui:command_failed` desfaz o pendente. |
| Strategy: rascunho local, estado efetivo vindo de `strategy:applied` | O core é a fonte de verdade. O rascunho do operador só é sobrescrito se não estiver sujo. |
| Mock fala JSON em string, numa fila FIFO com latência | Imita a fronteira real (serialização e ordem garantida). |
| Sem fontes por CDN | O host nativo pode rodar offline. Coloque os `.woff2` em `/fonts` e descomente os `@font-face` em `main.css`. |

## Conectar ao backend real

### 1. Contrato de transporte

O host precisa expor, **antes** de `js/main.js` rodar:

```ts
window.nativeCore = {
  postMessage(json: string): void,            // UI → native
  onMessage(cb: (json: string) => void): void // native → UI (a UI chama uma vez)
}
```

Se `window.nativeCore` existir, o mock não é carregado.

### 2. Protocolo (v1)

```jsonc
// UI → native
{ "v":1, "kind":"command",  "id":7, "cmd":"sequence.start", "args":{} }
// native → UI (resposta, casada pelo id)
{ "v":1, "kind":"response", "id":7, "ok":true,  "result":{ "state":"RUNNING" } }
{ "v":1, "kind":"response", "id":7, "ok":false, "error":{ "code":"INVALID_STATE", "message":"..." } }
// native → UI (evento)
{ "v":1, "kind":"event", "seq":1042, "ts":1733312345678, "type":"agent:status_update", "data":{...} }
```

- `seq`: contador monotônico global (u64), começando em 1. A bridge descarta `seq <= último`. Se aparecer um buraco, ela chama `state.snapshot`.
- `ts`: epoch em **ms** (é o timestamp mostrado no console).

**Comandos que o core precisa implementar**

| cmd | args | result |
|---|---|---|
| `session.hello` | `{ protocol: 1 }` | `{ protocol: 1, core: "nome/versão", snapshot: { seq, state } }` |
| `state.snapshot` | — | `{ seq, state }` |
| `sequence.start` | — | qualquer (também retoma de `PAUSED`) |
| `sequence.pause` / `sequence.stop` / `system.reset` | — | qualquer |
| `strategy.apply` | `{ config }` | `{ revision }` |
| `world.listMaps` | — | `[{ id, name, monsterCount }]` |
| `world.mapMonsters` | `{ map }` | `{ map, monsters: [{ id, name, level, hp, element, race, size, count, drops: [{ itemId, name, chance }] }] }`, com `chance` em % (rAthena: `Rate / 100`) |
| `monsters.apply` | `{ map, rules }` | `{ revision }` |

`rules` = `{ [mobId]: { action: "attack"|"skill"|"ignore"|"avoid"|"retaliate", priority: 1–5, skill: { name, level } \| null, loot: { [itemId]: boolean } } }`.

`state` do snapshot = `{ system, agent, actions, stats, world, strategy }`, no formato dos eventos abaixo (veja `snapshot()` no mock).

**Eventos que o core emite**

| type | data |
|---|---|
| `system:state` | `{ state: "IDLE"\|"RUNNING"\|"PAUSED"\|"ERROR", reason?: string }` |
| `agent:status_update` | `{ id, integrity, energy, throughput, throughputMax, uptimeMs }` (integrity/energy em 0–100) |
| `character:status` | `{ name, className, email, baseLevel, jobLevel, hp, hpMax, sp, spMax, baseExp, jobExp, weight, weightMax, items, itemsMax, zeny, map, x, y }`, onde baseExp/jobExp são frações 0–1. Aceita envio parcial (só os campos que mudaram). |
| `agent:action_completed` | `{ agentId, primary, targetId, action, success, durationMs, reason? }` |
| `world:nodes` | `{ nodes: [{ id, kind:"agent"\|"target", x, y, state, primary?, targetId?, density?, taskStartedAt?, lastTaskMs? }] }`, com x/y normalizados em [0,1] |
| `strategy:applied` | `{ config, revision }` |
| `monsters:applied` | `{ map, rules, revision }` |
| `log:entry` | `{ severity: "INFO"\|"WARN"\|"CRITICAL", source, message }` |

`config` = `{ targets: string[], aggressiveness: 0–100, jitterMs: 0–500, modules: { autoRepair, optimizedPathfinding, adaptiveThrottle, verboseTelemetry } }`.

Frequências recomendadas: `world:nodes` a 5–20 Hz e `agent:status_update` a 2–10 Hz. A UI interpola o resto.

### 3. Adaptadores por host

**WebView2 (C++ / Win32)**: injete com `AddScriptToExecuteOnDocumentCreated`:

```js
window.nativeCore = {
  postMessage: (json) => window.chrome.webview.postMessage(json),
  onMessage: (cb) => window.chrome.webview.addEventListener('message', (e) => cb(e.data)),
};
```
```cpp
// C++: recebe comandos
webview->add_WebMessageReceived(Callback<ICoreWebView2WebMessageReceivedEventHandler>(
  [](ICoreWebView2*, ICoreWebView2WebMessageReceivedEventArgs* args) -> HRESULT {
    wil::unique_cotaskmem_string json; args->TryGetWebMessageAsString(&json);
    dispatchCommand(json.get());           // responda com PostWebMessageAsString
    return S_OK;
  }).Get(), &token);
// envia eventos/respostas (thread da UI)
webview->PostWebMessageAsString(L"{\"v\":1,\"kind\":\"event\",...}");
```

**CEF (C++)**:

```js
window.nativeCore = {
  postMessage: (json) => window.cefQuery({ request: json, persistent: false }),
  onMessage: (cb) => { window.__nativeCoreEmit = cb; },
};
```
Do lado C++, entregue eventos com `frame->ExecuteJavaScript("window.__nativeCoreEmit(" + jsonLiteral + ")", url, 0)`. O `jsonLiteral` deve ser a string JSON escapada como literal JS.

**Tauri v2 (Rust)**:

```js
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
window.nativeCore = {
  postMessage: (json) => invoke('core_command', { json }),
  onMessage: (cb) => listen('core://message', (e) => cb(e.payload)),
};
```
```rust
#[tauri::command]
fn core_command(app: tauri::AppHandle, json: String) {
    let reply = core::dispatch(&json);              // String JSON (response)
    app.emit("core://message", reply).unwrap();
}
// eventos: app.emit("core://message", event_json)
```

**wry / webview (Rust ou C)**: `window.ipc.postMessage(json)` para UI → native. Para native → UI, use `evaluate_script("window.__nativeCoreEmit(...)")`, como no CEF.

### 4. Checklist de integração

1. Defina `window.nativeCore` antes do `<script type="module">` (os scripts injetados no document-created rodam antes).
2. Implemente `session.hello` e `state.snapshot` primeiro. Sem eles a UI não sai de `LINK …`.
3. Garanta a ordem: eventos e respostas pelo mesmo canal, na thread da UI.
4. Abra com `?mock` para comparar o comportamento com o mock a qualquer momento.
5. Use `bridge.on(type, fn)` (retorna a função de unsubscribe) para assinar novos eventos, e trate-os em `reduce()` em `store.js`.
