FROM node:24-bookworm-slim AS dependencies

WORKDIR /app
COPY . .
RUN npm ci --omit=dev --workspace=@hrai/server --include-workspace-root=false --ignore-scripts

FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install --no-install-recommends --yes ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
ENV HRAI_PORT=8791
ENV HRAI_DATA_DIR=/data

COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/packages/hrai-server/package.json ./packages/hrai-server/package.json
COPY --from=dependencies /app/packages/hrai-server/src ./packages/hrai-server/src
COPY --from=dependencies /app/packages/hrai-server/content ./packages/hrai-server/content
# Admin scripts (invite, reset-password) run inside the container against its data.
COPY --from=dependencies /app/packages/hrai-server/scripts ./packages/hrai-server/scripts

EXPOSE 8791

CMD ["node", "--experimental-strip-types", "packages/hrai-server/src/main.ts"]
