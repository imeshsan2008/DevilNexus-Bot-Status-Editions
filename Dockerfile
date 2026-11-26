FROM node:20-bookworm-slim

# Install ffmpeg and certificates
RUN apt-get update && \
    apt-get install -y --no-install-recommends ffmpeg ca-certificates && \
    rm -rf /var/lib/apt/lists/*

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies cleanly
RUN npm ci --omit=dev

# Copy project source files
COPY . .

# Create session directory
RUN mkdir -p /app/auth_info

# Set default environment
ENV NODE_ENV=production \
    AUTH_DIR=/app/auth_info

# Volume for session persistence
VOLUME ["/app/auth_info"]

# Run the bot
CMD ["npm", "start"]
