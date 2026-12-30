FROM oven/bun:1.5.0 AS build
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
COPY apps/server/package.json apps/server/
COPY apps/client/package.json apps/client/
COPY apps/admin/package.json apps/admin/
COPY apps/edge/package.json apps/edge/
COPY packages/acme/package.json packages/acme/
COPY packages/edge-link/package.json packages/edge-link/
COPY packages/openpgp/package.json packages/openpgp/
COPY packages/protocol/package.json packages/protocol/
COPY packages/smime/package.json packages/smime/
COPY packages/smtp/package.json packages/smtp/
COPY packages/storage/package.json packages/storage/
COPY packages/vault/package.json packages/vault/
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build:client && bun run build:admin

FROM oven/bun:1.5.0-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends bind9-dnsutils
COPY --from=build /app /app
RUN mkdir -p /data && chown 1000:1000 /data
ENV NODE_ENV=production \
    RABBITMAIL_HOST=0.0.0.0 \
    RABBITMAIL_PORT=3000 \
    RABBITMAIL_DATABASE_URL=sqlite:///data/rabbitmail.db \
    RABBITMAIL_STORAGE_PATH=/data/blobs \
    RABBITMAIL_CREDENTIAL_KEY_PATH=/data/credential.key \
    RABBITMAIL_CLIENT_DIR=/app/apps/client/dist \
    RABBITMAIL_ADMIN_DIR=/app/apps/admin/dist
USER 1000:1000
VOLUME /data
EXPOSE 3000 3080 3443 2525 2465 2587 2993 8026
WORKDIR /app/apps/server
CMD ["bun", "src/main.ts"]
