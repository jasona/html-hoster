FROM node:24-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js ./
COPY public ./public
COPY lib ./lib
COPY scripts ./scripts
COPY mcp ./mcp

ENV NODE_ENV=production
ENV DATA_DIR=/app/data
ENV PORT=3000
RUN mkdir -p /app/data /backups && chown node:node /app/data /backups && chmod 700 /app/data /backups
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=8s --start-period=60s --retries=3 CMD ["node", "scripts/healthcheck.js"]
CMD ["node", "server.js"]
