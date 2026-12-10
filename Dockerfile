# FRF Race — API + static game + WebSocket race server (zero npm dependencies)
FROM node:24-alpine
WORKDIR /app
COPY package.json index.html style.css game.js privacy.html terms.html ./
COPY server/ ./server/
RUN rm -f server/data.json && mkdir -p server
EXPOSE 3000
CMD ["node", "server/server.js"]
