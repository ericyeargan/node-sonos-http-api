# Build of node-sonos-http-api with the Apple Music account-serial (sn) fix
# (see fix/account-serial-fallback). node engines require <23; the project has
# no native modules, so a plain alpine node image needs no build toolchain.
#
# settings.json is NOT baked in — bind-mount one at /app/settings.json to supply
# the account-serial override: { "accounts": { "apple": "<sn>" } }.
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY . .

EXPOSE 5005
CMD ["node", "server.js"]
