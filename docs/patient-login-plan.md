# Patient Login Site Plan

As of 2026-11-15. Status: Phases 1 to 5 are built on the `feature/patient-phase-1` branch and pass their local tests (`npm run test:phase1` to `test:phase4`). Nothing is deployed yet. Phase 0 (cloud migrations) and the hardware checks below are still to do, and Phase 5 has only been compiled, not run on the board.

## Summary

Patients will sign in at a Cloudflare web address with a username and password, and see their own live workout and start, skip or end it. They will no longer type the Arduino's IP address.

The Arduino keeps its local page for technicians. The laptop bridge stays in the first version, relaying commands from the cloud to the Arduino. The Arduino joins the same internet connection as the patient's laptop.

## Decisions

| Question | Answer |
| --- | --- |
| Who creates patient accounts? | Staff, from the command line |
| How do patients log in? | Username and password |
| Where is the Arduino connected? | The same internet connection as the patient's laptop |
| Is the local page kept? | Yes, for technicians |
| Privacy and safety rules? | None. This is a school prototype |
| Does the Arduino talk to the cloud itself? | **Open.** The first version keeps the laptop bridge. See Phase 5 |

## Current setup and the problem

Today, the Arduino joins a Wi-Fi network and serves its own page at its IP address. Patients must type that address. A Cloudflare page cannot reach a device on a private network, so the Arduino's page cannot be opened from a Cloudflare address. The laptop bridge relays data to the cloud, and staff see it on the Cloudflare dashboard.

## Target design

```text
 Patient browser ──log in, controls──▶ Cloudflare Worker ──dashboard──▶ Staff browser
 (new)                                  (staff and patient API)
                                              │ reads and writes
                                              ▼
 Technician browser                     Cloudflare D1
 (Arduino's own page)                   (workouts, patients, commands)
        ┆ local page                          ▲
        ▼                                     │ state up, commands down
     Arduino ◀── status, commands ──▶ Laptop bridge (changed)
```

Patients never reach the Arduino directly. Commands go up through the cloud, and the laptop bridge carries them down to the board. The dashed link is the technician's local page, on the local network only.

## Build phases

Each phase ends with something that can be tested on its own.

1. **Phase 0, checks.** Confirm the Cloudflare account. Apply the migrations to the live database, which reports 0 tables.
2. **Phase 1, device login and command queue.** Add the migration for patients, device secrets and queued commands. Tracker endpoints require the device secret.
3. **Phase 2, bridge.** The bridge sends its secret, polls for commands, forwards them to the Arduino's local endpoints, and reports the result.
4. **Phase 3, patient site.** Login, live status with Start, Skip and End, and the patient's own history, at `/patient`.
5. **Phase 4, staff account tools.** Add `patient:add` beside the existing `staff:add` command.
6. **Phase 5, optional.** The Arduino connects to the cloud itself over HTTPS, and the bridge is no longer needed. Test this only after Phases 1 to 4 work, because the UNO R4 WiFi's HTTPS may disturb sensor timing.

## Data and API changes

New tables, in migration `0003`:

| Table | Holds |
| --- | --- |
| `patients` | Username, display name, password hash |
| `patient_devices` | Which patient uses which tracker |
| `device_credentials` | One hashed secret per tracker |
| `device_commands` | Queued Start, Skip and End requests, with status |

New routes:

| Route | Who calls it | Purpose |
| --- | --- | --- |
| `POST /api/v1/patient/auth/login`, `logout`, `me` | Patient | Patient sign-in |
| `GET /api/v1/patient/status` | Patient | Live card for their own tracker |
| `GET /api/v1/patient/workouts` | Patient | Their own history |
| `POST /api/v1/patient/commands` | Patient | Queue Start, Skip or End |
| `GET /api/v1/device/commands` | Bridge | Fetch pending commands, using the tracker secret |
| `POST /api/v1/device/commands/{id}/ack` | Bridge | Report a command as done or failed |

Existing tracker endpoints (`start`, `update`, `complete`) gain the tracker secret check. Staff routes stay as they are.

## Test checklist

- [ ] A patient signs in, starts a workout, and the Arduino responds within about 2 seconds
- [ ] Skip and End work, and the Arduino's OLED shows the change
- [ ] The patient page shows "Tracker offline" when the bridge is stopped
- [ ] A tracker with the wrong secret is rejected
- [ ] A patient cannot see or control another patient's tracker by changing the URL
- [ ] BPM on the patient page matches the Serial Monitor
- [ ] The staff dashboard still works and stays staff-only
- [ ] Technicians can still open the Arduino's local page

## Out of scope and sources

Privacy and safety rules are out of scope. This is a school prototype, so no clinic or privacy requirements are applied.

Not covered in this plan: the Arduino's HTTPS timing (Phase 5), and any change to the staff screens beyond what the new routes need.

Sources: the repository files `README.md`, `wrangler.jsonc`, `src/index.ts`, `bridge/arduino-bridge.mjs`, and the Arduino sketch. Nothing outside the repo was looked up.
