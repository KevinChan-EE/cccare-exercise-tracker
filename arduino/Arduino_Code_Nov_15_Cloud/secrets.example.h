// Copy this file to secrets.h (same folder) and fill in your Wi-Fi network.
// secrets.h is ignored by git so the password and secret are never committed.
char ssid[] = "YOUR_WIFI_NAME";
char pass[] = "YOUR_WIFI_PASSWORD";

// The tracker's device secret, so it can send workouts to Cloudflare itself.
// Create it with:  npm run device:add -- --device-id arduino-uno-r4-1 --remote
// and paste the 64 characters it prints. Leave the placeholder to turn the
// direct cloud connection off and use the laptop bridge instead.
const char DEVICE_SECRET[] = "PASTE_THE_64_CHARACTER_DEVICE_SECRET_HERE";
