FROM node:22-alpine
RUN mkdir -p /data && chown node:node /data
WORKDIR /app
# .dockerignore lets in only package.json, LICENSE, the entrypoint, src, public, scripts, replay and
# studies, so the build works before replay/ or studies/ exist.
COPY . .
# Build from this folder: from a parent folder, COPY . . would also take that folder's .env and data.
# Stops the build if the context was not this folder, or an env file or data/ got past .dockerignore.
RUN test -f src/server.js && test -f package.json && test -z "$(find . -name '.env*' -o -name '*.env' -o -path ./data)" || { echo 'Stopped: build from the tollbooth folder, with no env file and no data/ in it.' >&2; exit 1; }
ENV HOST=0.0.0.0 PORT=3000 DATA_DIR=/data
VOLUME /data
EXPOSE 3000
# Starts as root to hand /data to the node user, then runs the command as node.
ENTRYPOINT ["/bin/sh", "/app/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]
