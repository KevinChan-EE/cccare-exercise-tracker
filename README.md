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
- Light and dark themes: a sun/moon button on the sign-in cards and in the top bar switches between them. Dark is the default and the choice is remembered on that device.

The dashboard and history require a staff login. The tracker endpoints used by the Arduino bridge (`start`, `update`, `complete`) need the tracker's device secret instead (see **Device secret** below).

## Multiple patients, one tracker

Several patients can share a single tracker. Each patient signs in with their own account and sees only the tracker they are assigned to. When a patient presses **Start** on the patient page, their exercise plan is sent to the tracker. Staff can:

- View each patient's profile, exercise plan, and workout history
- Set a custom plan with 1–6 exercises (name and whole-number reps)
- Save notes about a patient's progress

A patient's workout history includes only the workouts they started. Workouts started from the Arduino's local page (without a patient signing in first) have no assigned patient and are not shown in individual patient histories.

When one patient's workout is in progress, other patients see the tracker as `in_use` and cannot start until it finishes.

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

The sign-in page has a **Staff | Patient** switch. Patients choose **Patient** (or go straight to `/patient`) and sign in with their own username and password. They see only the tracker assigned to them:

- A live card with the current exercise, reps, heart rate and time, plus **Start**, **Skip** and **End** buttons. A button press reaches the Arduino through the laptop bridge, usually within 2 seconds, and the card shows whether the Arduino accepted it.
- **Tracker offline** when the bridge has not checked in for 20 seconds, either because it is stopped or because it cannot reach the Arduino. The buttons are switched off while offline.
- Their past workouts, with each exercise's reps. History covers every workout on their tracker from the time it was assigned to them.
- A **full-screen view** (click the live numbers box) that shows the rep count large enough for a room, with the exercise and time at the top, BPM underneath, and Start, Skip and End on the side.
- **Voice** (the "Voice off / on" button, or the speaker button in the full-screen view). When on, the page says each new rep number and reads the tracker's coaching messages, such as "Next exercise" and "Workout complete". Browsers only allow speech after a click on the page, and the setting is remembered on that device.

### Patient accounts

Staff create patient logins and assign trackers from the command line. Add `--remote` to any of these for the Cloudflare database.

| Task | Command |
| --- | --- |
| Add a patient with a tracker | `npm run patient:add -- --username jane.doe --name "Jane Doe" --device-id arduino-uno-r4-1` |
| Reset a password | Run the same command again with the same username. This also signs the patient out everywhere. |
| Assign another tracker | `npm run patient:add -- --username jane.doe --device-id arduino-uno-r4-2 --no-password` |
| Remove a tracker | `npm run patient:add -- --username jane.doe --unassign arduino-uno-r4-1 --no-password` |
| Rename without changing the password | `npm run patient:add -- --username jane.doe --name "Jane Smith" --no-password` |
| List patients and their trackers | `npm run patient:add -- --list` |

`patient:add` asks for the password twice (at least 8 characters). A tracker needs a device secret from `npm run device:add` before it can be assigned. A patient's history starts from the time the tracker was assigned to them.

**Demo patients on the live Cloudflare site:** 10 patients share the tracker `arduino-uno-r4-1`. Each username is the name, and each password is the name followed by `123` (for example `Kevin` / `Kevin123`). Usernames are not case-sensitive; passwords are.

| Username | Password | | Username | Password |
| --- | --- | --- | --- | --- |
| Amy | Amy123 | | Linda | Linda123 |
| Emma | Emma123 | | Alex | Alex123 |
| Mike | Mike123 | | David | David123 |
| Sarah | Sarah123 | | Mia | Mia123 |
| Huyi | Huyi123 | | Kevin | Kevin123 |

These passwords are shorter than the usual 8-character minimum and were set directly in the database for the demo, so `patient:add` would refuse them. Do not reuse them for real patients.

The demo patients other than Amy and Kevin have practice workout history (generated from Amy's and Kevin's real workouts) so their profiles are not empty. Practice workouts have ids starting with `demo-`. To remove them:

```bash
npx wrangler d1 execute cccare-exercise-tracker --remote --command "DELETE FROM exercise_results WHERE workout_session_id LIKE 'demo-%'; DELETE FROM workout_sessions WHERE id LIKE 'demo-%';"
```

