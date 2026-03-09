FROM apify/actor-node-playwright-chrome:20

COPY package*.json ./

RUN npm install --include=dev

COPY . .

RUN npx tsc

COPY README.md ./
CMD ["node", "dist/main.js"]
