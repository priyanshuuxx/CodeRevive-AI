FROM node:24-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY . .
RUN DATABASE_URL=postgresql://unused:unused@localhost:5432/unused npm run prisma:generate
RUN npm run build:production && npm run check:server
EXPOSE 3001
CMD ["npm", "run", "server"]
