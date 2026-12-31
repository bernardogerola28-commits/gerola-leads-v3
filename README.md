# GEROLA LEADS

## Rodar localmente

1. Instale Node.js 20 ou superior.
2. Execute `npm install`.
3. Copie `.env.example` para `.env` e preencha `DATABASE_URL`, `SESSION_SECRET`, `ADMIN_EMAIL` e `ADMIN_PASSWORD`. `CONTACT_EMAIL` identifica o aplicativo nas chamadas aos serviços OSM e `SEARCH_MIN_INTERVAL_MS` controla o intervalo mínimo (padrão: 1100 ms).
4. Execute `node --env-file=.env server.js`.
5. Abra `http://localhost:3000`.

## WhatsApp e filtro de site

- Empresas com site próprio são removidas. "Sem site" significa sem site cadastrado no OpenStreetMap: confirme antes de abordar.
- Leads salvos com site próprio ficam ocultos, mas continuam no banco.
- O link de WhatsApp só aparece quando a fonte confirma o número, ou quando você o preenche no lead.

## Testes

Execute `npm test`. Os testes simulam as respostas externas; eles não comprovam a disponibilidade dos serviços públicos nem substituem um teste real no Render.

## Pesquisa e disponibilidade

- O sistema mantém os 120 nichos cadastrados.
- As pesquisas Overpass são divididas em grupos menores, passam por uma fila global e alternam entre instâncias quando uma falha. Instâncias públicas não oferecem garantia de disponibilidade.
- Nominatim é usado primeiro para localizar a cidade; Photon é uma alternativa de geocodificação quando Nominatim falha. Photon não substitui Overpass como fonte de empresas.
- Resultados e geocodificações concluídos são armazenados em cache no PostgreSQL; requisições simultâneas idênticas compartilham a mesma operação. Respostas com falha não entram no cache.
- Se parte das consultas falhar, os resultados obtidos são preservados e a interface informa que a pesquisa foi parcial.
- Os dados dependem do que foi mapeado no OpenStreetMap. Ausência de resultado não prova que a empresa não exista; telefone, endereço e presença digital podem estar ausentes ou desatualizados.

## Render

O `render.yaml` configura o caminho de verificação `/healthz`. Configure `ADMIN_EMAIL`, `ADMIN_PASSWORD` e `CONTACT_EMAIL` no Render. O Blueprint também cria um PostgreSQL; confirme as condições e a validade do plano de banco escolhido antes de depender dele para guardar leads e cache. O plano gratuito de banco pode ter limitações e expiração.

Não há chave de API paga neste projeto. Para produção com volume comercial, não é seguro depender exclusivamente de instâncias públicas compartilhadas: considere hospedar sua própria instância Overpass/Photon ou contratar um provedor com limites e SLA conhecidos. Isso exige avaliação e autorização separada antes de adicionar qualquer serviço pago.
