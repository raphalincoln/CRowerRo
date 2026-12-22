# SAPD · Torre de Controle (UI)

UI em Vanilla JS (ES modules), sem dependências e sem etapa de build. Todo o código que conhece o backend nativo fica em `js/core/CoreBridge.js`.

Quando o Core Rust serve a Torre, o build incorpora os arquivos do frontend e gera uma versão única a partir do conteúdo. HTML, CSS, módulos e dados usam a mesma versão. Para servir uma alteração do frontend pelo Core, recompile o executável. O modo estático continua disponível para desenvolvimento.

## Rodar isolado (com mock)

ES modules não carregam via `file://`, então sirva a pasta por HTTP:

```powershell
py -m http.server 5173 --bind 127.0.0.1
```

Abra `http://127.0.0.1:5173/`. Sem `window.nativeCore`, o `main.js` carrega `js/mock/mockNativeCore.js` sozinho. Com `?mock` na URL, o mock é usado mesmo que exista um host real.

Botões do mock na barra superior:
- **Inject fault**: leva o core para `ERROR`.
- **Drop events**: descarta 5 `seq`, o que dispara a ressincronização por snapshot.

## Consultar o laboratório pelo Core Rust

Com o laboratório iniciado, execute na raiz do CRowerRo:

```powershell
cargo run --manifest-path core/Cargo.toml
```

Abra `http://127.0.0.1:5174/` para criar ou escolher um perfil. O Core guarda os TXTs em `%LOCALAPPDATA%\CRowerRo\perfis` por padrão. Cada arquivo guarda `NOME`, `USUARIO`, `SENHA`, `PIN` e `PERSONAGEM` ou `SLOT`. Senha e PIN ficam em texto puro. A lista de perfis enviada à UI contém somente nome, usuário e seleção de personagem.

Com **Ragnarok Offline** selecionado, cadastre usuário, senha e personagem por nome ou slot. O formulário dispensa o PIN nesse modo. Escolha o perfil salvo e clique em **OK · abrir jogo**. O Core abre o aplicativo instalado no Windows e aguarda a entrada no mapa. Copie a pasta `tools/torre-offline` para `%APPDATA%/Ragnarok Offline/state/mods` e reinicie o jogo com as portas locais configuradas. O aplicativo recebe as credenciais uma vez pelo Core local.

O seletor **Goro · laboratório rAthena** mantém o fluxo do laboratório. O Goro 0.25.1 não envia o PIN exigido por esse servidor. Nesse caso, abrir a janela deixa a sessão pendente até o laboratório registrar a entrada no mapa.

Nas sessões do Ragnarok Offline, **Atacar monstro próximo** envia a ação à extensão do cliente desse perfil. O cliente usa a ação nativa de combate e informa o dano confirmado pelo jogo. Mantenha cada cliente em uma janela aberta. A ação nativa recusa páginas ocultas ou minimizadas e situações em que o jogo bloqueia o movimento.

**Iniciar caça** mantém o ataque contínuo do cliente no alvo atual enquanto ele estiver vivo. Quando o alvo some, o cliente procura outro nas proximidades. Sem alvo alcançável, percorre trechos curtos do mapa e verifica novamente. **Parar caça** encerra a busca e o envio de novas ações. Um ataque contínuo já aceito pelo jogo pode terminar o combate atual.

Durante a caça, a extensão usa a coleta automática do Ragnarok Offline. Ao parar a caça, ela desliga a coleta automática. O **Fluxo de Eventos** mostra separadamente os drops informados pelo servidor e as entradas de itens confirmadas pelo cliente.

Se a Torre perder contato com o jogo, a tela de ação pode reconectar automaticamente quando o mesmo cliente voltar a informar sua posição. As opções **Reconectar automaticamente** e **Retomar a caça após reconectar** são salvas por perfil. A caça só é retomada se estava ativa antes da interrupção. Durante a perda da conexão, **Cancelar retomada da caça** registra a interrupção para esse perfil. **Reconectar ao jogo** também pode ser usado manualmente e mantém a caça desligada.

Abra `http://127.0.0.1:5174/?consulta` para consultar o registro salvo da conta de teste sem abrir o cliente. O indicador **LABORATÓRIO · SSE** mostra que o Core está enviando as atualizações. Se a conexão SSE cair, aparece **LABORATÓRIO · HTTP** e a Torre consulta os eventos a cada três segundos até o stream voltar. **Atualizar consulta** força uma leitura manual. Os controles de sequência e a aplicação de regras ficam desabilitados nesse modo.

