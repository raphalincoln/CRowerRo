# Plano Diretor do CRowerRo

**Versão 0.1 · Marco M0 aprovado em 4 de dezembro de 2026 · Fase F1 liberada**

## 1. Instruções de trabalho

- Usar Rust como linguagem principal do Core. Preservar a interface atual em HTML, CSS e JavaScript e manter o simulador JavaScript disponível.
- Usar o código, o contrato da ponte e os requisitos aprovados como referência. Distinguir comportamento implementado, comportamento simulado e requisito pendente.
- Desenvolver de forma incremental e demonstrar uma capacidade testável ao fim de cada sprint. Vincular requisitos a entregáveis, testes e evidências.
- Iniciar a implementação somente após aprovação explícita deste plano. Registrar e submeter à aprovação mudanças relevantes de arquitetura, escopo, contrato ou comportamento da UI.
- Validar primeiro no simulador e depois no laboratório local sob nosso controle. A integração com servidores externos fica para avaliação individual após o MVP, por interfaces documentadas e com autorização.
- Manter o HTML avulso fora do escopo de desenvolvimento. Usar os arquivos separados da interface como fontes do projeto.

## 2. Estado atual

| Área | Disponível | Lacuna |
|---|---|---|
| Interface e ponte | Torre de Controle, `js/core/CoreBridge.js`, envelopes JSON v1, timeout, handshake e recuperação por snapshot. | Host desktop e Core Rust compatível. Validar atrasos e eventos durante a ressincronização. |
| Acesso | Perfil simulado com login, senha, ADF variável, PIN opcional e personagem por nome ou slot. Login e seleção de personagem podem ser salvos no navegador. | Sessão local, seleção validada e tratamento de credenciais e desconexões. A tela atual usa dados fictícios. |
| Estado e catálogo | Painéis de agente e personagem, mapa, console e catálogo derivado do rAthena. Controle de mapa, monstros, prioridades e drops. | Separar catálogo de estado ao vivo. Identificar a origem de cada métrica e o significado dos controles em cada ambiente. |
| Estratégias | Editor de habilidade, nível, repetição e ataque normal. Biblioteca no navegador. Ações visíveis: Atacar, Ignorar e Usar estratégia. | IDs e revisões persistentes no Core. Hoje o mock recebe cópias de estratégias e aceita regras, sem executar a sequência configurada. |
| Sequências | Iniciar, pausar, parar e reiniciar no mock. Injeção de falha e perda de eventos para demonstração. | Retomada explícita, cancelamento, reconciliação de ação em trânsito e execução local confirmada. |
| Ambiente e Git | Rust e Cargo funcionam no Windows. A base no GitHub é o commit `fd1d2b2`. | O repositório ainda não contém um Core Rust. O empacotamento HTML anterior fica fora da base deste plano. |

Referências internas: [README](README.md), [CoreBridge](js/core/CoreBridge.js), [store da UI](js/core/store.js), [mock](js/mock/mockNativeCore.js), [controle de monstros](js/ui/MonsterControl.js) e [editor de estratégias](js/ui/MonsterStrategies.js).

## 3. Arquitetura proposta

```mermaid
flowchart LR
    UI["UI JavaScript"] <--> B["CoreBridge · JSON v1"]
    B <--> H["Host desktop · Tauri"]
    H <--> C["Core Rust"]
    C <--> P["Perfis, estratégias e regras"]
    C <--> A["Adaptadores"]
    A <--> M["Simulador Rust"]
    A <--> L["Servidor local"]
    UI -. "demonstração" .-> J["Simulador JavaScript"]
```

| Alternativa | Avaliação |
|---|---|
| Tauri e IPC nativo | Primeira opção para reaproveitar a UI como aplicação Windows. Validar o WebView, permissões e ida e volta de comando e evento antes de consolidar. |
| Processo Rust com IPC | Útil para isolamento e reinício independente. Custa supervisão de processo, framing, tratamento de encerramento e reconexão. Prever um executável de teste sem UI. |
| WebSocket | Útil quando existir um cliente separado no navegador. Exige porta, autenticação local, validação de origem e recuperação de conexão. Postergar. |
| Node-API | Válido com um host Node ou Electron. Introduz addon por plataforma e dependência de Node no host. Reavaliar apenas se houver requisito de Electron. |
| UniFFI | Reavaliar se houver clientes que precisem de bindings para chamar o Core diretamente. A ponte atual usa JSON. |

