# Heroku R10 Boot Timeout Fix

## Problem
The Dill Bot was experiencing Heroku R10 (Boot timeout) errors because it was using Slack's Socket Mode, which doesn't require a web server. Heroku expects web applications to bind to the `$PORT` environment variable within 60 seconds.

## Solution
Added an HTTP server to the application that:

1. **Binds to the `$PORT` environment variable** (required by Heroku)
2. **Provides a health check endpoint** at `/health` and `/`
3. **Maintains the existing Socket Mode functionality** for Slack communication
4. **Includes graceful shutdown** handling

## Changes Made

### 1. Added HTTP Server (`src/app.js`)
- Imports the `http` module
- Creates a simple HTTP server that listens on `process.env.PORT`
- Provides health check endpoints with bot status information
- Includes CORS headers for cross-origin requests

### 2. Created Procfile
- Tells Heroku to run `npm start` as the web process
- Required for Heroku to know how to start the application

### 3. Added Health Check Script (`scripts/health-check.js`)
- Standalone script to test if the bot is running
- Can be used for monitoring and debugging
- Available via `npm run health`

### 4. Updated Graceful Shutdown
- HTTP server is properly closed during shutdown
- Prevents connection leaks

## Health Check Endpoint

The bot now provides a health check endpoint at `/health` that returns:

```json
{
  "status": "healthy",
  "service": "dill-bot",
  "timestamp": "2024-01-01T00:00:00.000Z",
  "uptime": 3600,
  "memory": "45MB",
  "activeJobs": 5,
  "message": "Dill Bot is running and healthy!"
}
```

## Testing

### Local Testing
```bash
# Start the bot
npm start

# Test health endpoint
curl http://localhost:3000/health

# Run health check script
npm run health
```

### Heroku Testing
```bash
# Deploy to Heroku
git push heroku main

# Check logs
heroku logs --tail

# Test health endpoint
curl https://your-app.herokuapp.com/health
```

## Benefits

1. **Heroku Compatibility**: App now properly binds to PORT and starts within 60 seconds
2. **Health Monitoring**: Easy way to check if the bot is running
3. **Debugging**: Health endpoint provides useful status information
4. **No Breaking Changes**: Existing Socket Mode functionality is preserved
5. **Graceful Shutdown**: Proper cleanup of HTTP server connections

## Environment Variables

The HTTP server uses these environment variables:
- `PORT`: Port to bind to (set by Heroku)
- `HOST`: Host to bind to (defaults to localhost for local development)

## Troubleshooting

If you still get R10 errors:

1. **Check logs**: `heroku logs --tail`
2. **Verify Procfile**: Ensure it contains `web: npm start`
3. **Test health endpoint**: `curl https://your-app.herokuapp.com/health`
4. **Check environment variables**: Ensure all Slack tokens are set
5. **Restart dyno**: `heroku restart`

The fix ensures that your Dill Bot will now deploy successfully on Heroku while maintaining all its existing functionality! 