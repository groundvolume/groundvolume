# SPDX-FileCopyrightText: 2026 Groundvolume contributors
# SPDX-License-Identifier: AGPL-3.0-only
FROM node:22-slim

WORKDIR /app
ENV NODE_ENV=production

# Install dependencies first so this layer is cached until package files change.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src ./src

# Run as the unprivileged user that ships with the image. The embedded-database fallback writes to ./.data,
# so give that directory to the same user (production deployments should set DATABASE_URL instead).
RUN mkdir -p /app/.data && chown -R node:node /app/.data
USER node

EXPOSE 8787
CMD ["npx", "tsx", "src/server.ts"]