O workspace proposto tem duas crates, `crates/core` para domínio, contratos e testes, e `crates/desktop` para Tauri, ponte e distribuição Windows. Preservar `index.html`, `css/`, `js/` e `data/`. Reservar `environments/local/` para instruções e cenários, `docs/` para contratos, decisões e evidências, e `scripts/` para verificações reproduzíveis. Criar essa estrutura após a aprovação.

| Módulo | Responsabilidade |
|---|---|
| API | Validar e traduzir mensagens, correlacionar respostas e publicar eventos compatíveis com a UI. |
| Sessão | Perfis de ambiente e personagem, conexão, desconexão, expiração e proteção de credenciais. |
| Estado do mundo | Fonte consistente de personagem, mapa, vitais e entidades observadas. Projeções alimentam UI e decisão. |
| Estratégias | Receitas com ID, nome, revisão, etapas e limites. Regras de monstros apontam para o ID. Uma execução usa a revisão capturada ao iniciar. |
| Decisão | Filtrar alvos e gerar uma intenção determinística e explicável. Separar seleção de alvo da execução de etapas. |
| Sequências | Controlar início, pausa, retomada, parada, confirmação, timeout e cancelamento. Interromper quando o resultado de uma ação em trânsito for incerto. |
| Adaptadores | Traduzir dados e declarar capacidades de simulação, catálogo, sessão, leitura e execução. Retornar erro explícito para capacidade ausente. |
| Configuração | Persistência versionada, gravação atômica, migração e recuperação. Avaliar SQLite se histórico ou concorrência justificarem. |
| Runtime e diagnóstico | Coordenar eventos, filas limitadas, relógio, logs estruturados, métricas e desligamento. |

Usar runtime híbrido como proposta. Comandos e alterações de estado são orientados a eventos. Atualizações periódicas ficam para telemetria e tarefas temporizadas. Avaliar Tokio e usar os 10 Hz do mock apenas como ponto de partida medido. Injetar relógio, latência, perda de eventos e desconexão para testes reproduzíveis.

Começar a decisão por filtros verificáveis, prioridade e desempate estável. A fórmula anterior para experiência, distância e HP precisa de confirmação. Se aprovada, normalizar os fatores na mesma escala, documentar pesos, valores ausentes e extremos, proteger divisão por zero e desempatar por critérios estáveis. A primeira estratégia executável deve permitir repetir uma habilidade e depois atacar normalmente em cenário controlado.

## 4. Contrato da UI

| Mensagem | Campos |
|---|---|
| Comando | `{v, kind: "command", id, cmd, args}` |
| Resposta | `{v, kind: "response", id, ok, result}` ou `error: {code, message}` |
| Evento | `{v, kind: "event", seq, ts, type, data}` |

- Preservar `window.nativeCore.postMessage(json)` e `window.nativeCore.onMessage(callback)` na fronteira da UI.
- `session.hello` negocia a v1 e retorna `{protocol, core, snapshot: {seq, state}}`. `state.snapshot` retorna `{seq, state}`. Emitir um cursor coerente com o estado e testar a ordem de eventos na recuperação.
- Inventariar `sequence.start`, `sequence.pause`, `sequence.stop`, `system.reset`, `strategy.apply`, `world.listMaps`, `world.mapMonsters`, `world.source` e `monsters.apply`. A matriz global e as regras por mapa são configurações distintas.
- Preservar `system:state`, `character:status`, `agent:status_update`, `agent:action_completed`, `world:nodes`, `strategy:applied`, `monsters:applied` e `log:entry`.
- Aprovar campos e semântica de sessão local, seleção de personagem, retomada e persistência antes de adicionar seus comandos. Usar campos opcionais para alterações compatíveis e negociar nova versão para mudanças incompatíveis.
- Fixar amostras JSON para erros e sucesso. Limitar tamanho de mensagens, validar argumentos e manter IDs e sequências na faixa de inteiros seguros do JavaScript.

## 5. Ambientes e MVP

- **Mock JavaScript:** demonstração e regressão visual da interface.
- **Simulador Rust:** testes determinísticos de contratos, relógio, estratégias e falhas.
- **Laboratório local:** principal ambiente de integração e aceite. Avaliar rAthena primeiro pela origem do catálogo existente. Avaliar Hercules se o primeiro não oferecer as capacidades documentadas necessárias. Fixar versão, dados e um cenário com conta descartável, personagem, mapa, monstros, habilidades, atributos, vitais, inventário e equipamento de referência. Demonstrar leitura de estado e confirmação de uma ação antes de ampliar o adaptador.
- **Ambientes externos:** avaliar autorização, contrato e capacidades por ambiente após o MVP.

