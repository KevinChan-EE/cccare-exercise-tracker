# CCCARE Exercise Tracker

A public school-project prototype for viewing live exercise tracker data and saved workout history. The project can be built and demonstrated without physical hardware by using its included Arduino simulator.

## Included features

- Live dashboard for one or more tracker devices
- Current exercise, reps, estimated BPM, timer, and encouragement message
- Daily totals for workouts and reps
- Saved workout history and exercise-level details
- Interactive manual simulator
- Automatic full-workout demonstration
- JSON API ready for a direct Arduino connection or a laptop bridge
- Cloudflare D1 SQL database
- Responsive phone, tablet, and desktop interface

There is intentionally no login or device authentication in this demonstration version.

## Architecture

```text
Simulator ───────┐
Arduino HTTPS ───┼──▶ Cloudflare Worker API ──▶ D1 database
Laptop bridge ───┘             │
                               └──▶ Public dashboard
```

All future data sources use the same API, so connecting the Arduino will not require redesigning the website.

## Project structure

```text
cccare-exercise-tracker/
├── migrations/
│   └── 0001_initial.sql    D1 database tables and indexes
├── public/
│   ├── api.js              Browser API client
│   ├── app.js              Dashboard, history, and simulator behavior
│   ├── index.html          Website structure
│   └── styles.css          Responsive interface
├── src/
│   └── index.ts            Cloudflare Worker API
├── package.json
├── tsconfig.json
└── wrangler.jsonc          Local and cloud configuration
```

## First local run

You only need Node.js 20 or newer. A Cloudflare account is not needed for local development.

```bash
npm install
npm run db:migrate:local
npm run dev
```

Wrangler prints a local address, normally `http://localhost:8787`. Open that address in a browser.

### Demonstrate a workout

1. Open **Simulator**.
2. Keep the sample participant and device values or enter your own.
3. Select **Run automatic demo**.
4. Watch the dashboard update as reps are generated.
5. Open **History** after the workout finishes.
6. Select the arrow on the workout row to view all exercise results.

You can instead select **Start manually**, adjust the BPM slider, and use **Add rep**, **Skip exercise**, or **Finish early**.

## Free internet deployment

### 1. Create and authorize Cloudflare

Create a free [Cloudflare account](https://dash.cloudflare.com/sign-up), then authorize Wrangler from the project directory:

```bash
npx wrangler login
```

### 2. Create the cloud database

```bash
npx wrangler d1 create cccare-exercise-tracker
```

Cloudflare prints a database ID. In `wrangler.jsonc`, replace:

```json
"database_id": "00000000-0000-0000-0000-000000000000"
```

with the real ID.

### 3. Apply the schema

```bash
npm run db:migrate:remote
```

### 4. Deploy the website and API

```bash
npm run deploy
```

Wrangler prints a public URL similar to:

```text
https://cccare-exercise-tracker.your-account.workers.dev
```

The website, API, and database fit comfortably within Cloudflare's free tiers for a classroom demonstration. A custom domain is optional.

## API

All request bodies use JSON. The prototype allows requests from any source so it can accept the website simulator, a laptop bridge, or an Arduino.

### Check the service

```http
GET /api/health
```

### Read the dashboard

```http
GET /api/v1/dashboard
```

### Read workout history

```http
GET /api/v1/workouts
GET /api/v1/workouts/{sessionId}
```

### Start a workout

```http
POST /api/v1/workouts/start
Content-Type: application/json
```

```json
{
  "deviceId": "tracker-01",
  "deviceName": "Wrist Tracker 01",
  "participantName": "Michael"
}
```

The response contains the generated workout ID. Save it as `sessionId` for later requests.

### Send a live update

```http
POST /api/v1/workouts/update
Content-Type: application/json
```

```json
{
  "deviceId": "tracker-01",
  "sessionId": "ID-FROM-START-RESPONSE",
  "exerciseIndex": 0,
  "exerciseName": "Squats",
  "currentReps": 7,
  "targetReps": 12,
  "bpm": 89,
  "elapsedSeconds": 42,
  "sequence": 7,
  "message": "Keep it up!"
}
```

`sequence` should increase with every update. A delayed update with an older sequence cannot overwrite newer live data.

### Complete a workout

```http
POST /api/v1/workouts/complete
Content-Type: application/json
```

```json
{
  "deviceId": "tracker-01",
  "sessionId": "ID-FROM-START-RESPONSE",
  "status": "completed",
  "durationSeconds": 356,
  "averageBpm": 94,
  "exercises": [
    {
      "exerciseIndex": 0,
      "exerciseName": "Squats",
      "targetReps": 12,
      "actualReps": 12,
      "status": "completed"
    },
    {
      "exerciseIndex": 1,
      "exerciseName": "Bicep Curls",
      "targetReps": 10,
      "actualReps": 10,
      "status": "completed"
    },
    {
      "exerciseIndex": 2,
      "exerciseName": "Shoulder Press",
      "targetReps": 12,
      "actualReps": 12,
      "status": "completed"
    }
  ]
}
```

Use `"status": "ended_early"` for an incomplete workout. Individual exercise statuses can be `active`, `completed`, or `skipped`.

## Connecting the Arduino later

### Method 1: Direct internet connection

Change the UNO R4 WiFi from access-point mode to Wi-Fi client mode. It sends the start, update, and complete JSON requests directly to the public Worker URL using `WiFiSSLClient`.

### Method 2: Laptop bridge with the current sketch

Keep the current Arduino code unchanged. A laptop program polls the Arduino's local `/data` endpoint, converts the pipe-separated fields into this API's JSON format, and forwards them to the Worker.

The existing fields map as follows:

```text
Arduino /data field     Cloud API field
workoutState            status/state
repsDone                currentReps
beatAvg                 bpm
targetReps              targetReps
exerciseNames           exerciseName
elapsed                 elapsedSeconds
avgBPM                   averageBpm
actualReps history       exercises
```

### Method 3: Another application

A phone app, Raspberry Pi, or another simulator can use the same endpoints. No website changes are required.

## Development commands

```bash
npm run typecheck          # Check Worker TypeScript
npm run db:migrate:local   # Apply migrations to local D1
npm run db:migrate:remote  # Apply migrations to cloud D1
npm run dev                # Start local Wrangler development
npm run deploy             # Deploy to Cloudflare
```

## Prototype limitations

- Anyone who knows the public URL can view or submit demonstration data.
- The simulator stores its current controls in that browser's local storage.
- A tracker is shown as online when it has updated within the last 30 seconds.
- Estimated heart-rate values are demonstration data and are not clinical measurements.
- Physical Arduino networking still needs to be verified when the board is available.

Cloudflare references: [Workers documentation](https://developers.cloudflare.com/workers/) and [D1 documentation](https://developers.cloudflare.com/d1/).
