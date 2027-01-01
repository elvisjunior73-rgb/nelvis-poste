FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && install -d -o node -g node /data
COPY server.js .
USER node
ENV HOST=0.0.0.0 PORT=3025 POSTE_DB=/data/poste.db
VOLUME /data
EXPOSE 3025 2525
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["node", "-e", "fetch('http://127.0.0.1:3025/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server.js"]
