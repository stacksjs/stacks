ARG BUN_VERSION=1.4.4

# Keep the build and runtime distributions identical. Alpine avoids carrying
# Debian's package database and shell utilities into the production image.
FROM oven/bun:${BUN_VERSION}-alpine AS builder
WORKDIR /usr/src

# Copy source files
COPY ./app ./app
COPY ./config ./config
COPY ./docs ./docs
COPY ./dist ./dist
COPY ./tsconfig.json ./tsconfig.json

FROM oven/bun:${BUN_VERSION}-alpine AS release
WORKDIR /usr/src

# Copy built files from builder stage
COPY --chown=bun:bun --from=builder /usr/src/app ./app
COPY --chown=bun:bun --from=builder /usr/src/config ./config
COPY --chown=bun:bun --from=builder /usr/src/docs ./docs
COPY --chown=bun:bun --from=builder /usr/src/dist ./dist
COPY --chown=bun:bun --from=builder /usr/src/tsconfig.json ./tsconfig.json
COPY --chown=bun:bun ./storage ./storage

# Add storage volume for logs and other files
VOLUME ["/usr/src/storage"]

USER bun

ENV APP_ENV=production
ENV NODE_ENV=production

# Expose port and set healthcheck + entrypoint
EXPOSE 3000/tcp
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["bun", "run", "dist/index.js"]
