FROM node:22.23.4-alpine
WORKDIR /app
# ffmpeg: one normalising transcode per recording (MP4 master + HLS ladder + poster).
RUN apk add --no-cache ffmpeg
COPY package.json package-lock.json ./
# Full install: the app runs TypeScript through tsx (a devDependency).
RUN npm ci --no-audit --no-fund && npm cache clean --force
COPY . .
RUN mkdir -p /tmp/wc-transcode && chown node /tmp/wc-transcode
ENV WC_TRANSCODE_DIR=/tmp/wc-transcode
USER node
EXPOSE 3150
CMD ["node_modules/.bin/tsx", "src/server.ts"]