O Controle de Monstros lista os mapas da configuração do laboratório consultada na inicialização do Core. A contagem vem do catálogo estático. Um mapa com zero indica ausência de monstros nesse catálogo.

O host de desenvolvimento escuta somente no próprio PC. Ele mantém um pool de até quatro conexões MariaDB e usa o perfil `crowerro-readonly.cnf` do laboratório para ler a view `crowerro_character_snapshot`. Por padrão, procura o laboratório em `../work/rathena-lab` a partir da raiz do CRowerRo. Use a variável `CROWERRO_LAB_DIR` para indicar outra pasta. O perfil de leitura fica na pasta do laboratório.

Cada etapa de habilidade e cada atalho periódico aceita **Sem alvo**, **Em mim** ou **No inimigo atual**. O atalho aponta para o slot F1–F9 da barra do jogo. Uma habilidade que exige clicar no chão precisa de outra forma de seleção. As mudanças são salvas por perfil e aplicadas após reiniciar a Torre e o jogo.

Para preparar o cliente offline com suporte à seleção de alvo, aplique `tools/torre-offline/patch-skill-target.py` à árvore roBrowserLegacy já preparada para Ragnarok Offline. Recompile `Online.js` e gere também suas versões Brotli e gzip para que o servidor de arquivos entregue o mesmo código em todos os formatos.

Para voltar à demonstração na mesma porta, abra `http://127.0.0.1:5174/?mock`.

## Ensaiar a entrada no servidor Rust

Abra `http://127.0.0.1:5174/?ensaio` e clique em **Testar entrada**. O Core atende as etapas de login, PIN, seleção por nome ou slot e entrada em um mapa sintético. Com os dados fictícios preenchidos, a Torre abre o snapshot do **Aprendiz Rust** em `campo_teste`. Troque o PIN ou o nome para verificar a recusa no ponto correto.

O ensaio roda na mesma porta local do Core e mantém sessões temporárias em memória. Ele funciona sem cliente de jogo ou banco do laboratório. As credenciais fictícias e o mapa sintético pertencem apenas ao ensaio.

### Ensaio de ataque no laboratório

Em uma instalação local com o perfil de leitura configurado, execute `pwsh -NoProfile -File core/lab/install-poring.ps1` para preparar o comando e instalar o roteiro. A instalação verifica se não há personagens conectados e reinicia apenas o servidor de mapas.

Com o **Aprendiz Lab** conectado em `prt_fild08`, clique em **Testar ataque a Poring**. A solicitação expira em poucos segundos. O roteiro do rAthena procura um Poring comum perto do personagem e pede um ataque normal. O console da Torre registra o envio da solicitação. O registro de execução fica no servidor de mapas. Use um cliente de laboratório autorizado, compatível com a versão do servidor.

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

- `seq`: contador monotônico (u64) do fluxo da sessão. A bridge aguarda o snapshot do handshake antes de aplicar eventos e descarta sequências já cobertas. Se aparecer um buraco, ela pede um snapshot e verifica novamente os eventos recebidos durante a espera.
- `ts`: epoch em **ms** (é o timestamp mostrado no console).
- O laboratório entrega o mesmo evento JSON v1 via `GET /core/events?after=<seq>`, com `profileId` opcional. O ID SSE é o `seq` do evento. O Core retoma de `Last-Event-ID` ao reconectar e mantém `session.poll` como fallback.
- Os comandos novos incluem `operationId` e `deadlineMs` dentro de `args`. O Core recusa a operação se o prazo passou ou se o cancelamento chegou antes dela. Se já estiver em andamento, `session.cancel` sinaliza a interrupção do trabalho que ainda aguarda no Core. Efeitos já concluídos permanecem.

**Comandos que o core precisa implementar**

| cmd | args | result |
|---|---|---|
| `session.hello` | `{ protocol: 1 }` | `{ protocol: 1, core: "nome/versão", snapshot: { seq, state } }` |
| `session.cancel` | `{ operationId, deadlineMs }` da operação original | `{ status }`: `cancelled`, `requested`, `finished` ou `expired` |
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

## Instalação em outro PC

Siga o [tutorial da Torre com Ragnarok Offline no Windows](INSTALACAO-OFFLINE.md).
