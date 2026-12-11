# Agent Traces — ver o que os agentes do OpenCode estão a fazer

Página web local, ao estilo da vista de traces do Google Cloud Agent Engine, que mostra exactamente o que os agentes do OpenCode estão a fazer: que sessão está a correr, cada passo de LLM, cada chamada de ferramenta e cada subagente — quanto tempo demorou, tokens, custo, entradas, saídas e erros. Em direto enquanto corre, e também para sessões passadas.

## Como arrancar

Pré-requisitos: **Node 24** (ou superior) e o **OpenCode CLI 1.19.6** acessível (`opencode` no PATH). Sem dependências de runtime para instalar além das de desenvolvimento do repo (`npm install`).

```powershell
# Opção mais simples (Windows/PowerShell): compila, arranca escondido e abre o browser
.\scripts\start.ps1

# Opção manual:
npm run build
node src/server/main.ts            # http://127.0.0.1:4310
node src/server/main.ts --port 4310 --dir C:\caminho\do\projeto
# Com o registo de chamadas do proxy (T09): junta modelo real/fallback a cada passo
node src/server/main.ts --calls C:\caminho\do\proxy\calls.jsonl
```

- O servidor só escuta em `127.0.0.1:4310` (porta configurável com `--port`).
- Arranca o seu **próprio** `opencode serve` em `127.0.0.1:4311` com uma password aleatória (nunca aparece no browser nem nos registos). Como todas as instâncias do OpenCode partilham o mesmo armazenamento, vê também as sessões da extensão do VS Code e da CLI, com poucos segundos de atraso.
- `--dir` define o projeto predefinido; o seletor no topo muda de projeto sem reiniciar. O URL aceita `?dir=<pasta>&session=<id>`, para recarregar e manter a selecção (contrato estável para a extensão do VS Code).
- `--calls <ficheiro>` (sem caminho por omissão) lê o registo de chamadas do proxy (`calls.jsonl`, uma linha JSON por chamada LLM, incluindo o rodado `calls.jsonl.1`) e junta cada chamada ao passo correspondente: primeiro por id de sessão, depois por janela de tempo e modelo. Cada passo ganha modelo real, rota, fallback, latência e erro a montante; os passos em que o modelo real difere do pedido — ou houve fallback/nova tentativa — mostram um selo no trace. Ficheiro em falta ou ilegível: o trace funciona como antes, sem estes atributos. São lidos no máximo os últimos 50 MB, de forma incremental.

## O que cada parte do ecrã significa

- **Barra superior:** seletor de projeto e o indicador **Em direto / A ligar… / A reconectar… / Sem ligação**. Verde com ponto pulsante = ligado; laranja = a ligar ou a reconectar (com a contagem decrescente para a próxima tentativa).
- **Lista de sessões (esquerda):** só sessões-raiz, com título, agente, modelo, ponto de estado (animado em execução), tempo relativo (“há 3 min”), duração, tokens e custo. O selo “N subagentes” conta os descendentes; “a correr” aparece se algum subagente estiver em execução. Filtre por texto e por estado.
- **Área do trace (centro):** árvore de spans com indentação e recolher/expandir, e ao lado de cada linha a barra de tempo (waterfall) posicionada em relação ao início da sessão, com eixo de tempo no topo. Cores por tipo: sessão, turno, passo, ferramenta, subagente; vermelho = erro, âmbar = aviso (ex.: `bash` com código de saída ≠ 0), animado = em execução. Teclas: setas para mover, Enter/Espaço para expandir/recolher.
- **Painel de detalhes (direita):** atributos do span selecionado (tipo, estado, duração, início/fim, tokens, custo), entrada e saída em `<pre>` com botão Copiar, eventos (texto/raciocínio) e mensagem de erro quando existe.

## Atualizações em direto

A página subscreve `GET /api/live` (Server-Sent Events). O servidor pergunta ao OpenCode a cada 1,5 s enquanto houver clientes ligados e só envia novidades (lista de sessões e trace da sessão aberta), mantendo as linhas recolhidas, a selecção e o scroll. Se a ligação cair, a página volta a ligar sozinha com backoff exponencial (1 s, 2 s, 4 s … até 30 s); use o botão **Atualizar** para forçar uma nova leitura.

## Limites

- **Atraso de polling de alguns segundos:** a lista e o trace não são instantâneos; refletem o estado poucos segundos depois de ele acontecer (o servidor consulta o OpenCode de 1,5 em 1,5 s).
- Só sessões do **OpenCode 1.19.6** (API v1) com a mesma pasta de projeto; subagentes aninhados até profundidade 4.
- Entradas/saídas dos spans são truncadas a 20 000 caracteres.

## Desenvolvimento

```powershell
npm run typecheck   # tsc --noEmit (strict)
npm run build       # esbuild: web/app.ts -> public/app.js
npm test            # testes unitários (node:test)
# smoke contra servidor real (não corre no npm test); requer o modelo no formato provider/model:
#   $env:AGENT_TRACES_E2E_MODEL = "provider/model"; node test/e2e/live-smoke.mjs
```
