# One image, four services: docker build --build-arg SERVICE=api|gateway|email|analytics
FROM node:22-slim AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter @platform/api exec prisma generate
FROM node:22-slim
RUN corepack enable && useradd -r -u 10001 app
WORKDIR /app
COPY --from=build --chown=app /app /app
ARG SERVICE
ENV SERVICE=${SERVICE} NODE_ENV=production
USER 10001
CMD ["sh","-c","cd services/$SERVICE && npx tsx src/main.ts"]
HEALTHCHECK CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4001)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
