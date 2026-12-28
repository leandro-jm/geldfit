# syntax=docker/dockerfile:1.7
FROM node:24-alpine AS build
WORKDIR /repo
ENV CI=1 PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN corepack enable && corepack prepare pnpm@11.5.1 --activate
# Etapas iguais nos quatro Dockerfiles (api, worker, web, site): o BuildKit executa uma vez só.
# O download depende apenas do lockfile; mudança de código reaproveita o cache e não usa a rede.
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --offline
RUN pnpm --filter @sf/api build
# Só dependências de produção, nas versões do lockfile e sem rede. Não use `pnpm deploy --legacy`:
# ele ignora o lockfile e consulta o registro npm de novo para cada pacote.
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
  && pnpm install --frozen-lockfile --offline --prod --filter @sf/api

FROM node:24-alpine
ENV NODE_ENV=production TZ=America/Sao_Paulo
WORKDIR /app
RUN addgroup -S app && adduser -S app -G app && mkdir -p /data/files && chown app:app /data/files
COPY --from=build --chown=app:app /repo/node_modules ./node_modules
COPY --from=build --chown=app:app /repo/apps/api/node_modules ./apps/api/node_modules
COPY --from=build --chown=app:app /repo/apps/api/package.json ./apps/api/
COPY --from=build --chown=app:app /repo/apps/api/dist ./apps/api/dist
WORKDIR /app/apps/api
USER app
EXPOSE 4100
CMD ["node", "dist/main.js"]
