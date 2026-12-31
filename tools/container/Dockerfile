# The place where UNS-XLS's checks run without opening a window on anyone's desktop:
# Linux, Node, the libraries Electron needs, and a virtual screen (Xvfb).
#
# Built and used by tools/container.mjs. Its build context is exactly three files
# (this one, package.json and package-lock.json), so nothing else in the project
# folder is ever sent to the container engine when the image is built.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      xvfb xauth \
      libgtk-3-0 libnss3 libasound2 libgbm1 libdrm2 libxkbcommon0 libcups2 \
      libatk1.0-0 libatk-bridge2.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
      libxss1 libxtst6 libpango-1.0-0 libcairo2 \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/*

USER node
WORKDIR /work

# The project's own development dependencies, for Linux. Electron's runtime does not
# come with the package; its own install command fetches and verifies it.
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --no-audit --no-fund \
 && npx --no-install install-electron \
 && npm cache clean --force
