# CCCARE Exercise Tracker

A school-project prototype that lets CCCARE staff sign in and view live exercise tracker data and saved patient workout history.

## Included features

- Live dashboard for one or more tracker devices
- Current exercise, reps, estimated BPM, timer, and encouragement message
- Daily totals for workouts and reps
- Saved workout history and exercise-level details
- Staff login screen (username and password)
- Staff can delete a patient's workout session from history or the workout details window
- JSON API ready for a direct Arduino connection or a laptop bridge
- Cloudflare D1 SQL database
- Responsive phone, tablet, and desktop interface

The dashboard and history require a staff login. The tracker endpoints used by the Arduino bridge (`start`, `update`, `complete`) need the tracker's device secret instead (see **Device secret** below).

## Architecture

```text
Arduino HTTPS ───┐
Laptop bridge ───┴──▶ Cloudflare Worker API ──▶ D1 database
                               │
                               └──▶ Staff dashboard (login required)
```

All future data sources use the same API, so connecting the Arduino will not require redesigning the website.

## Project structure

```text
cccare-exercise-tracker/
├── bridge/
│   └── arduino-bridge.mjs   Existing-sketch Arduino-to-API bridge
├── migrations/
│   ├── 0001_initial.sql    D1 database tables and indexes
│   └── 0002_staff_auth.sql Staff accounts and login sessions
├── public/
│   ├── api.js              Browser API client
│   ├── app.js              Login, dashboard, and history behavior
│   ├── index.html          Website structure
│   └── styles.css          Responsive interface
├── scripts/
│   └── staff-account.mjs   Create a staff login or reset its password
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
npm run staff:add -- --username nurse.kim --name "Nurse Kim"
npm run dev
```

`staff:add` asks for the new staff member's password twice (at least 8 characters).

Wrangler prints a local address, normally `http://localhost:8787`. Open that address in a browser and sign in with the staff account.

### Staff accounts

| Task | Command |
| --- | --- |
| Add a staff login (local) | `npm run staff:add -- --username nurse.kim --name "Nurse Kim"` |
| Add a staff login (cloud) | `npm run staff:add -- --username nurse.kim --name "Nurse Kim" --remote` |
| Reset a password | Run the same command again with the same username. This also signs that account out everywhere. |

Usernames can contain letters, numbers, dots, dashes, and underscores, and are not case-sensitive. A login lasts 12 hours. **Sign out** in the top bar ends it immediately.

### Delete a patient session

1. Open **History**.
2. Select the red trash button on the session row, or open the session with the arrow and select **Delete session**.
3. Confirm the prompt.

Deleting a session permanently removes it and its exercise results. It cannot be undone.

### Patient page

Patients sign in at `/patient` (for example `http://localhost:8787/patient`) with their own username and password. They see only the tracker assigned to them:

- A live card with the current exercise, reps, heart rate and time, plus **Start**, **Skip** and **End** buttons. A button press reaches the Arduino through the laptop bridge, usually within 2 seconds, and the card shows whether the Arduino accepted it.
- **Tracker offline** when the bridge has not checked in for 20 seconds, either because it is stopped or because it cannot reach the Arduino. The buttons are switched off while offline.
- Their past workouts, with each exercise's reps. History covers every workout on their tracker from the time it was assigned to them.

Patient accounts and tracker assignments are created from the command line in Phase 4 of `docs/patient-login-plan.md`. Until then, `npm run test:phase3` creates two local test patients, `phase3.alice` (password `phase3-alice-password`) and `phase3.bob`.

## Connect the existing Arduino without changing its sketch

The included laptop bridge reads the Arduino's `/data` response (JSON from current sketches, or the older pipe-separated format). It turns Arduino workout states into start, live-update, and completion requests for this website. It also fetches Start, Skip and End commands that patients queue on the website, forwards them to the Arduino, and reports whether the Arduino accepted them.

Use the `arduino/Arduino_Code_Nov_15_Bridge` sketch with the bridge. It is the Nov 15 sketch with the local page's own Cloudflare upload removed, because the website now requires a device secret that a browser page cannot keep private.

### Device secret

The website only accepts tracker data and commands from a tracker that sends its device secret. Create one once per tracker and database:

```powershell
npm.cmd run device:add -- --device-id arduino-uno-r4-1 --save           # local website
npm.cmd run device:add -- --device-id arduino-uno-r4-1 --remote --save  # Cloudflare website
```

`--save` writes the secret to `bridge/device-secret.txt`, which git ignores and the bridge reads by default. Running the command again replaces the secret, and the old one stops working. Each database has its own secret, so run the matching command when you switch between the local and Cloudflare websites.

### Local connection on Windows

Complete `npm.cmd install` while the computer still has internet access. Then use two PowerShell windows.

In the first PowerShell window, start the website:

```powershell
cd C:\Users\Bob\cccare-exercise-tracker
npm.cmd run dev
```

Keep that window open. Connect the computer's Wi-Fi to the Arduino network:

```text
Network: Wearable Exersize Tracker
Password: 12345678
```

Windows may report that this network has no internet. Stay connected because that is expected for the Arduino access point.

In a second PowerShell window, start the bridge:

```powershell
cd C:\Users\Bob\cccare-exercise-tracker
npm.cmd run bridge
```

The default connection addresses are:

```text
Arduino: http://192.168.4.1
Website: http://localhost:8787
```

The bridge should print:

