FROM node:20-alpine

WORKDIR /app

COPY package.json TelemetryServer.js store.js ./

EXPOSE 3001
CMD ["node", "TelemetryServer.js"]
