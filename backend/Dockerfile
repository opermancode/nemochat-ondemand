FROM node:20-alpine

# Create app directory
WORKDIR /app

# Install dependencies first (cached layer)
COPY package.json ./
RUN npm install --omit=dev

# Copy app source
COPY server.js ./
COPY public/   ./public/

# Expose chat port
EXPOSE 3000

# Health check — ECS uses this to decide when task is RUNNING
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/ || exit 1

CMD ["node", "server.js"]