O MVP inclui UI conectada ao Core Rust, sessão local, configuração persistente, catálogo, regras por monstro, estratégias reutilizáveis, seleção determinística, execução sequencial, eventos, tratamento de erros e documentação. A coleta automática, navegação avançada, reparo automático, múltiplas sessões, pontuação ponderada e compatibilidade oficial ficam fora do aceite obrigatório. Preservar os controles visuais e documentar a capacidade de cada ambiente.

## 6. Requisitos e rastreabilidade

Cada fase F corresponde à sprint S e ao marco M de mesmo número. Must é obrigatório, Should é importante, Could é desejável e Won’t fica fora do MVP.

| ID | Requisito e origem | Prioridade | Módulo e fase | Aceite |
|---|---|---|---|---|
| R01 | Core Rust conectado à UI por JSON v1 · pedido | Must | API e host · F1 | T1 · handshake, snapshot, resposta e evento compatíveis. |
| R02 | Preservar mock JS e disponibilizar simulação Rust · pedido | Must | Adaptadores · F2 | T2 · entradas e semente iguais reproduzem eventos e estado final. |
| R03 | Laboratório local reproduzível · pedido | Must | Infraestrutura · F3 | T3 · instalação limpa recria o cenário e demonstra uma ação confirmada. |
| R04 | Sessão, nome ou slot, vitais, mapa e desconexão · pedido e UI | Must | Sessão e estado · F3/F5 | T3/T6 · personagem correto e interrupção segura em desconexão. |
| R05 | Proteção de senha, PIN e ADF variável · pedido | Must | Sessão e diagnósticos · F3/F6 | T3/T7 · renovação quando aplicável e ausência de segredos em evidências. |
| R06 | Catálogo e regras por monstro com as três ações visíveis · UI | Must | API e configuração · F2/F4 | T1/T4 · consulta de catálogo, revisão confirmada e regras restauradas. |
| R07 | Estratégias nomeadas e reutilizáveis · pedido | Must | Estratégias · F4 | T4 · dois monstros usam a mesma referência e a revisão nova vale na próxima execução. |
| R08 | Seleção determinística, repetição, pausa, retomada, parada · pedido | Must | Decisão e sequências · F2/F5 | T5/T6 · ordem reproduzível e nenhuma ação nova após cancelamento. |
| R09 | Persistência versionada de configurações · pedido | Must | Configuração · F4 | T4 · migrar, reabrir e recuperar sem perda silenciosa. |
| R10 | Limites de concorrência, duração, memória e filas · derivado | Must | Runtime · F2/F6 | T5/T7 · limites homologados e sem crescimento sustentado nas condições do cenário. |
| R11 | Correlacionar comandos, sequências e falhas · pedido | Must | Eventos · F1/F6 | T1/T7 · reconstruir execução e recuperação pelos registros. |
| R12 | Preservar painéis, acesso, matriz, filtros, drops e console · pedido e UI | Must | Interface · F1/F6 | T8 · roteiro visual aprovado nos modos aplicáveis. |
| R13 | Build, CI, contrato e guia reproduzíveis · pedido | Must | Engenharia · F1/F7 | T9 · versão validada a partir de instalação limpa. |
| R14 | Exportar e importar configuração sem segredos · pedido | Should | Configuração · F4/F7 | T4 · arquivo válido recompõe perfil e erro preserva dados atuais. |
| R15 | Pontuação por experiência, distância e HP · proposta | Could | Decisão · F5 ou pós-MVP | T5 · normalização, extremos e desempates aprovados. |
| R16 | Compatibilidade externa · avaliação futura | Won’t | Adaptadores · pós-MVP | Autorização, contrato e validação definidos por ambiente. |

## 7. Fases, sprints e marcos

Sprints de uma a duas semanas são uma proposta inicial. As faixas abaixo são estimativas em dias-pessoa, sem compromisso de calendário. Confirmar capacidade e recalibrar após a ponte e a prova de integração local.

