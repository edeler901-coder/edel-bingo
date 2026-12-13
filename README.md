# Edel Bingo — Play Bingo

This repository contains the standalone Play Bingo application only.

## Runtime

- Web service: `npm start` (Express static frontend and authenticated Play Bingo API).
- Controller worker: `node src/workers/playBingoController.js` (server-side countdown and number calling).
- Health check: `/api/health`.

## Required Render environment variables

Set these on the web service:
- `FIREBASE_SERVICE_ACCOUNT`: Firebase service-account JSON.
- `FIREBASE_DATABASE_URL`: Realtime Database URL.
- `TELEGRAM_BOT_TOKEN`: token for validating Telegram Web App init data.

Set these on the controller worker:
- `FIREBASE_SERVICE_ACCOUNT`
- `FIREBASE_DATABASE_URL`

The web service and controller worker must use the same Firebase project/database. Do not commit credentials.

## Play Bingo data

The game engine stores its live match at `playBingoEngine/currentMatch` and reads player verification/wallet details from `players/{telegramId}`.

Tournament routes, tournament workers, bots, and tournament UI are intentionally not included.
