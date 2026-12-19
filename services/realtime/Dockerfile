# Build from the backend directory:  docker build -f services/realtime/Dockerfile .
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY services/realtime ./services/realtime
RUN npx tsc -p services/realtime/tsconfig.build.json

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist/realtime ./dist/realtime
COPY database/migrations ./database/migrations
COPY knexfile.js ./
USER node
EXPOSE 3005
HEALTHCHECK --interval=15s --timeout=5s CMD wget -qO- http://127.0.0.1:3005/health || exit 1
CMD ["node", "dist/realtime/src/server.js"]
