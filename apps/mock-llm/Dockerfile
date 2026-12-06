FROM node:22-alpine AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV CI=true
RUN npm install -g pnpm@11.22.0

FROM base AS builder
WORKDIR /app

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY apps/admin/package.json ./apps/admin/package.json
COPY apps/gateway/package.json ./apps/gateway/package.json
COPY apps/mock-llm/package.json ./apps/mock-llm/package.json

RUN pnpm install --frozen-lockfile

COPY apps/mock-llm ./apps/mock-llm
RUN pnpm --filter @llm-gateway/mock-llm build && \
    pnpm --filter @llm-gateway/mock-llm --prod --legacy deploy /app/deploy

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/deploy ./
USER node
EXPOSE 4000
CMD ["node", "dist/index.js"]