### Staff patient profiles

Open the **Patients** tab (or the **Patients** shortcut on the dashboard) and click a patient to open their profile:

**Exercise plan:** Set a routine of 1–6 exercises. For each one, pick or type a name and set the target reps with the − and + buttons or by typing a whole number from 1 to 100. Exercises can be reordered or removed.

The tracker works out how to count each exercise from its name. Bicep Curls and Shoulder Press count a lift and a lower as one rep, and every other exercise counts each movement as one rep.

When the patient presses **Start** on the patient page, their plan is sent to the tracker. The default plan (Squats 12, Bicep Curls 10, Shoulder Press 12) is used if no custom plan is set.

**Notes:** Add notes about the patient's progress. Each note shows the staff member's name and the date and time.

**History:** See all workouts the patient has started, with exercise-by-exercise results.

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

### Staff patient profiles (staff)

```http
GET  /api/v1/patients                   List all patients
GET  /api/v1/patients/{id}              Patient profile with plan, notes, and history
PUT  /api/v1/patients/{id}/plan         Save or reset the patient's exercise plan
POST /api/v1/patients/{id}/notes        Add a timestamped note (max 2000 characters)
DELETE /api/v1/patients/{id}/notes/{noteId}  Delete a note
```

A patient profile includes:
- Basic info: username, display name, assigned trackers
- Exercise plan: list of custom or default exercises with reps and counting style
- Notes: timestamped, staff-signed notes about the patient's progress
- Workout history: all workouts the patient started, with exercise details

The plan body is `{"exercises": [{"name": "Squats", "reps": 12}, ...]}` or `{"reset": true}` to use the default. Reps must be whole numbers from 1 to 100. The response includes each exercise's `style` (`single` or `double`), which the server sets from the name.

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

### Method 1: Direct internet connection (cloud sketch)

The `arduino/Arduino_Code_Nov_15_Cloud` sketch talks to the Cloudflare website itself over HTTPS, so no laptop is needed. Every 2 seconds it fetches the patient's Start, Skip and End commands (and their custom exercise plan), which also keeps the patient page showing it online. It sends a live update every 2 seconds during a workout, and saves each workout when it starts and finishes.

1. Deploy the website with all migrations applied to the cloud database. The direct connection only works with the deployed site, not with `npm run dev`.
2. Create the tracker's cloud secret: `npm run device:add -- --device-id arduino-uno-r4-1 --remote`
3. Paste the 64 characters it prints into `DEVICE_SECRET` in `arduino/Arduino_Code_Nov_15_Cloud/secrets.h`. That file is ignored by git. `secrets.example.h` shows the format.
4. Copy the network SSID and password into `secrets.h` as well (see the comments in that file).
5. Upload the sketch. The Serial Monitor prints `[Cloud] Connected to the website`, and the OLED shows `Cloud: Connected`.
6. Do not run the laptop bridge at the same time.

If `DEVICE_SECRET` is left as the placeholder, the sketch turns the direct connection off, the OLED shows `Cloud: bridge mode`, and the laptop bridge works with it as before.

**Exercise plans:** When a patient presses **Start** on the patient page, their exercise plan is sent with the Start command and the cloud sketch runs it. A workout started from the Arduino's own page reuses the last plan the board received, or the default plan after a restart. The bridge sketch ignores plans and always runs the default plan.

**Check sensor timing before relying on it.** Opening a secure connection takes 1 to 3 seconds on the UNO R4 WiFi, and the board cannot read its sensors during that time. The sketch keeps one connection open, reads the sensors while it waits for replies, and re-opens a dropped connection at most every 20 seconds during a workout. Still, compare reps and BPM against the bridge sketch before using it with patients. If reps are missed, use the bridge sketch.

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
npm run patient:add        # Create a patient login, reset it, or assign trackers
npm run device:add         # Create or replace a tracker's device secret
npm run test:phase1        # Local tests: device secret and command queue
npm run test:phase2        # Local tests: bridge with a fake Arduino
npm run test:phase3        # Local tests: patient page routes
npm run test:phase4        # Local tests: patient:add
npm run test:profiles      # Local tests: staff patient profiles, plans, notes, and shared tracker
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
