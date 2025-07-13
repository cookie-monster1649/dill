# 🐳 Docker Deployment for Dill Bot

This directory contains everything needed to run Dill Bot in Docker containers.

## Quick Start

### Prerequisites
- Docker and Docker Compose installed
- Slack app configured with tokens

### 1. Set up environment variables
```bash
# Copy the example environment file
cp .env.example ../.env

# Edit with your Slack tokens
nano ../.env
```

### 2. Create data directory and migrate existing data
```bash
# Create data directory
mkdir -p ../data

# Copy existing JSON files to data directory (if they exist)
cp ../configs.json ../data/ 2>/dev/null || echo "No existing configs.json"
cp ../rotations.json ../data/ 2>/dev/null || echo "No existing rotations.json"
cp ../activestate.json ../data/ 2>/dev/null || echo "No existing activestate.json"
```

### 3. Build and run
```bash
# Production deployment
docker-compose up -d

# Development deployment (with source code mounting)
docker-compose -f docker-compose.dev.yml up -d

# Or using npm scripts from project root
npm run docker:compose
```

### 4. Check status
```bash
# View logs
docker-compose logs -f

# Check container health
docker-compose ps
```

## Available Commands

### From docker/ directory:
```bash
# Production deployment
docker-compose up -d

# Development deployment
docker-compose -f docker-compose.dev.yml up -d

# Stop the bot
docker-compose down

# View logs
docker-compose logs -f

# Rebuild and restart
docker-compose up -d --build
```

### From project root (if npm scripts added):
```bash
# Build Docker image
npm run docker:build

# Run with docker-compose
npm run docker:compose

# View logs
npm run docker:logs

# Stop containers
npm run docker:compose:down

# Clean up Docker resources
npm run docker:clean
```

## Data Persistence

The bot's data files are handled in two ways:

1. **New installations**: Data is stored in the `../data/` directory
2. **Existing installations**: Existing JSON files are mounted directly for backward compatibility

### Data Migration
If you have existing data files, they will be automatically mounted. For new installations, the container will create the necessary files in the data directory.

## Environment Variables

Required environment variables:
- `SLACK_BOT_TOKEN` - Your Slack bot token
- `SLACK_APP_TOKEN` - Your Slack app token  
- `SLACK_SIGNING_SECRET` - Your Slack signing secret

Optional variables (with defaults):
- `NODE_ENV=production`
- `LOG_LEVEL=INFO`
- `PORT=3000`

## Troubleshooting

### Container won't start
```bash
# Check logs
docker-compose logs

# Verify environment variables
docker-compose config

# Check if .env file exists
ls -la ../.env
```

### Data not persisting
```bash
# Check volume mounts
docker-compose exec dill-bot ls -la /app/data

# Verify host directory exists
ls -la ../data/

# Check if JSON files are mounted
docker-compose exec dill-bot ls -la /app/*.json
```

### Health check failing
```bash
# Check container health
docker-compose ps

# View detailed health status
docker inspect dill-bot | grep -A 10 Health
```

### Permission issues
```bash
# Fix data directory permissions
sudo chown -R $USER:$USER ../data

# Or run container with proper permissions
docker-compose down
docker-compose up -d
```

## Production vs Development

### Production Deployment
```bash
docker-compose up -d
```
- Optimized production build
- Minimal container size
- Production environment variables

### Development Deployment
```bash
docker-compose -f docker-compose.dev.yml up -d
```
- Source code mounted for live development
- Debug logging enabled
- Faster rebuilds during development

## Production Deployment

For production, consider:
1. Using Docker Swarm or Kubernetes for orchestration
2. Setting up proper logging aggregation
3. Configuring monitoring and alerting
4. Using secrets management for sensitive data
5. Setting up automated backups of the data directory

## Development vs Production

- **Development**: Use `npm run dev` for local development
- **Production**: Use Docker for consistent deployment
- **Testing**: Use Docker for testing in production-like environment 