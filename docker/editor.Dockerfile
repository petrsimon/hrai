FROM node:24-bookworm-slim AS build

RUN apt-get update \
    && apt-get install --no-install-recommends --yes g++ make python3 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ARG HRAI_SERVER_URL=
ENV HRAI_SERVER_URL=${HRAI_SERVER_URL}
ENV NODE_ENV=production

COPY . .
RUN npm ci --include=dev
# Build workspace packages that scratch-gui consumes before compiling the playground.
RUN npm run build --workspaces --if-present

# Runs as an unprivileged user, so the public stack can start it with any UID and a read-only root.
FROM nginxinc/nginx-unprivileged:1.29-alpine

COPY docker/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /app/packages/scratch-gui/build/ /usr/share/nginx/html/
