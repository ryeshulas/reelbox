FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 MEDIA_ROOT=/media CONFIG_DIR=/config
WORKDIR /app
COPY package.json server.js ./
COPY public ./public
RUN mkdir -p /config /media && chown node:node /config
USER node
EXPOSE 8080
VOLUME ["/config"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["node", "server.js"]
