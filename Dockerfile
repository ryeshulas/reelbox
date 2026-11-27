FROM node:22-alpine
ENV NODE_ENV=production PORT=8788 PUBLIC_ROOT=/media/public PRIVATE_ROOT=/media/private CONFIG_DIR=/config
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p /config /media/public /media/private && chown node:node /config
USER node
EXPOSE 8788
VOLUME ["/config"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server.js"]
