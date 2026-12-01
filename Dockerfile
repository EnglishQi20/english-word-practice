FROM node:20-alpine

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

COPY web/package.json web/package-lock.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY web ./web
COPY data ./data

RUN mkdir -p export logs data/backup data/audio

EXPOSE 3000
CMD ["node", "web/server.js"]
