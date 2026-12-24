FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY migrations ./migrations
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
# ffmpeg splits long session recordings before they are transcribed
RUN apk add --no-cache ffmpeg
EXPOSE 3010
CMD ["node", "dist/index.js"]
