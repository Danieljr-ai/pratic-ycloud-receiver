# Deploy do receiver na Render — passo a passo

> **Status:** pacote de deploy pronto, **nada foi deployado**. Este guia é para
> ser executado com a conta Render do Daniel. Nenhum segredo real está neste
> repositório — as chaves são preenchidas só no painel da Render.

## O que é isto

O `server.js` desta pasta recebe os eventos do WhatsApp da Pratic vindos da
YCloud (canal +55 98 99152-8900, já conectado) e classifica a mensagem
(nota → Liana, folha → Sol, recálculo → e-mail da Pratic, certificado →
fluxo Virttual com passo manual no grupo). Para a YCloud conseguir avisar
quando chega mensagem, o serviço precisa de uma **URL pública HTTPS sempre
ligada** — é isso que a Render vai fornecer.

## Antes de começar — o que o Daniel precisa ter

1. **Conta na Render** (ele já tem) e login no painel: https://dashboard.render.com
2. **Um repositório GitHub** para este código. Pergunta em aberto: o Daniel
   tem conta no GitHub? Se não tiver, criar uma em https://github.com/signup
   (gratuita). A Render só deploya a partir de um repo Git (GitHub, GitLab
   ou Bitbucket) — não dá para subir o código direto do computador.
3. **As credenciais da YCloud** (para preencher no passo 4):
   - `YCLOUD_SIGNING_SECRET` — aparece na página do Agente Externo na YCloud
     (ainda a criar: AI Agent → Create Agent → External Agent).
   - `YCLOUD_API_KEY` — chave da conta YCloud (Developers → API key; para
     revelar, a YCloud pede autenticação de dois fatores).
   - `YCLOUD_BOT_ID` — o ID do Agente Externo criado na YCloud.
   - ⚠️ O esqueleto atual do `server.js` só usa `YCLOUD_SIGNING_SECRET`.
     As outras duas já estão declaradas no `render.yaml` para a próxima
     etapa (ligar as respostas/encaminhamentos via API).

## Passo 1 — Subir o código para o GitHub

Na máquina onde está este código:

```bash
cd ~/workspace/goals/whatsapp-connection/receiver
git init
git add server.js package.json render.yaml .gitignore .env.example README.md DEPLOY_RENDER.md
git commit -m "Pratic YCloud webhook receiver — deploy Render"
git branch -M main
git remote add origin https://github.com/SEU-USUARIO/pratic-ycloud-receiver.git
git push -u origin main
```

> Crie antes o repositório vazio `pratic-ycloud-receiver` no GitHub (sem
> README, sem .gitignore). **Não** suba a pasta `data/` (logs) nem nenhum
> arquivo `.env` — o `.gitignore` já os exclui. Confira com
> `git status` antes do commit: só devem aparecer os arquivos listados acima.

## Passo 2 — Criar o serviço na Render (via Blueprint — recomendado)

1. No painel da Render, clique em **+ New → Blueprint**.
2. Conecte o GitHub (autorize o app da Render) e escolha o repositório
   `pratic-ycloud-receiver`.
3. Deixe o caminho do Blueprint como `render.yaml` (raiz do repo).
4. Clique em **Deploy Blueprint / Apply**. O Render vai pedir os valores
   das variáveis marcadas `sync: false`:
   - `YCLOUD_SIGNING_SECRET`
   - `YCLOUD_API_KEY`
   - `YCLOUD_BOT_ID`
5. Aguarde o primeiro build (alguns minutos) até o status ficar **Live**.

### Alternativa: criar manualmente (sem Blueprint)

Dashboard → **+ New → Web Service** → escolha o repositório, e preencha:

| Campo | Valor |
|---|---|
| Name | `pratic-ycloud-receiver` |
| Runtime / Language | Node |
| Build Command | `npm install` |
| Start Command | `npm start` |
| Compute plan | Free |
| Health Check Path | `/health` |

Depois, em **Environment**, adicione as 3 variáveis acima. O Blueprint é
preferível porque a configuração fica versionada no repo.

## Passo 3 — Pegar a URL pública

No painel do serviço, copie a URL pública, que termina em `.onrender.com`,
por exemplo:

```
https://pratic-ycloud-receiver.onrender.com
```

Teste no navegador ou com curl:

```bash
curl https://pratic-ycloud-receiver.onrender.com/health
# esperado: {"ok":true,"service":"pratic-ycloud-receiver",...}
```

A URL do webhook que vai para a YCloud é:

```
https://pratic-ycloud-receiver.onrender.com/webhook/ycloud
```

## Passo 4 — Cadastrar o webhook na YCloud

1. Na YCloud: **AI Agent → AI Agent → Create Agent → External Agent**.
2. Nome (ex.: `Muse Pratic`) e **Webhook URL**: a URL do passo 3
   (`.../webhook/ycloud`).
