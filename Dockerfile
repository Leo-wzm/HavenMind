FROM node:24-alpine AS deps
WORKDIR /srv
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --fetch-retries=3
FROM deps AS app
COPY app/ ./app/
COPY server/ ./server/
COPY content/ ./content/
COPY scripts/setup.ts scripts/index.ts scripts/mcp.ts ./scripts/
COPY assets/encoder/ ./assets/encoder/
COPY knowledge/v3/cards.json ./knowledge/v3/
COPY next.config.ts tsconfig.json ./
RUN test ! -e app/main.py && test ! -e app/__init__.py && test ! -e knowledge/v3/originals && test ! -e .env.local && test ! -e .runtime.env
RUN npm run build && chown -R node:node .next
COPY evaluation/integration/cache-check.ts ./evaluation/integration/
ENV NODE_ENV=production
USER node
EXPOSE 18083
CMD ["npm","start"]
