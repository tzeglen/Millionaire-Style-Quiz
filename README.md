# Millionaire-Style Quiz

Live multiplayer quiz inspired by the TV show. Includes host/player/display views, question sets, SSE updates, and an Express API.

## Prerequisites
- Node.js 18+
- npm

## Quick start (dev)
Configure a local host password once, from the project root (credentials stay outside
the repository):

```bash
node deploy/provision-host-auth.mjs /tmp/quiz-dev-auth
set -a
source /tmp/quiz-dev-auth/host.env
set +a
cat /tmp/quiz-dev-auth/host-password.txt
```

Then start the backend in that shell. Log in at `/host` using the generated password.
Host controls are disabled when `HOST_PASSWORD_HASH` is not configured.

1. Backend:  
   ```bash
   cd server
   npm install
   npm start   # or npm run dev with nodemon
   ```
2. Frontend:  
   ```bash
   cd client
   npm install
   npm run dev
   ```
3. Open: player `/`, host `/host`, display `/display` (default ports: server 4000, Vite 5173 with `/api` proxy).

## Production build (single host/port)

For the OCI VM available through `ssh quiz`, see [production deployment](deploy/README.md).

1. Build client:
   ```bash
   cd client
   npm install
   npm run build   # outputs client/dist
   ```
2. Start server (serves API and static UI from dist):
   ```bash
   cd server
   npm install
   npm start
   ```
3. Open `http://localhost:4000` (use `/host` or `/display` for those views).

## Background run with logging
```bash
cd server
nohup npm start > server.log 2>&1 &
```
Stop: `pgrep -f "node .*server/index.js" | xargs kill`

## API overview
- `POST /join` { nickname } → { playerId, nickname, state }
- `GET /state?playerId=` → game state
- `GET /events?playerId=` → SSE stream of state
- `POST /question` { prompt, options[], correctIndex?, timeForAnswer? } → start custom question (host; correctIndex is required when timed)
- `POST /answer` { playerId, nickname, answerIndex }
- `POST /reveal` { correctIndex }
- `POST /reset` → clear scores/state
- Sets: `GET /sets`, `POST /sets/start`, `POST /sets/next`, `POST /sets/reveal`

## Question sets
JSON files in `server/question_sets/*.json`:
```json
{
  "id": "my-set",
  "name": "My Set",
  "questions": [
    { "prompt": "Question?", "options": ["A","B","C","D"], "correctIndex": 1, "timeForAnswer": 20 }
  ]
}
```
Loaded automatically on server start; pick and run from host view.

`timeForAnswer` is an optional positive integer in seconds, configured separately for each
question. Omit it (or use `null`) for no time limit. The countdown starts when the host
sends the question and appears in player, host, and display views. Once time runs out,
the server rejects further answers, automatically reveals the correct answer, and awards
points once. The host can also reveal early. For timed custom questions, select the
correct answer before sending the question.
Refreshing the page or reconnecting does not restart the timer. Custom questions also
have an optional time field in the host view. Restart the server after editing set JSON files.

## Views
- Player: answer questions, see leaderboard (`/`)
- Host: load sets, send next/reveal, restart, open display (`/host`)
- Display: read-only current question + leaderboard (`/display`)

The host can choose the audience display background using the three image previews:
Christmas tree (default), Christmas village, or the original Oracle Red Bull car.
Changes appear live on all audience screens, persist in Redis across server restarts,
and remain selected when restarting the game. Generated asset prompts are recorded in
`client/src/images/christmas-prompts.md`.

## Notes
- Nicknames must be unique; joining with a taken nickname returns 409.
- Leaving clears the active session and stops game updates, but retains a separate
  device player ID in browser storage. Rejoining from that browser can reuse the
  same nickname, score and existing answer without remaining subscribed while away.
- If API is hosted elsewhere, set `VITE_API_URL` before building the client.
