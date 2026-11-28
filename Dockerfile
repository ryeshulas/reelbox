FROM node:22-alpine
# ffmpeg: convert videos browsers can't play · exiftool: read "date taken" · vips + libheif: show HEIC photos
RUN apk add --no-cache ffmpeg exiftool vips-tools vips-heif libheif libde265 tzdata
# Intel Quick Sync (VAAPI) driver for hardware video conversion; x86 only
RUN if [ "$(apk --print-arch)" = "x86_64" ]; then apk add --no-cache intel-media-driver libva-utils; fi
ARG BUILD_SHA=
ENV BUILD_SHA=$BUILD_SHA
ENV NODE_ENV=production PORT=8788 PUBLIC_ROOT=/media/public PRIVATE_ROOT=/media/private CONFIG_DIR=/config
WORKDIR /app
COPY package.json server.js media.js immich.js convert.js ./
COPY public ./public
RUN mkdir -p /config /media/public /media/private && chown node:node /config
USER node
EXPOSE 8788
VOLUME ["/config"]
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "server.js"]
