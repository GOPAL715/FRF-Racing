# FRF Race — API + static game + WebSocket race server
# Deps (pg, ioredis) are only *used* when DATABASE_URL/REDIS_URL are set;
# without them the server runs on the JSON file + in-memory matchmaking.
FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json index.html style.css game.js sw.js privacy.html terms.html manifest.webmanifest icon.svg ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY client/ ./client/
COPY server/ ./server/
RUN rm -f server/data.json && mkdir -p server
EXPOSE 3000
CMD ["node", "server/server.js"]
