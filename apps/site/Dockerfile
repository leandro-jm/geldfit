# syntax=docker/dockerfile:1.7
# Build com o contexto na raiz do monorepo:  docker build -f apps/site/Dockerfile --build-arg SITE_URL=https://seudominio.com .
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
# Site estático: as URLs ficam gravadas no HTML, então entram como build args
ARG SITE_URL
ARG PUBLIC_APP_URL
ENV SITE_URL=$SITE_URL PUBLIC_APP_URL=$PUBLIC_APP_URL
RUN pnpm --filter @sf/site build

FROM nginx:1.29-alpine
COPY apps/site/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/site/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1/healthz >/dev/null || exit 1
