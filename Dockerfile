# DULA STRIKE free-online server — Railway service root = server/free-online
FROM node:24-alpine
RUN apk add --no-cache su-exec
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY core.mjs store.mjs server.mjs backup.mjs docker-entrypoint.sh ./
# Railway injects PORT and RAILWAY_VOLUME_MOUNT_PATH (attach a Volume at /data).
# The server refuses to start in production without a durable DB path.
RUN mkdir -p /data && chown -R node:node /app /data && chmod +x docker-entrypoint.sh
ENTRYPOINT ["./docker-entrypoint.sh"]
CMD ["node", "server.mjs"]
