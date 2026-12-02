FROM mcr.microsoft.com/playwright:v1.65.2-noble

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js widget.js ./

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    BROWSER_CHANNEL=chromium

EXPOSE 8787

CMD ["node", "server.js"]