3. Salve, copie o **Bot ID** gerado e o **signing secret** — esses são o
   `YCLOUD_BOT_ID` e o `YCLOUD_SIGNING_SECRET` do passo 2 (se ainda não
   tiverem sido preenchidos, volte no serviço da Render em
   **Environment**, preencha e faça redeploy).
4. Em **WhatsApp Manager → WhatsApp accounts → número 98 99152-8900 →
   Inbox → Assignment**, atribua o Agente Externo criado.
5. Teste: mande uma mensagem de teste de outro número para o WhatsApp da
   Pratic e confira os logs do serviço na Render (**Logs**) e o arquivo
   de decisões. Só depois disso o fluxo está valendo.

## Limitações do plano Free — leia antes de ir para produção

Fonte: Render Docs — FAQ (https://render.com/docs/faq) e
“Your First Render Deploy” (https://render.com/docs/your-first-deploy).

1. **O serviço dorme após 15 minutos sem tráfego.** A próxima requisição
   demora cerca de 1 minuto para acordar o serviço (a Render mostra uma
   página de carregamento nesse meio-tempo). Planos pagos não dormem.
   Para um webhook de WhatsApp, isso significa: a primeira mensagem de
   um cliente depois de um período parado pode demorar ~1 minuto para
   ser respondida. A YCloud faz retentativas limitadas em caso de
   timeout, mas não conte com isso como garantia.
2. **Filesystem efêmero.** Por padrão, tudo que o serviço escreve em
   disco local é **perdido a cada redeploy ou restart** — e o sleep do
   plano free também reinicia a instância. Consequência direta aqui:
   - `data/dedupe.json` (controle de mensagens já processadas) **zera**
     a cada restart → uma mensagem que a YCloud reenviar após um restart
     pode ser processada duas vezes.
   - `data/events.jsonl` e `data/decisions.jsonl` (logs) **somem** a cada
     restart → não há histórico no Render.
   - Solução definitiva: guardar dedupe/logs fora do disco local
     (Render Postgres, Render Key Value, ou um banco externo). Disco
     persistente no Render só existe em plano pago e impede deploys sem
     downtime. **Não use o plano free como produção definitiva.**
3. **750 horas de instância free por workspace por mês.** Um serviço
   acordado o tempo todo consome ~720 h/mês; se esgotar, os serviços free
   são suspensos até o mês seguinte. Manter o serviço acordado com
   pings a cada 14 min gasta as horas do mesmo jeito.
4. **Sem domínio próprio no plano free** (só o `.onrender.com`) e a
   Render diz explicitamente para não usar instâncias free em produção.

**Recomendação:** use o plano free para validar o fluxo de ponta a ponta
e, se o fluxo funcionar, suba para o plano **Starter (US$ 7/mês)** — o
serviço não dorme mais. A dedupe/logs persistentes continuam pendentes
mesmo no Starter (precisam de Postgres/Key Value ou disco).

## Por que não há Dockerfile

Não é necessário. O serviço é Node puro, sem dependências externas
(`package.json` só tem o script `start`), e a Render tem runtime Node
nativo: ela instala e roda `npm install` + `npm start` direto do repo.
Um Dockerfile só adicionaria build, manutenção e outro lugar para dar
erro, sem nenhum benefício aqui.

Se um dia for preciso deployar uma imagem pré-construída sem Git, a
Render suporta: Dashboard → **+ New → Web Service → Existing Image**,
ou `runtime: image` no `render.yaml`
(fonte: https://render.com/docs/deploying-an-image). Mas para este
serviço o caminho Git + runtime Node é o mais simples — e mesmo a API da
Render para criar serviços (`POST https://api.render.com/v1/services`,
com API key criada em Account Settings → API Keys) exige um repositório
Git como fonte, exceto no caso de imagem pré-construída.

## Variáveis de ambiente (resumo)

| Variável | Onde obter | Obrigatória já? |
|---|---|---|
| `YCLOUD_SIGNING_SECRET` | Página do Agente Externo na YCloud | Sim — sem ela as assinaturas não são verificadas |
| `YCLOUD_API_KEY` | YCloud → Developers → API key | Na próxima etapa (respostas via API) |
| `YCLOUD_BOT_ID` | Agente Externo criado na YCloud | Na próxima etapa (respostas via API) |
| `PORT` | A Render injeta automaticamente | Não — o servidor já lê `$PORT` e escuta em `0.0.0.0` |

## Fontes (Render)

- FAQ — spin-down de 15 min, filesystem efêmero: https://render.com/docs/faq
- Your First Render Deploy — Git, Web Service, plano free: https://render.com/docs/your-first-deploy
- Web Services — deploy de repo Git ou imagem pré-construída: https://render.com/docs/web-services
- Deploy a Prebuilt Docker Image: https://render.com/docs/deploying-an-image
- Docker and image runtimes (`runtime: docker` / `runtime: image`): https://render.com/tutorials/advanced-blueprint-patterns/docker-and-image-runtimes
- The Render API — criar API key em Account Settings: https://render.com/docs/api
- API Keys — permissões e revogação: https://render.com/docs/api-keys
