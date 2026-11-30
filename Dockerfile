FROM mcr.microsoft.com/playwright:v1.57.0-noble
WORKDIR /app
RUN npm install --no-audit --no-fund --save-exact playwright@1.57.0
COPY maps.mjs .
ENV NODE_ENV=production
USER pwuser
WORKDIR /tmp
CMD ["node", "/app/maps.mjs"]
