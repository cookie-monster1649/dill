#!/bin/bash

# Dill Bot Docker Setup Script

echo "🐳 Setting up Dill Bot for Docker deployment..."

# Check if Docker is installed
if ! command -v docker &> /dev/null; then
    echo "❌ Docker is not installed. Please install Docker first."
    exit 1
fi

# Check if Docker Compose is installed
if ! command -v docker-compose &> /dev/null; then
    echo "❌ Docker Compose is not installed. Please install Docker Compose first."
    exit 1
fi

# Create data directory
echo "📁 Creating data directory..."
mkdir -p ../data

# Copy environment file if it doesn't exist
if [ ! -f "../.env" ]; then
    echo "�� Creating .env file from template..."
    cp .env.example ../.env
    echo "⚠️  Please edit ../.env with your Slack tokens before running the bot."
else
    echo "✅ .env file already exists"
fi

# Copy existing JSON files to data directory if they exist
echo "�� Migrating existing data..."
if [ -f "../configs.json" ]; then
    cp ../configs.json ../data/
    echo "✅ Migrated configs.json"
fi

if [ -f "../rotations.json" ]; then
    cp ../rotations.json ../data/
    echo "✅ Migrated rotations.json"
fi

if [ -f "../activestate.json" ]; then
    cp ../activestate.json ../data/
    echo "✅ Migrated activestate.json"
fi

echo ""
echo "🎉 Setup complete!"
echo ""
echo "Next steps:"
echo "1. Edit ../.env with your Slack tokens"
echo "2. Run: docker-compose up -d"
echo "3. Check logs: docker-compose logs -f"
echo ""
echo "For development:"
echo "  docker-compose -f docker-compose.dev.yml up -d" 