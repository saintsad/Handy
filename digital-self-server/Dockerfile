FROM oven/bun:1-alpine

WORKDIR /app
COPY package.json tsconfig.json ./
COPY src ./src

ENV PORT=8790
ENV HOST=0.0.0.0
ENV DATA_DIR=/data

VOLUME ["/data"]
EXPOSE 8790

CMD ["bun", "src/server.ts"]
