# The relay for any computer that runs Docker. See "Run it with Docker" in the README.

# The result is the same JavaScript for every processor, so this part always runs on the builder's own.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable && pnpm install --frozen-lockfile --ignore-scripts
COPY scripts/build-docker.mjs scripts/
COPY src src
RUN node scripts/build-docker.mjs && mkdir /data

FROM node:24-alpine
ENV NODE_ENV=production
COPY --from=build /build/dist/docker/ /app/
# No RUN from here on, so that an image for another processor needs no emulation.
COPY --from=build --chown=node:node --chmod=700 /data /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=1m --timeout=5s --start-period=10s --start-interval=1s \
  CMD ["node", "/app/relay.mjs", "health"]
CMD ["node", "/app/relay.mjs", "start"]