| Fase · sprint · marco | Entrega e tarefas | Dependências e risco | Evidência para fechar | Complexidade · dias-pessoa |
|---|---|---|---|---|
| F0 · S0 · M0 Plano aprovado | Consolidar escopo, contrato e decisões. | Risco de adotar hipótese como requisito. | Plano aprovado, baseline e backlog inicial registrados. | Média · 2–4 |
| F1 · S1 · M1 UI ligada ao Rust | Fundação Cargo, fixtures v1, prova Tauri e CI. | M0. Risco de incompatibilidade do WebView ou transporte. | Torre recebe snapshot, envia comando e recebe evento. T1 e parte de T9. | Média · 4–7 |
| F2 · S2 · M2 Simulador Rust operacional | Estado, relógio, catálogo, eventos e sequência simulada. | Contrato de F1. Risco de divergência entre mocks. | Demonstração com controle de sequência e recuperação após lacuna. T1/T2/T5. | Alta · 4–8 |
| F3 · S3 · M3 Laboratório e sessão validados | Fixar emulador, preparar dados e provar leitura e ação. | M0 para preparação, contrato de F1 para integração. Risco de capacidade ausente. | Cenário local reproduzível, sessão, vitais e confirmação de uma ação. T3. | Alta · 5–10 |
| F4 · S4 · M4 Configuração persistente | Perfis, estratégias, referências, revisões e migração. | API de F1 e semântica aprovada. Risco de perda em migração. | Restaurar regras de dois monstros com a mesma estratégia. T4. | Alta · 4–8 |
| F5 · S5 · M5 Fluxo integrado | Ligar decisão, executor, sessão e regras ao cenário local. | M2/M3/M4. Risco de confirmação duplicada ou incerta. | Habilidade e ataque na ordem, com pausa, retomada e parada. T5/T6. | Alta · 5–10 |
| F6 · S6 · M6 Estabilidade comprovada | Carga, desconexão, recuperação, segurança e regressão UI. | M5. Risco de falhas intermitentes e limites inadequados. | Relatório com métricas e limites aprovados, regressão e evidências. T7/T8. | Alta · 4–8 |
| F7 · S7 · M7 MVP homologado | Empacotar, executar roteiro limpo e revisar a matriz. | M6. Risco de diferença entre máquinas. | Release identificado, instalação reproduzida e todos os Must comprovados. T9. | Média · 2–5 |

**Caminho crítico:** aprovar o plano, validar o contrato e o transporte, comprovar capacidade local, integrar a execução, testar estabilidade e homologar. A preparação do laboratório, documentação de contratos e persistência podem avançar em paralelo após definir as interfaces necessárias.

**Backlog prioritário:** conectar UI e Core Rust, recuperar lacunas, abrir sessão local, salvar uma estratégia para dois monstros, executar e interromper uma sequência e reproduzir o fluxo em instalação limpa. Ao fechar cada sprint, registrar planejado, entregue, testes, evidências, pendências, débitos, impactos e próxima entrega.

## 8. Plano de testes

| ID | Teste e ambiente | Aprovação e evidência |
|---|---|---|
| T1 | Contrato e integração automatizados com fixtures, mock e host Rust. Cobrir versão, IDs, erros, duplicatas e lacunas. | Envelopes compatíveis e estado reconciliado. Guardar fixtures e relatório de CI. |
| T2 | Componentes e simulação automatizados com semente e relógio fixos. Induzir atraso, perda e desconexão. | Mesma ordem de decisões e estado final. Guardar trilha de eventos. |
| T3 | Sessão e segurança no laboratório com contas descartáveis. Testar nome, slot, falha, expiração e encerramento. | Sessão correta, ação confirmada e ausência de segredos em logs ou configuração. Guardar roteiro e evidências redigidas. |
| T4 | Persistência e migração automatizadas com dados antigos, inválidos e gravação interrompida. | Restaurar dados e referências, rejeitar operação inválida e recuperar sem perda silenciosa. Guardar amostras e relatório. |
| T5 | Decisão e sequência automatizadas. Cobrir empate, alvo perdido, repetição, pausa, cancelamento e confirmação tardia. | Ordem correta, sem ações novas após cancelamento e sem duplicação. Guardar transições. |
| T6 | Ponta a ponta em servidor local com personagem e monstros de referência. Automatizar o que for reproduzível e validar o restante na UI. | Estado coerente, confirmação da ação e interrupção segura. Guardar log correlacionado e demonstração. |
| T7 | Concorrência, carga, segurança e resistência automatizadas. Medir p50/p95, CPU, memória, fila e recuperação. | Cumprir os limites aprovados. Começar com 30 minutos e estender até 12 horas se necessário para avaliar crescimento ou falhas de ciclo longo. Guardar séries de métricas. |
| T8 | Regressão visual e usabilidade no mock e host com roteiro manual e automação aplicável. | Painéis, teclado, controles e mensagens preservados. Registrar diferenças aprovadas. |
| T9 | CI e homologação manual em checkout e instalação limpos. | Build, testes e roteiro reproduzíveis. Guardar versão, matriz preenchida e relatório. |

