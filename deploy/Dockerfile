# Runtime image only: web/dist and the bundled server are built on the PC.
FROM node:22-alpine
WORKDIR /app
COPY main.js ./
COPY public ./public
RUN mkdir -p /data && chown node:node /data
ENV NODE_ENV=production PORT=8787 PUBLIC_DIR=/app/public DATA_DIR=/data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:8787/health >/dev/null || exit 1
CMD ["node", "main.js"]