```text
[Website] API and database connected.
[Arduino] Ready. Start the workout from the patient page or the Arduino page.
```

Open these two browser tabs:

- `http://localhost:8787/#dashboard` for the CCCARE dashboard
- `http://192.168.4.1` for the Arduino's existing workout controls

Start the workout from the Arduino page. The bridge detects the active state and the dashboard begins showing the real exercise, rep, BPM, and elapsed-time values. When the Arduino finishes, the bridge saves the results in workout history.

### Change bridge settings

Pass settings after the extra `--` separator:

```powershell
npm.cmd run bridge -- --participant "Michael" --device-name "Wrist Tracker 01"
```

If the Arduino uses another address:

```powershell
npm.cmd run bridge -- --arduino-url http://192.168.4.1
```

To send data to a deployed Cloudflare website instead of the local website:

```powershell
npm.cmd run bridge -- --api-url https://YOUR-WORKER.workers.dev
```

For the deployed website, the laptop needs two network routes: Wi-Fi connected to the Arduino plus Ethernet, USB phone tethering, or another Wi-Fi adapter for internet access.

View every setting with:

```powershell
npm.cmd run bridge -- --help
```

### Bridge troubleshooting

- If the bridge cannot reach the Arduino, confirm the laptop is connected to the Arduino access point and open `http://192.168.4.1/data` in a browser.
- If the bridge cannot reach the website, confirm `npm.cmd run dev` is still running in the first PowerShell window.
- If the bridge says the website rejected the device secret, run `npm.cmd run device:add -- --device-id arduino-uno-r4-1 --save` again (add `--remote` for the Cloudflare website).
- Patient commands are only fetched while the Arduino answers. If it is unreachable, commands stay queued and expire after 60 seconds instead of running late.
- The bridge retries failed connections and reports its expected Arduino and website addresses.
- Press **Ctrl+C** in the bridge window to stop forwarding.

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

### 3. Apply the schema and add a staff login

```bash
npm run db:migrate:remote
npm run staff:add -- --username nurse.kim --name "Nurse Kim" --remote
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

All request bodies use JSON. Endpoints marked **staff** need the session cookie set by `POST /api/v1/auth/login` and return `401` without it. The tracker endpoints need `Authorization: Bearer <device secret>` for the tracker named in `deviceId`, and return `401` without it.

### Check the service

```http
GET /api/health
```

### Staff sign-in

```http
POST /api/v1/auth/login     {"username": "...", "password": "..."}
POST /api/v1/auth/logout
GET  /api/v1/auth/me
```

### Patient routes

These need the patient session cookie set by `POST /api/v1/patient/auth/login`, and only return the signed-in patient's own trackers and workouts.

```http
POST /api/v1/patient/auth/login   {"username": "...", "password": "..."}
POST /api/v1/patient/auth/logout
GET  /api/v1/patient/auth/me
GET  /api/v1/patient/status       Live card, online flag and latest command per tracker
GET  /api/v1/patient/workouts     Own history, with exercises (?limit=1-50)
POST /api/v1/patient/commands     {"command": "start" | "skip" | "end", "deviceId": "optional"}
```

### Tracker command queue (bridge)

```http
GET  /api/v1/device/commands?deviceId=...      Claims pending commands and records a check-in
POST /api/v1/device/commands/{id}/ack          {"deviceId": "...", "status": "done" | "failed", "message": "..."}
```

### Read the dashboard (staff)

```http
GET /api/v1/dashboard
```

### Read workout history (staff)

```http
GET /api/v1/workouts
GET /api/v1/workouts/{sessionId}
```

### Delete a workout session (staff)

```http
DELETE /api/v1/workouts/{sessionId}
```

Removes the session and its exercise results. If a tracker card is showing that session, the card returns to the ready state.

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

Keep the current Arduino code unchanged and run the included bridge:

```bash
npm run bridge
```

The bridge polls the Arduino's local `/data` endpoint, converts its pipe-separated fields into this API's JSON format, and forwards each workout to the website. See **Connect the existing Arduino without changing its sketch** above for the complete Windows procedure.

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

A phone app, Raspberry Pi, or a test script can use the same endpoints. No website changes are required.

## Development commands

```bash
npm run typecheck          # Check Worker TypeScript
npm run db:migrate:local   # Apply migrations to local D1
npm run db:migrate:remote  # Apply migrations to cloud D1
npm run dev                # Start local Wrangler development
npm run bridge             # Forward the existing Arduino /data output
npm run staff:add          # Create a staff login or reset its password
npm run device:add         # Create or replace a tracker's device secret
npm run test:phase1        # Local tests: device secret and command queue
npm run test:phase2        # Local tests: bridge with a fake Arduino
npm run test:phase3        # Local tests: patient page routes
npm run deploy             # Deploy to Cloudflare
```

## Prototype limitations

- Login attempts are not rate-limited.
- Staff accounts are managed from the command line. There is no in-app account management.
- On the staff dashboard, a tracker is shown as online when it has updated within the last 30 seconds. On the patient page, it is online when the bridge checked in within the last 20 seconds.
- A patient's history includes every workout on their tracker since it was assigned, including any started by a technician from the Arduino's own page.
- Estimated heart-rate values are demonstration data and are not clinical measurements.
- Physical Arduino networking still needs to be verified when the board is available.

Cloudflare references: [Workers documentation](https://developers.cloudflare.com/workers/) and [D1 documentation](https://developers.cloudflare.com/d1/).
