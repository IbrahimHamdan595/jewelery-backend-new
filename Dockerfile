FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src src
RUN npm run build

FROM node:26-bookworm-slim
ENV HOST=0.0.0.0 PORT=10000 UV_THREADPOOL_SIZE=16 PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
COPY package.json package-lock.json ./
# tini is PID 1 (reaps Chromium's zombies, forwards SIGTERM); fontconfig gives fc-list for the smoke check.
RUN npm ci --omit=dev \
  && npx playwright-core install --with-deps --only-shell chromium \
  && apt-get update \
  && apt-get install -y --no-install-recommends fonts-noto-core fontconfig tini \
  && rm -rf /var/lib/apt/lists/* \
  && npm cache clean --force \
  && chmod -R a+rX /ms-playwright
COPY --from=build /app/dist dist
# The start-up schema check reads drizzle/meta/_journal.json.
COPY drizzle drizzle
USER node
EXPOSE 10000
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
