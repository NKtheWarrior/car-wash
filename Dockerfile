# App-only image — runs the API (:4000) AND the web app (:3000) in one
# container. Postgres and Mosquitto are NOT included; point DATABASE_URL and
# MQTT_URL at wherever you run them.
#
#   docker build -t carwash-app --build-arg NEXT_PUBLIC_API_URL=http://localhost:4000 .
#   docker run -d --name carwash-app --env-file .env -p 4000:4000 -p 3000:3000 carwash-app
#
# Ports come from API_PORT / WEB_PORT (defaults 4000 / 3000).
#
# Or use docker-compose.app.yml. If Postgres/MQTT run on the Docker host, use
# `host.docker.internal` (not 127.0.0.1) in DATABASE_URL / MQTT_URL.
FROM node:20-bookworm-slim

# Prisma needs OpenSSL at runtime to pick its query engine.
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

# pnpm via corepack (version is pinned by package.json#packageManager).
RUN corepack enable

WORKDIR /app

# Copy the whole workspace (the .dockerignore trims node_modules, android, firmware, …).
COPY . .

# Install all deps (tsx is a devDependency and is required to run the API).
RUN pnpm install --frozen-lockfile

# Generate the Prisma client (no DB connection needed for `generate`).
RUN pnpm --filter @car-wash/db generate

# NEXT_PUBLIC_API_URL is inlined into the client bundle at BUILD time — it must
# be the API URL as the *browser* sees it.
ARG NEXT_PUBLIC_API_URL=http://localhost:4000
ENV NEXT_PUBLIC_API_URL=${NEXT_PUBLIC_API_URL}
ENV NODE_ENV=production

RUN pnpm --filter @car-wash/web build

# Strip CRLF in case the script was checked out on Windows.
COPY docker/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/entrypoint.sh && chmod +x /usr/local/bin/entrypoint.sh

# Defaults — override at runtime with API_PORT / WEB_PORT.
ENV API_PORT=4000
ENV WEB_PORT=3000
EXPOSE 4000 3000
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