**Conclusão do MVP:** selecionar personagem local na UI conectada ao Rust, aplicar uma única estratégia a dois monstros, recuperar as regras após reinício, executar habilidade e ataque, pausar, retomar, parar e observar eventos e falhas. O mock deve continuar disponível. A versão precisa de CI aprovada, evidências para todos os Must, limites de desempenho acordados, documentação reproduzível e zero defeitos críticos em aberto.

## 9. Segurança e engenharia

- Tratar ADF como temporário e solicitar um novo código quando necessário. Manter senha e PIN no caminho mínimo em memória. Se aprovado, usar armazenamento seguro do Windows para lembrar credenciais. Excluir segredos de logs, snapshots, telemetria, arquivos de configuração e exportações.
- Validar entradas, restringir comandos da ponte, limitar filas, repetições e duração, registrar falhas e encerrar tarefas de modo coordenado. Usar dados fictícios e isolamento no laboratório.
- Trabalhar em branches curtas, commits verificáveis e revisão antes de integrar na `main`. Fixar o ambiente de CI, manter `Cargo.lock`, rodar `cargo fmt --check`, Clippy, testes Rust e regressão do contrato JS. Revisar dependências e vulnerabilidades antes do release.
- Versionar aplicação e protocolo separadamente. Documentar decisões arquiteturais, mudanças, migrações, evidências, débitos e limitações conhecidas.

| Risco | Probabilidade / impacto | Áreas e fases | Mitigação e contingência |
|---|---|---|---|
| K1 · divergência do contrato | Alta / alta | API e host · F1/F2 | Fixtures e recuperação por snapshot. Usar o mock como referência durante a correção. |
| K2 · integração local insuficiente | Média / alta | Adaptadores · F3/F5 | Provar capacidades antes do desenvolvimento completo. Avaliar o segundo emulador ou revisar o cenário com aprovação. |
| K3 · resultado incerto ou ação duplicada | Média / alta | Executor · F5/F6 | Testar confirmação tardia, reconciliar ações em trânsito e parar em estado explícito se necessário. |
| K4 · exposição de credenciais | Média / alta | Sessão e diagnóstico · F3/F6 | Minimizar circulação, testar rastros e bloquear release até corrigir vazamentos. |
| K5 · sobrecarga de filas ou UI | Média / alta | Runtime · F2/F6 | Limitar filas e agregar telemetria, preservando eventos essenciais. |
| K6 · regra quebrada por revisão ou migração | Média / média | Configuração · F4/F5 | IDs e revisões, validação de referências, gravação atômica e recuperação. |
| K7 · controle visual vira escopo implícito | Alta / média | Produto e UI · F0/F7 | Mapa de capacidades e aprovação explícita antes de ampliar o aceite. |
| K8 · release irreproduzível | Média / alta | CI e ambiente · F1/F7 | Fixar versões, homologar em instalação limpa e voltar à combinação validada se necessário. |

## 10. Decisões pendentes

1. **D1 · Antes de F1.** Aprovar a prova de conceito com Tauri e JSON v1. Consolidar o host após o teste.
2. **D2 · Até F3.** Confirmar emulador, versão, interface documentada e cenário local mínimo.
3. **D3 · Antes de validar a sessão.** Definir requisitos de login, PIN, ADF, nome e slot no laboratório, além da política de persistência.
4. **D4 · Antes de F4/F5.** Aprovar semântica de revisão, pausa, retomada, cancelamento e perda de alvo.
5. **D5 · Antes de F6.** Aprovar limites de desempenho após medições iniciais e decidir a duração do teste prolongado.
6. **D6 · Na aprovação e após F3.** Alinhar capacidade, estimativas, significado dos controles visuais e necessidade de pontuação ponderada.

No pós-MVP, avaliar navegação, coleta, condições de estratégia mais completas, histórico, novos adaptadores e distribuição ampliada. Cada item precisa de caso de uso, contrato, testes e aprovação próprios.

**Próximo marco (M1):** demonstrar a UI conectada ao Core Rust com handshake, snapshot, resposta e evento em JSON v1. A escolha definitiva do host depende da prova de conceito.

**Laboratório local:** rAthena e MariaDB foram iniciados e verificados em `127.0.0.1`. O aceite de M3 ainda depende do teste com cliente compatível e da confirmação de uma ação no cenário.
