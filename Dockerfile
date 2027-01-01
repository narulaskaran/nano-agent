FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git jq poppler-utils python3 ripgrep sqlite3 tini util-linux \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY patches ./patches
RUN node patches/spectrum-imessage-revisions.mjs && node patches/spectrum-imessage-send-ids.mjs
COPY src ./src
COPY prompts ./prompts
COPY packs ./packs
COPY templates ./templates
COPY bin ./bin
COPY docker/entrypoint.sh /usr/local/bin/nano-entrypoint
RUN chmod 755 /usr/local/bin/nano-entrypoint /app/bin/* \
 && ln -s /app/bin/nano-tz /usr/local/bin/nano-tz \
 && ln -s /app/bin/nano-local /usr/local/bin/nano-local \
 && ln -s /app/bin/nano-decide /usr/local/bin/nano-decide \
 && for f in /app/packs/*/install.sh; do if [ -f "$f" ]; then bash "$f"; fi; done

ENV NANO_DATA_DIR=/data NODE_ENV=production NODE_NO_WARNINGS=1
VOLUME /data
ENTRYPOINT ["tini", "--", "nano-entrypoint"]
CMD ["node", "/app/src/index.ts"]
