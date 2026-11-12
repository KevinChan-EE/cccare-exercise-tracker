#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include "MAX30105.h"
#include "heartRate.h"
#include <WiFiS3.h>
#include <math.h>

// Configure hotspot credentials locally before flashing. Do not commit secrets.
char ssid[] = "Kevin Laptop";
char pass[] = "kevinlaptop";
String userName = "Test Patient";

// ============================================================
// DEVICE SETTINGS
// ============================================================
const char DEVICE_ID[] = "arduino-uno-r4-1";
const char DEVICE_NAME[] = "Wearable Tracker 01";

WiFiServer server(80);
IPAddress localIP;
bool localServerStarted = false;
bool wifiOnline = false;
unsigned long lastWiFiStatusCheck = 0;
unsigned long lastWiFiAttempt = 0;
const unsigned long WIFI_RETRY_INTERVAL = 300000;

// --- SCREEN ---
#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, -1);
unsigned long lastScreenUpdate = 0;
const unsigned long SCREEN_REFRESH_RATE = 250;

// --- PULSE SENSOR ---
MAX30105 particleSensor;
const byte PULSE_SENSOR_ADDR = 0x57;
const unsigned long PULSE_CONNECTION_CHECK_INTERVAL = 1000;
const unsigned long PULSE_RECONNECT_INTERVAL = 2000;
unsigned long lastPulseConnectionCheck = 0;
unsigned long lastPulseReconnectAttempt = 0;
bool pulseSensorConnected = false;
const byte RATE_SIZE = 4;
const uint32_t PULSE_FIFO_RATE_HZ = 100;
const uint32_t PULSE_SAMPLE_INTERVAL_US = 1000000UL / PULSE_FIFO_RATE_HZ;
const uint32_t FINGER_LOSS_INTERVAL_US = 400000UL;
byte rates[RATE_SIZE] = {0, 0, 0, 0};
byte rateSpot = 0;
byte validRateCount = 0;
uint32_t lastBeatSampleUs = 0;
uint32_t lowIrStartedUs = 0;
unsigned long lastValidBeatAt = 0;
const unsigned long PULSE_STALE_INTERVAL = 3500;
int beatAvg = 0;
long irValue = 0;
bool fingerPresent = false;

// --- MPU6050 / MPU6500 ---
byte mpuAddress = 0x68;
bool mpuConnected = false;
unsigned long lastMpuConnectionCheck = 0;
unsigned long lastMpuReconnectAttempt = 0;
const unsigned long MPU_CONNECTION_CHECK_INTERVAL = 1000;
const unsigned long MPU_RECONNECT_INTERVAL = 2000;
// Rep thresholds are measured from the sensor's own resting reading instead
// of assuming exactly 1.00 g. Cheap MPU modules often read 0.92-1.10 g at
// rest, which made the old fixed 1.33 g / 1.13 g thresholds miss reps or
// never rearm. With a perfect sensor these match the old thresholds.
const float REP_DELTA = 0.33;                    // movement needed to count a rep (g)
const float REST_DELTA = 0.13;                   // must settle below this before the next rep (g)
const float SMOOTHING_MS = 100.0;                // movement smoothing time constant
const float RESTING_ADAPT_MS = 5000.0;           // how quickly the resting reading is learned
const float STILL_LIMIT = 0.02;                  // change below this means the sensor is still (g)
const float RESTING_MIN = 0.85;
const float RESTING_MAX = 1.20;
const unsigned long MIN_REP_INTERVAL = 1500;     // fastest allowed rep
const unsigned long PEAK_HOLD_INTERVAL = 100;    // movement must last this long
const unsigned long REST_HOLD_INTERVAL = 500;    // stillness needed before next rep
const unsigned long EXERCISE_DONE_HOLD = 2500;   // show final rep before moving on
const unsigned long ACCEL_SAMPLE_INTERVAL = 20;

bool repStarted = false;
unsigned long restStartedAt = 0;
unsigned long peakStartedAt = 0;
unsigned long exerciseDoneAt = 0;
unsigned long lastRepTime = 0;
unsigned long lastAccelSample = 0;
unsigned long lastMagnitudeAt = 0;
int repsDone = 0;
float smoothedMagnitude = 1.0;
float restingMagnitude = 1.0;
bool restingReady = false;

// --- REP DIAGNOSTICS (Serial Monitor, 115200 baud) ---
// Prints one line per second during a workout so you can see whether the
// sensor is sampled often enough and how hard each movement is.
const bool REP_DEBUG = true;
unsigned long diagStartedAt = 0;
unsigned long diagSamples = 0;
unsigned long diagLongestGap = 0;
float diagPeakMovement = 0;

// --- WEB SERVER TIMING ---
// Every Wi-Fi call on the UNO R4 is a blocking command to its separate
// Wi-Fi chip over a 115200 baud serial link. These limits keep those calls
// from starving the accelerometer.
const unsigned long SERVER_POLL_INTERVAL = 25;    // check for page requests this often
const unsigned long REQUEST_READ_TIMEOUT = 300;   // wait this long for a request to arrive
const size_t RESPONSE_CHUNK_BYTES = 256;          // about 22 ms on the serial link
unsigned long lastServerPoll = 0;

// --- WORKOUT PLAN ---
const int NUM_EXERCISES = 3;
String exerciseNames[NUM_EXERCISES] = {
  "Squats",
  "Bicep Curls",
  "Shoulder Press"
};
int targetReps[NUM_EXERCISES] = {12, 10, 12};
String exerciseTips[NUM_EXERCISES] = {
  "Keep your back straight and go down until your thighs are parallel.",
  "Keep your elbows tucked and your movements controlled.",
  "Do not arch your back, push straight up to the sky."
};

// --- WORKOUT STATE ---
int workoutState = 0;  // 0 = Ready, 1 = Active, 2 = Finished
int currentRoutine = 0;
int actualReps[NUM_EXERCISES] = {0, 0, 0};
bool endedEarly = false;

String sessionId = "";
unsigned long stateRevision = 0;
unsigned long workoutStartTime = 0;
unsigned long totalWorkoutSeconds = 0;
long sumBPM = 0;
int countBPM = 0;
String speechText = "";

int safeRoutineIndex() {
  if (currentRoutine < 0) return 0;
  if (currentRoutine >= NUM_EXERCISES) return NUM_EXERCISES - 1;
  return currentRoutine;
}

String jsonEscape(const String &value) {
  String escaped;
  escaped.reserve(value.length() + 8);

  for (unsigned int i = 0; i < value.length(); i++) {
    char c = value.charAt(i);
    if (c == '\\' || c == '"') {
      escaped += '\\';
      escaped += c;
    } else if (c == '\n') {
      escaped += "\\n";
    } else if (c == '\r') {
      escaped += "\\r";
    } else if (c == '\t') {
      escaped += "\\t";
    } else if ((unsigned char)c >= 32) {
      escaped += c;
    }
  }

  return escaped;
}

// --- PATIENT NAME ---
// The local page sends the name with the Start command, for example
// POST /api/commands/start?t=123&name=Jane%20Doe
const unsigned int MAX_NAME_LENGTH = 40;

int hexValue(char c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'A' && c <= 'F') return c - 'A' + 10;
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

// Returns true when the request line has a name parameter. A badly
// encoded value is returned as an empty string so it fails validation.
bool readNameParam(const String &requestLine, String &decoded) {
  int start = requestLine.indexOf("?name=");
  if (start < 0) start = requestLine.indexOf("&name=");
  if (start < 0) return false;
  start += 6;

  int end = start;
  while (end < (int)requestLine.length()) {
    char c = requestLine.charAt(end);
    if (c == '&' || c == ' ') break;
    end++;
  }

  decoded = "";
  for (int i = start; i < end; i++) {
    char c = requestLine.charAt(i);
    if (c == '+') {
      c = ' ';
    } else if (c == '%') {
      if (i + 2 >= end) {
        decoded = "";
        return true;
      }
      int high = hexValue(requestLine.charAt(i + 1));
      int low = hexValue(requestLine.charAt(i + 2));
      if (high < 0 || low < 0) {
        decoded = "";
        return true;
      }
      c = (char)(high * 16 + low);
      i += 2;
    }
    decoded += c;
  }
  return true;
}

// Allows letters, numbers, spaces, hyphens, apostrophes, and periods.
// Repeated spaces are collapsed. The OLED font only supports these
// characters reliably.
bool cleanPatientName(const String &raw, String &clean) {
  clean = "";
  bool lastWasSpace = true;

  for (unsigned int i = 0; i < raw.length(); i++) {
    char c = raw.charAt(i);
    if (c == ' ') {
      if (!lastWasSpace) clean += ' ';
      lastWasSpace = true;
      continue;
    }

    bool allowed = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') ||
                   (c >= '0' && c <= '9') || c == '-' || c == '\'' || c == '.';
    if (!allowed) return false;
    clean += c;
    lastWasSpace = false;
  }

  clean.trim();
  return clean.length() > 0 && clean.length() <= MAX_NAME_LENGTH;
}

String makeSessionId() {
  String id = DEVICE_ID;
  id += "-";
  id += String(millis());
  id += "-";
  id += String((unsigned long)random(0x7FFFFFFF), HEX);
  return id;
}

void resetPulseAverage() {
  rateSpot = 0;
  validRateCount = 0;
  lastBeatSampleUs = 0;
  lowIrStartedUs = 0;
  lastValidBeatAt = 0;
  beatAvg = 0;
  irValue = 0;
  fingerPresent = false;
  for (byte i = 0; i < RATE_SIZE; i++) rates[i] = 0;
}

int calculatedAverageBPM() {
  if (countBPM <= 0) return 0;
  int average = sumBPM / countBPM;
  if (average < 20 || average > 255) return 0;
  return average;
}

void resetRepDetector() {
  repStarted = false;
  restStartedAt = 0;
  peakStartedAt = 0;
  exerciseDoneAt = 0;
  lastRepTime = millis();
  smoothedMagnitude = restingMagnitude;
}

void startWorkout() {
  if (workoutState == 1) return;

  workoutState = 1;
  currentRoutine = 0;
  repsDone = 0;
  endedEarly = false;
  workoutStartTime = millis();
  totalWorkoutSeconds = 0;
  sumBPM = 0;
  countBPM = 0;
  // Keep the already stable live BPM estimator running across Start.
  // Only the workout-specific average is reset here.
  resetRepDetector();

  for (int i = 0; i < NUM_EXERCISES; i++) actualReps[i] = 0;

  sessionId = makeSessionId();
  stateRevision++;
  speechText = "Let's go " + userName + "! First exercise: " +
               exerciseNames[0] + ". " + String(targetReps[0]) + " reps.";

  Serial.print("Workout started: ");
  Serial.println(sessionId);
}

void finishWorkout(bool wasEndedEarly) {
  if (workoutState != 1) return;

  if (currentRoutine >= 0 && currentRoutine < NUM_EXERCISES) {
    actualReps[currentRoutine] = repsDone;
  }

  workoutState = 2;
  endedEarly = wasEndedEarly;
  totalWorkoutSeconds = (millis() - workoutStartTime) / 1000;
  stateRevision++;

  if (wasEndedEarly) {
    speechText = "Workout ended early. Good effort " + userName + "!";
    Serial.println("Workout ended early");
  } else {
    speechText = "Workout complete! Fantastic job today, " + userName + "!";
    Serial.println("Workout completed");
  }
}

void skipExercise() {
  if (workoutState != 1 || currentRoutine >= NUM_EXERCISES) return;

  actualReps[currentRoutine] = repsDone;
  currentRoutine++;
  stateRevision++;

  if (currentRoutine >= NUM_EXERCISES) {
    finishWorkout(true);
    return;
  }

  repsDone = 0;
  resetRepDetector();
  speechText = "Next exercise: " + exerciseNames[currentRoutine] + ". " +
               String(targetReps[currentRoutine]) + " reps.";
  Serial.print("Skipped to: ");
  Serial.println(exerciseNames[currentRoutine]);
}

void endWorkout() {
  finishWorkout(true);
}

bool initializePulseSensor() {
  if (!particleSensor.begin(Wire, I2C_SPEED_FAST)) {
    pulseSensorConnected = false;
    resetPulseAverage();
    return false;
  }

  // Red + IR at 400 Hz with four-sample hardware averaging produces
  // an effective FIFO stream of approximately 100 records per second.
  particleSensor.setup(0x1F, 4, 2, 400, 411, 4096);
  particleSensor.setPulseAmplitudeRed(0x0A);
  particleSensor.setPulseAmplitudeGreen(0);
  pulseSensorConnected = true;
  resetPulseAverage();
  Serial.println("Pulse sensor connected");
  return true;
}

void checkPulseSensorConnection() {
  unsigned long now = millis();

  if (!pulseSensorConnected) {
    if (now - lastPulseReconnectAttempt < PULSE_RECONNECT_INTERVAL) return;
    lastPulseReconnectAttempt = now;
    Serial.println("Trying to reconnect pulse sensor...");
    if (!initializePulseSensor()) Serial.println("Pulse sensor still disconnected");
    return;
  }

  if (now - lastPulseConnectionCheck < PULSE_CONNECTION_CHECK_INTERVAL) return;
  lastPulseConnectionCheck = now;

  Wire.beginTransmission(PULSE_SENSOR_ADDR);
  if (Wire.endTransmission() != 0) {
    pulseSensorConnected = false;
    resetPulseAverage();
    Serial.println("Pulse sensor wire disconnected");
  }
}

void processPulseSample(uint32_t sample, uint32_t sampleTimeUs) {
  irValue = sample;
  bool detected = irValue >= 50000;

  if (!detected) {
    if (lowIrStartedUs == 0) lowIrStartedUs = sampleTimeUs;

    if (fingerPresent &&
        (uint32_t)(sampleTimeUs - lowIrStartedUs) >= FINGER_LOSS_INTERVAL_US) {
      resetPulseAverage();
      Serial.println("Finger removed from pulse sensor");
    }
    return;
  }

  lowIrStartedUs = 0;
  fingerPresent = true;

  if (!checkForBeat(irValue)) return;

  if (lastBeatSampleUs > 0) {
    uint32_t deltaUs = sampleTimeUs - lastBeatSampleUs;
    float instantBpm = 60000000.0 / deltaUs;

    if (instantBpm > 35 && instantBpm < 220) {
      int roundedBpm = (int)(instantBpm + 0.5);

      // Reject an isolated missed/double optical beat instead of allowing
      // one bad interval to pull an established reading far away.
      bool plausible = validRateCount < 3 || abs(roundedBpm - beatAvg) <= 30;
      if (plausible) {
        rates[rateSpot++] = (byte)roundedBpm;
        rateSpot %= RATE_SIZE;
        if (validRateCount < RATE_SIZE) validRateCount++;

        int total = 0;
        for (byte i = 0; i < validRateCount; i++) total += rates[i];
        beatAvg = total / validRateCount;

        if (workoutState == 1) {
          sumBPM += beatAvg;
          countBPM++;
        }

        lastValidBeatAt = millis();
        Serial.print("Live pulse: ");
        Serial.print(beatAvg);
        Serial.print(" BPM (instant ");
        Serial.print(roundedBpm);
        Serial.println(")");
      }
    }
  }

  lastBeatSampleUs = sampleTimeUs;
}

void samplePulseSensor() {
  if (!pulseSensorConnected) return;

  particleSensor.check();
  uint8_t queued = particleSensor.available();
  if (queued == 0) return;

  uint32_t sampleTimeUs = micros() -
      ((uint32_t)(queued - 1) * PULSE_SAMPLE_INTERVAL_US);

  while (particleSensor.available()) {
    processPulseSample(particleSensor.getFIFOIR(), sampleTimeUs);
    particleSensor.nextSample();
    sampleTimeUs += PULSE_SAMPLE_INTERVAL_US;
  }

  if (fingerPresent && lastValidBeatAt > 0 &&
      millis() - lastValidBeatAt > PULSE_STALE_INTERVAL) {
    rateSpot = 0;
    validRateCount = 0;
    lastBeatSampleUs = 0;
    lastValidBeatAt = 0;
    beatAvg = 0;
    for (byte i = 0; i < RATE_SIZE; i++) rates[i] = 0;
    Serial.println("Pulse signal lost; detecting again");
  }
}

bool wakeMpuAtAddress(byte address) {
  Wire.beginTransmission(address);
  Wire.write(0x6B);
  Wire.write(0);
  return Wire.endTransmission(true) == 0;
}

bool initializeMpuSensor() {
  if (wakeMpuAtAddress(0x68)) {
    mpuAddress = 0x68;
    mpuConnected = true;
  } else if (wakeMpuAtAddress(0x69)) {
    mpuAddress = 0x69;
    mpuConnected = true;
  } else {
    mpuConnected = false;
    return false;
  }

  // A reconnected sensor may be a different module, so learn its resting
  // reading again from the first sample.
  restingReady = false;
  resetRepDetector();
  Serial.print("MPU sensor connected at 0x");
  Serial.println(mpuAddress, HEX);
  return true;
}

void checkMpuConnection() {
  unsigned long now = millis();

  if (!mpuConnected) {
    if (now - lastMpuReconnectAttempt < MPU_RECONNECT_INTERVAL) return;
    lastMpuReconnectAttempt = now;
    Serial.println("Trying to reconnect MPU sensor...");
    if (!initializeMpuSensor()) Serial.println("MPU sensor still disconnected");
    return;
  }

  if (now - lastMpuConnectionCheck < MPU_CONNECTION_CHECK_INTERVAL) return;
  lastMpuConnectionCheck = now;
  Wire.beginTransmission(mpuAddress);
  if (Wire.endTransmission() != 0) {
    mpuConnected = false;
    resetRepDetector();
    Serial.println("MPU sensor wire disconnected");
  }
}

bool readAccelMagnitude(float &magnitude) {
  Wire.beginTransmission(mpuAddress);
  Wire.write(0x3B);
  if (Wire.endTransmission(false) != 0) {
    mpuConnected = false;
    resetRepDetector();
    Serial.println("MPU sensor read failed; reconnecting");
    return false;
  }

  Wire.requestFrom(mpuAddress, (byte)6, (byte)true);
  if (Wire.available() < 6) {
    mpuConnected = false;
    resetRepDetector();
    Serial.println("MPU sensor returned incomplete data");
    return false;
  }

  int16_t rawX = (Wire.read() << 8) | Wire.read();
  int16_t rawY = (Wire.read() << 8) | Wire.read();
  int16_t rawZ = (Wire.read() << 8) | Wire.read();

  float gX = rawX / 16384.0;
  float gY = rawY / 16384.0;
  float gZ = rawZ / 16384.0;
  magnitude = sqrt((gX * gX) + (gY * gY) + (gZ * gZ));
  return true;
}

void printRepDiagnostics(unsigned long now) {
  if (!REP_DEBUG || workoutState != 1) {
    diagStartedAt = 0;
    return;
  }
  if (diagStartedAt == 0) {
    diagStartedAt = now;
    diagSamples = 0;
    diagLongestGap = 0;
    diagPeakMovement = 0;
    return;
  }
  if (now - diagStartedAt < 1000) return;

  Serial.print("[Reps] samples/s=");
  Serial.print(diagSamples * 1000UL / (now - diagStartedAt));
  Serial.print(" longest gap=");
  Serial.print(diagLongestGap);
  Serial.print(" ms resting=");
  Serial.print(restingMagnitude, 3);
  Serial.print(" g peak movement=");
  Serial.print(diagPeakMovement, 3);
  Serial.print(" g (needs ");
  Serial.print(REP_DELTA, 2);
  Serial.print(") reps=");
  Serial.println(repsDone);

  diagStartedAt = now;
  diagSamples = 0;
  diagLongestGap = 0;
  diagPeakMovement = 0;
}

void sampleAccelerometer() {
  unsigned long now = millis();
  bool counting = workoutState == 1 && currentRoutine < NUM_EXERCISES;

  // The exercise is finished. Keep showing the final count (for example
  // 12/12) long enough for the page to display and say it, then move on.
  // No new reps are counted during this pause.
  if (counting && repsDone >= targetReps[currentRoutine]) {
    lastAccelSample = now;  // this pause is intentional, not a sampling gap
    if (exerciseDoneAt == 0) exerciseDoneAt = now;
    if (now - exerciseDoneAt < EXERCISE_DONE_HOLD) return;
    advanceAfterCompletedExercise();
    return;
  }

  if (!mpuConnected) return;
  if (now - lastAccelSample < ACCEL_SAMPLE_INTERVAL) return;
  unsigned long gap = now - lastAccelSample;
  lastAccelSample = now;

  // The sensor is also read before Start so it can learn its resting
  // reading while the patient gets ready. Reps are only counted when active.
  float magnitude;
  if (!readAccelMagnitude(magnitude)) return;

  if (!restingReady) {
    restingMagnitude = constrain(magnitude, RESTING_MIN, RESTING_MAX);
    smoothedMagnitude = restingMagnitude;
    lastMagnitudeAt = now;
    restingReady = true;
    return;
  }

  // Time-based smoothing behaves the same whether the loop is fast or slow.
  float dt = now - lastMagnitudeAt;
  if (dt > 200) dt = 200;
  lastMagnitudeAt = now;
  float change = magnitude - smoothedMagnitude;
  smoothedMagnitude += (1.0 - expf(-dt / SMOOTHING_MS)) * change;

  // Learn the resting reading only while the sensor is still and no rep
  // is in progress.
  if (!repStarted && peakStartedAt == 0 && fabsf(change) < STILL_LIMIT) {
    restingMagnitude += (1.0 - expf(-dt / RESTING_ADAPT_MS)) *
                        (smoothedMagnitude - restingMagnitude);
    restingMagnitude = constrain(restingMagnitude, RESTING_MIN, RESTING_MAX);
  }

  float movement = smoothedMagnitude - restingMagnitude;
  if (counting) {
    diagSamples++;
    if (gap > diagLongestGap) diagLongestGap = gap;
    if (movement > diagPeakMovement) diagPeakMovement = movement;
  }
  if (!counting) return;

  // A rep needs strong movement that lasts at least PEAK_HOLD_INTERVAL.
  // Short bumps and shakes reset the timer and are ignored.
  if (!repStarted && movement >= REP_DELTA) {
    if (peakStartedAt == 0) peakStartedAt = now;
  } else if (!repStarted) {
    peakStartedAt = 0;
  }

  // Count once, then stay locked through the downward movement.
  // Rearm only after the hand has been still for REST_HOLD_INTERVAL.
  if (!repStarted &&
      peakStartedAt != 0 &&
      now - peakStartedAt >= PEAK_HOLD_INTERVAL &&
      now - lastRepTime >= MIN_REP_INTERVAL) {
    repStarted = true;
    peakStartedAt = 0;
    restStartedAt = 0;
    repsDone++;
    if (repsDone > targetReps[currentRoutine]) repsDone = targetReps[currentRoutine];

    lastRepTime = now;
    stateRevision++;

    Serial.print("Rep counted at movement peak: ");
    Serial.println(repsDone);

    int repsLeft = targetReps[currentRoutine] - repsDone;
    if (repsLeft == 3) {
      speechText = "Almost there " + userName + ", just three more!";
    } else if (repsDone == targetReps[currentRoutine] / 2) {
      speechText = "Halfway done, " + userName + "!";
    }
  } else if (repStarted) {
    if (movement <= REST_DELTA) {
      if (restStartedAt == 0) {
        restStartedAt = now;
      } else if (now - restStartedAt >= REST_HOLD_INTERVAL) {
        repStarted = false;
        restStartedAt = 0;
      }
    } else {
      restStartedAt = 0;
    }
  }

}

void advanceAfterCompletedExercise() {
  actualReps[currentRoutine] = repsDone;
  currentRoutine++;
  stateRevision++;

  if (currentRoutine >= NUM_EXERCISES) {
    finishWorkout(false);
    return;
  }

  repsDone = 0;
  resetRepDetector();
  speechText = "Next exercise: " + exerciseNames[currentRoutine] + ". " +
               String(targetReps[currentRoutine]) + " reps.";
}

unsigned long currentElapsedSeconds() {
  if (workoutState == 1) return (millis() - workoutStartTime) / 1000;
  if (workoutState == 2) return totalWorkoutSeconds;
  return 0;
}

String workoutStateName() {
  if (workoutState == 1) return "active";
  if (workoutState == 2) return "finished";
  return "ready";
}

String buildStateJson() {
  int routine = safeRoutineIndex();
  String body;
  body.reserve(1500);

  body = "{\"deviceId\":\"" + jsonEscape(String(DEVICE_ID));
  body += "\",\"deviceName\":\"" + jsonEscape(String(DEVICE_NAME));
  body += "\",\"participantName\":\"" + jsonEscape(userName);
  body += "\",\"sessionId\":\"" + jsonEscape(sessionId);
  body += "\",\"revision\":" + String(stateRevision);
  body += ",\"state\":\"" + workoutStateName();
  body += "\",\"exerciseIndex\":" + String(routine);
  body += ",\"exerciseName\":\"" + jsonEscape(exerciseNames[routine]);
  body += "\",\"currentReps\":" + String(repsDone);
  body += ",\"targetReps\":" + String(targetReps[routine]);
  body += ",\"bpm\":" + String((pulseSensorConnected && fingerPresent) ? beatAvg : 0);
  body += ",\"pulseSensorConnected\":";
  body += pulseSensorConnected ? "true" : "false";
  body += ",\"fingerPresent\":";
  body += fingerPresent ? "true" : "false";
  body += ",\"elapsedSeconds\":" + String(currentElapsedSeconds());
  body += ",\"averageBpm\":" + String(calculatedAverageBPM());
  body += ",\"endedEarly\":";
  body += endedEarly ? "true" : "false";
  body += ",\"speechText\":\"" + jsonEscape(speechText);
  body += "\",\"exercises\":[";

  for (int i = 0; i < NUM_EXERCISES; i++) {
    if (i > 0) body += ",";

    int recordedReps = actualReps[i];
    if (workoutState == 1 && i == currentRoutine) recordedReps = repsDone;

    String resultStatus = "skipped";
    if (recordedReps >= targetReps[i]) resultStatus = "completed";
    else if (workoutState == 1 && i == currentRoutine) resultStatus = "active";

    body += "{\"exerciseIndex\":" + String(i);
    body += ",\"exerciseName\":\"" + jsonEscape(exerciseNames[i]);
    body += "\",\"targetReps\":" + String(targetReps[i]);
    body += ",\"actualReps\":" + String(recordedReps);
    body += ",\"status\":\"" + resultStatus + "\"}";
  }

  body += "]}";
  return body;
}

// Reads the sensors between slow Wi-Fi operations so reps are not missed
// while the board is talking to the page.
void serviceSensors() {
  samplePulseSensor();
  sampleAccelerometer();
}

// The UNO R4 WiFi sends every client.print() as a separate command to its
// Wi-Fi module, and the link to that module runs at 115200 baud (about
// 11.5 bytes per millisecond). One large write blocks the loop for its whole
// length: about 110 ms for a state reply and over a second for the page.
// Sending fixed-size chunks with sensor reads in between keeps every pause
// short while still avoiding many tiny writes.
void writeChunked(WiFiClient &client, const uint8_t *data, size_t length) {
  size_t sent = 0;
  while (sent < length) {
    size_t chunk = length - sent;
    if (chunk > RESPONSE_CHUNK_BYTES) chunk = RESPONSE_CHUNK_BYTES;
    if (client.write(data + sent, chunk) != chunk) return;
    sent += chunk;
    serviceSensors();
  }
}

String responseHeaders(const char *status, const char *contentType, int contentLength) {
  String headers = "HTTP/1.1 ";
  headers += status;
  headers += "\r\nContent-Type: ";
  headers += contentType;
  headers += "\r\nCache-Control: no-store\r\nConnection: close";
  if (contentLength >= 0) {
    headers += "\r\nContent-Length: ";
    headers += String(contentLength);
  }
  headers += "\r\n\r\n";
  return headers;
}

void sendResponse(WiFiClient &client, const char *status, const char *contentType, const String &body) {
  String response = responseHeaders(status, contentType, body.length());
  response += body;
  writeChunked(client, (const uint8_t *)response.c_str(), response.length());
}

void sendState(WiFiClient &client) {
  sendResponse(client, "200 OK", "application/json; charset=utf-8", buildStateJson());
}

void sendCommandResponse(WiFiClient &client, bool accepted, const char *message) {
  String body = "{\"ok\":";
  body += accepted ? "true" : "false";
  body += ",\"message\":\"";
  body += message;
  body += "\",\"state\":";
  body += buildStateJson();
  body += "}";
  sendResponse(client, accepted ? "200 OK" : "409 Conflict", "application/json; charset=utf-8", body);
}

const char MAIN_PAGE[] = R"HTML(<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CCCARE Wearable Tracker</title>
<style>
:root{color-scheme:dark;--bg:#080b11;--card:#151a25;--line:#303747;--text:#f6f8fb;--muted:#9ba5b8;--cyan:#25e0c0;--pink:#ff4d91;--amber:#ffb648;--red:#ff6474}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font-family:Arial,sans-serif;min-height:100vh}.wrap{width:min(620px,calc(100% - 28px));margin:0 auto;padding:28px 0 60px}h1{margin:4px 0 8px;font-size:clamp(28px,7vw,42px)}h2{margin:0;font-size:22px}.eyebrow{color:var(--cyan);font-size:12px;font-weight:800;letter-spacing:.15em;text-transform:uppercase}.muted{color:var(--muted)}.card{background:var(--card);border:1px solid var(--line);border-radius:20px;padding:20px;margin-top:18px}.row{display:flex;justify-content:space-between;align-items:center;gap:12px}.pill{border:1px solid var(--line);border-radius:999px;padding:8px 12px;color:var(--muted);font-size:13px}.pill.ok{color:var(--cyan);border-color:#256f66}.pill.bad{color:var(--red);border-color:#71333c}.metric{font-size:52px;font-weight:800;color:var(--cyan);margin:18px 0 4px}.bpm{font-size:28px;font-weight:800;color:var(--pink)}.buttons{display:grid;gap:10px;margin-top:18px}.two{grid-template-columns:1fr 1fr}button{border:0;border-radius:13px;padding:15px 16px;font-size:16px;font-weight:800;cursor:pointer;background:var(--cyan);color:#06120f}button.secondary{background:#302b52;color:#d9d0ff;border:1px solid #5b508e}button.danger{background:#3b1c24;color:#ff9aaa;border:1px solid #74303f}button:disabled{opacity:.45;cursor:wait}.hidden{display:none}.exercise{display:flex;justify-content:space-between;padding:12px 0;border-bottom:1px solid var(--line)}.exercise:last-child{border-bottom:0}.cloud-note{min-height:20px;margin-top:10px;font-size:13px;color:var(--muted)}.field{display:block;margin-top:16px;color:var(--muted);font-size:14px;font-weight:700}.field input{display:block;width:100%;margin-top:8px;padding:14px;border:1px solid var(--line);border-radius:12px;background:#0b0f17;color:var(--text);font-size:18px}.field input:focus{outline:2px solid var(--cyan);border-color:var(--cyan)}.field-error{min-height:18px;margin:8px 0 0;color:var(--red);font-size:14px}
</style>
</head>
<body>
<main class="wrap">
  <p class="eyebrow">CCCARE wearable tracker</p>
  <h1>Exercise session</h1>
  <div class="row">
    <span id="local-status" class="pill">Connecting to Arduino</span>
    <span id="cloud-status" class="pill">Cloud waiting</span>
  </div>
  <div class="buttons"><button id="voice-button" class="secondary">Enable / Test Voice</button></div>

  <section id="ready-view" class="card">
    <p class="eyebrow">Ready</p>
    <h2>Welcome</h2>
    <label class="field">Your name
      <input id="name-input" maxlength="40" autocomplete="off" autocapitalize="words" placeholder="Enter your name">
    </label>
    <p id="name-error" class="field-error" role="alert"></p>
    <p class="muted">Start when the sensor is secured.</p>
    <div class="buttons"><button id="start-button">Start Workout</button></div>
  </section>

  <section id="active-view" class="card hidden">
    <div class="row"><div><p class="eyebrow">Current exercise</p><h2 id="exercise-name">Squats</h2></div><strong id="timer">00:00</strong></div>
    <div class="metric"><span id="reps">0</span>/<span id="target">12</span></div>
    <p class="muted">Completed reps</p>
    <div class="row card"><span>Heart rate</span><span id="bpm" class="bpm">Wait...</span></div>
    <div class="buttons two">
      <button id="skip-button" class="secondary">Skip Exercise</button>
      <button id="end-button" class="danger">End Session</button>
    </div>
  </section>

  <section id="finished-view" class="card hidden">
    <p class="eyebrow">Session finished</p>
    <h2>Workout summary</h2>
    <div id="summary"></div>
    <label class="field">Name for the next workout
      <input id="restart-name-input" maxlength="40" autocomplete="off" autocapitalize="words" placeholder="Enter your name">
    </label>
    <p id="restart-name-error" class="field-error" role="alert"></p>
    <div class="buttons"><button id="restart-button">Restart Workout</button></div>
  </section>

  <p id="cloud-note" class="cloud-note">Keep this page open during the workout so it can save to Cloudflare.</p>
</main>
<script>
const $=id=>document.getElementById(id);
let current=null;
let localBusy=false;
let pollBusy=false;
let voiceEnabled=false;
let voiceSession='';
let spokenExercise=-1;
let spokenReps=0;
let lastEncouragement='';
let previousState='';

// Must match cleanPatientName() in the sketch.
const NAME_PATTERN=/^[A-Za-z0-9 .'\-]{1,40}$/;
const NAME_RULES='Use up to 40 letters, numbers, spaces, hyphens, apostrophes, or periods.';

function cleanName(value){
  return value.replace(/\s+/g,' ').trim();
}

if('speechSynthesis' in window)window.speechSynthesis.cancel();

function speakSafe(text){
  if(!voiceEnabled||!('speechSynthesis' in window)||typeof text!=='string')return;
  text=text.trim();
  if(!text||text.length>180||/[<>{}]/.test(text))return;
  const utterance=new SpeechSynthesisUtterance(text);
  utterance.rate=1;
  utterance.pitch=1;
  utterance.volume=1;
  window.speechSynthesis.speak(utterance);
}

function enableVoice(){
  voiceEnabled=true;
  if('speechSynthesis' in window){
    window.speechSynthesis.cancel();
    window.speechSynthesis.resume();
  }
  $('voice-button').textContent='Voice Enabled - Test Again';
}

function updateVoice(s){
  if(!voiceEnabled||!s.sessionId)return;

  if(voiceSession!==s.sessionId){
    voiceSession=s.sessionId;
    spokenExercise=s.exerciseIndex;
    spokenReps=0;
    lastEncouragement='';
  }

  if(spokenExercise!==s.exerciseIndex){
    spokenExercise=s.exerciseIndex;
    spokenReps=0;
  }

  if(s.state==='active'&&s.currentReps>spokenReps){
    if('speechSynthesis' in window)window.speechSynthesis.cancel();
    speakSafe(String(s.currentReps));
    spokenReps=s.currentReps;
  }else if(s.currentReps<spokenReps){
    spokenReps=s.currentReps;
  }

  if(s.speechText&&s.speechText!==lastEncouragement){
    speakSafe(s.speechText);
    lastEncouragement=s.speechText;
  }
}

function formatTime(seconds){
  seconds=Number(seconds)||0;
  return String(Math.floor(seconds/60)).padStart(2,'0')+':'+String(seconds%60).padStart(2,'0');
}

function render(s){
  current=s;
  $('local-status').textContent='Arduino connected';
  $('local-status').className='pill ok';
  $('ready-view').classList.toggle('hidden',s.state!=='ready');
  $('active-view').classList.toggle('hidden',s.state!=='active');
  $('finished-view').classList.toggle('hidden',s.state!=='finished');
  // Fill the restart box with this patient's name once, when the workout
  // finishes. Later polls leave it alone so typing is not overwritten.
  if(s.state==='finished'&&previousState!=='finished'&&!$('restart-name-input').value){
    $('restart-name-input').value=s.participantName||'';
  }
  previousState=s.state;
  $('exercise-name').textContent=s.exerciseName;
  $('reps').textContent=s.currentReps;
  $('target').textContent=s.targetReps;
  $('timer').textContent=formatTime(s.elapsedSeconds);
  $('bpm').textContent=!s.pulseSensorConnected?'Sensor disconnected':(!s.fingerPresent?'No finger':(s.bpm>0?s.bpm+' BPM':'Detecting...'));
  updateVoice(s);

  $('summary').innerHTML='';
  if(s.state==='finished'){
    const totals=document.createElement('p');
    totals.className='muted';
    totals.textContent='Time '+formatTime(s.elapsedSeconds)+' · Average BPM '+(s.averageBpm||'Unavailable');
    $('summary').appendChild(totals);
    s.exercises.forEach(item=>{
      const row=document.createElement('div');
      row.className='exercise';
      const name=document.createElement('strong');
      name.textContent=item.exerciseName;
      const result=document.createElement('span');
      result.textContent=item.actualReps+' / '+item.targetReps;
      row.append(name,result);
      $('summary').appendChild(row);
    });
  }
}

let failedPolls=0;
let lastStateAt=0;


async function fetchWithTimeout(url,options={},timeoutMs=2500){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs);
  try{return await fetch(url,{...options,cache:'no-store',signal:controller.signal});}
  finally{clearTimeout(timer);}
}

function tickTimer(){
  if(!current||current.state!=='active'||!lastStateAt)return;
  const extra=Math.floor((Date.now()-lastStateAt)/1000);
  $('timer').textContent=formatTime(current.elapsedSeconds+extra);
}

async function refreshState(){
  if(pollBusy)return;
  pollBusy=true;
  try{
    const response=await fetchWithTimeout('/state?t='+Date.now());
    if(!response.ok)throw new Error('Arduino request failed');
    const s=await response.json();
    failedPolls=0;
    lastStateAt=Date.now();
    render(s);
    syncCloud(s);
  }catch(error){
    failedPolls++;
    if(failedPolls>=3){
      $('local-status').textContent='Arduino disconnected';
      $('local-status').className='pill bad';
    }else{
      $('local-status').textContent='Reconnecting...';
      $('local-status').className='pill';
    }
  }finally{pollBusy=false;}
}

const CLOUD_API='https://cccare-exercise-tracker.cccare-project.workers.dev/api/v1';
let sync=null;

function setCloudStatus(text,kind=''){
  $('cloud-status').textContent=text;
  $('cloud-status').className='pill '+kind;
}

function getSync(id){
  if(sync&&sync.sessionId===id)return sync;
  const fallback={sessionId:id,started:false,completed:false,sequence:0,lastRevision:-1,lastUpload:0,retryAt:0,busy:false};
  try{sync={...fallback,...JSON.parse(localStorage.getItem('cccare-cloud-sync:'+id)||'{}'),busy:false};}
  catch{sync=fallback;}
  return sync;
}

function saveSync(){
  if(sync)localStorage.setItem('cccare-cloud-sync:'+sync.sessionId,JSON.stringify({...sync,busy:false}));
}

async function cloudPost(path,payload){
  const response=await fetchWithTimeout(CLOUD_API+path,{
    method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify(payload)
  },8000);
  const data=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(data.error||('Cloud error '+response.status));
  return data;
}

async function syncCloud(s){
  if(!s.sessionId||s.state==='ready')return;
  const state=getSync(s.sessionId);
  if(state.busy||Date.now()<state.retryAt)return;

  let action='';
  if(!state.started)action='start';
  else if(s.state==='finished'&&!state.completed)action='complete';
  else if(s.state==='active'&&((s.revision!==state.lastRevision&&Date.now()-state.lastUpload>=1000)||Date.now()-state.lastUpload>=10000))action='update';
  else{
    if(state.completed)setCloudStatus('Cloud saved','ok');
    return;
  }

  state.busy=true;
  try{
    if(action==='start'){
      await cloudPost('/workouts/start',{deviceId:s.deviceId,deviceName:s.deviceName,participantName:s.participantName,sessionId:s.sessionId});
      state.started=true;
    }else if(action==='update'){
      state.sequence++;
      await cloudPost('/workouts/update',{
        deviceId:s.deviceId,sessionId:s.sessionId,exerciseIndex:s.exerciseIndex,exerciseName:s.exerciseName,
        currentReps:s.currentReps,targetReps:s.targetReps,bpm:s.bpm>=20?s.bpm:null,
        elapsedSeconds:s.elapsedSeconds,sequence:state.sequence,message:'Workout in progress'
      });
      state.lastRevision=s.revision;
    }else{
      await cloudPost('/workouts/complete',{
        deviceId:s.deviceId,sessionId:s.sessionId,status:s.endedEarly?'ended_early':'completed',
        durationSeconds:s.elapsedSeconds,averageBpm:s.averageBpm>=20?s.averageBpm:null,
        exercises:s.exercises.map(item=>({exerciseIndex:item.exerciseIndex,exerciseName:item.exerciseName,
          targetReps:item.targetReps,actualReps:item.actualReps,status:item.actualReps>=item.targetReps?'completed':'skipped'}))
      });
      state.completed=true;
    }
    state.lastUpload=Date.now();
    state.retryAt=0;
    setCloudStatus(state.completed?'Cloud saved':'Cloud connected','ok');
    $('cloud-note').textContent='';
  }catch(error){
    state.retryAt=Date.now()+5000;
    setCloudStatus('Cloud retrying','bad');
    $('cloud-note').textContent=error.message+'; keep this page open and it will retry.';
  }finally{
    state.busy=false;
    saveSync();
  }
}

function setButtonsDisabled(value){
  ['start-button','skip-button','end-button','restart-button'].forEach(id=>$(id).disabled=value);
}

async function sendCommand(command,name){
  if(localBusy)return;
  localBusy=true;
  setButtonsDisabled(true);
  try{
    let url='/api/commands/'+encodeURIComponent(command)+'?t='+Date.now();
    if(name)url+='&name='+encodeURIComponent(name);
    const response=await fetchWithTimeout(url,{method:'POST'},3000);
    const result=await response.json().catch(()=>({}));
    if(!response.ok||result.ok!==true)throw new Error(result.message||'Command failed');
    lastStateAt=Date.now();
    if(command==='start'){
      $('name-input').value='';
      $('restart-name-input').value='';
    }
    render(result.state);
    syncCloud(result.state);
  }catch(error){
    $('local-status').textContent='Command failed - press again';
    $('local-status').className='pill bad';
    if(command==='start'){
      $('name-error').textContent=error.message;
      $('restart-name-error').textContent=error.message;
    }
  }finally{
    localBusy=false;
    setButtonsDisabled(false);
  }
}

$('voice-button').addEventListener('click',()=>{
  enableVoice();
  speakSafe('Voice enabled. I will count your repetitions and encourage you.');
});
function startWithName(inputId,errorId,spoken){
  const name=cleanName($(inputId).value);
  if(!NAME_PATTERN.test(name)){
    $(errorId).textContent=name?NAME_RULES:'Please enter your name.';
    $(inputId).focus();
    return;
  }
  $(errorId).textContent='';
  $(inputId).value=name;
  enableVoice();
  speakSafe(spoken);
  sendCommand('start',name);
}

$('start-button').addEventListener('click',()=>startWithName('name-input','name-error','Starting workout'));
$('restart-button').addEventListener('click',()=>startWithName('restart-name-input','restart-name-error','Restarting workout'));
$('name-input').addEventListener('input',()=>{$('name-error').textContent='';});
$('restart-name-input').addEventListener('input',()=>{$('restart-name-error').textContent='';});
$('name-input').addEventListener('keydown',event=>{
  if(event.key==='Enter')startWithName('name-input','name-error','Starting workout');
});
$('restart-name-input').addEventListener('keydown',event=>{
  if(event.key==='Enter')startWithName('restart-name-input','restart-name-error','Restarting workout');
});
$('skip-button').addEventListener('click',()=>sendCommand('skip'));
$('end-button').addEventListener('click',()=>sendCommand('end'));
refreshState();
setInterval(refreshState,1000);
setInterval(tickTimer,1000);
</script>
</body>
</html>)HTML";

void sendMainPage(WiFiClient &client) {
  size_t pageLength = strlen(MAIN_PAGE);
  String headers = responseHeaders("200 OK", "text/html; charset=utf-8", pageLength);
  client.write((const uint8_t *)headers.c_str(), headers.length());
  writeChunked(client, (const uint8_t *)MAIN_PAGE, pageLength);
}

void handleWebClient() {
  // Asking the Wi-Fi chip for a new connection takes a few milliseconds,
  // so do it every 25 ms instead of on every loop pass.
  if (millis() - lastServerPoll < SERVER_POLL_INTERVAL) return;
  lastServerPoll = millis();

  WiFiClient client = server.available();
  if (!client) return;

  client.setTimeout(10);
  unsigned long started = millis();
  String requestLine = "";
  bool lineComplete = false;

  // The old 10 ms limit was shorter than two Wi-Fi chip round trips, so
  // requests were often dropped and the page froze. Wait longer, but keep
  // reading the sensors while waiting.
  while (client.connected() && millis() - started < REQUEST_READ_TIMEOUT && !lineComplete) {
    serviceSensors();
    while (client.available()) {
      char c = client.read();
      if (c == '\n') {
        lineComplete = true;
        break;
      }
      if (c != '\r' && requestLine.length() < 240) requestLine += c;
    }
  }

  if (!lineComplete) {
    client.stop();
    return;
  }

  if (requestLine.startsWith("GET /api/state") ||
      requestLine.startsWith("GET /state") ||
      requestLine.startsWith("GET /data")) {
    sendState(client);
  } else if ((requestLine.startsWith("POST /api/commands/start") ||
              requestLine.indexOf("cmd=start") >= 0)) {
    // Without a name parameter the current name is kept, so older
    // clients that only send "start" still work.
    String rawName;
    String cleanName;
    bool hasName = readNameParam(requestLine, rawName);
    bool nameOk = !hasName || cleanPatientName(rawName, cleanName);
    bool alreadyActive = workoutState == 1;
    bool accepted = nameOk && !alreadyActive;

    if (accepted) {
      if (hasName) userName = cleanName;
      startWorkout();
    }

    const char *message = "Workout started.";
    if (alreadyActive) message = "Workout is already active.";
    else if (!nameOk) message = "Use up to 40 letters, numbers, spaces, hyphens, apostrophes, or periods.";
    sendCommandResponse(client, accepted, message);
  } else if ((requestLine.startsWith("POST /api/commands/skip") ||
              requestLine.indexOf("cmd=skip") >= 0)) {
    bool accepted = workoutState == 1 && currentRoutine < NUM_EXERCISES;
    if (accepted) skipExercise();
    sendCommandResponse(client, accepted, accepted ? "Exercise skipped." : "No active exercise to skip.");
  } else if ((requestLine.startsWith("POST /api/commands/end") ||
              requestLine.indexOf("cmd=end") >= 0)) {
    bool accepted = workoutState == 1;
    if (accepted) endWorkout();
    sendCommandResponse(client, accepted, accepted ? "Workout ended." : "No active workout to end.");
  } else {
    sendMainPage(client);
  }

  client.stop();
}

void printLivePulseOnOLED() {
  if (!pulseSensorConnected) {
    display.println("Pulse: WIRE ERROR");
  } else if (!fingerPresent) {
    display.println("Pulse: No Finger");
  } else if (beatAvg == 0) {
    display.println("BPM: Detecting...");
  } else {
    display.print("Live BPM: ");
    display.println(beatAvg);
  }
}

void updateOLED() {
  if (millis() - lastScreenUpdate < SCREEN_REFRESH_RATE) return;
  lastScreenUpdate = millis();

  display.clearDisplay();
  display.setCursor(0, 0);

  if (workoutState == 0) {
    display.println("Ready to workout");
    display.print("WiFi: ");
    display.println(wifiOnline ? "Online" : "Offline");
    if (wifiOnline) {
      display.print("http://");
      display.println(localIP);
    }
    if (!mpuConnected) display.println("Motion: WIRE ERR");
    display.println();
    printLivePulseOnOLED();
  } else if (workoutState == 1) {
    int routine = safeRoutineIndex();
    display.println(exerciseNames[routine]);
    display.print("Reps: ");
    display.print(repsDone);
    display.print("/");
    display.println(targetReps[routine]);
    display.print("WiFi: ");
    display.println(wifiOnline ? "Online" : "Offline");
    if (!mpuConnected) display.println("Motion: WIRE ERR");
    printLivePulseOnOLED();
  } else {
    display.println("Workout Complete!");
    display.print("Time: ");
    display.print(totalWorkoutSeconds);
    display.println(" sec");
    printLivePulseOnOLED();
    display.print("WiFi: ");
    display.println(wifiOnline ? "Online" : "Offline");
  }

  display.display();
}

void startLocalServerIfConnected() {
  if (WiFi.status() != WL_CONNECTED) return;

  delay(1000);
  localIP = WiFi.localIP();
  if (localIP[0] == 0) return;

  server.begin();
  localServerStarted = true;
  Serial.println("Hotspot connected");
  Serial.print("Local control page: http://");
  Serial.println(localIP);
  Serial.println("The laptop bridge forwards workouts to the cloud; the local page remains available as a fallback.");
}

void connectToWiFi() {
  display.clearDisplay();
  display.setCursor(0, 0);
  display.println("Starting sensors...");
  display.println("WiFi optional");
  display.display();

  Serial.print("Connecting to hotspot: ");
  Serial.println(ssid);
  lastWiFiAttempt = millis();
  WiFi.begin(ssid, pass);

  if (WiFi.status() == WL_CONNECTED) {
    wifiOnline = true;
    startLocalServerIfConnected();
  } else {
    localServerStarted = false;
    Serial.println("Hotspot unavailable; pulse monitor remains active");
  }
}

// Asking the Wi-Fi module for its status is slow on the UNO R4, so the
// result is refreshed once per second instead of on every loop pass.
void refreshWiFiStatus() {
  if (millis() - lastWiFiStatusCheck < 1000) return;
  lastWiFiStatusCheck = millis();
  bool nowOnline = WiFi.status() == WL_CONNECTED;
  if (wifiOnline && !nowOnline) Serial.println("[WiFi] Hotspot connection lost");
  if (!wifiOnline && nowOnline) Serial.println("[WiFi] Hotspot connection restored");
  wifiOnline = nowOnline;
}

void maintainWiFi() {
  unsigned long previousCheck = lastWiFiStatusCheck;
  refreshWiFiStatus();
  bool justChecked = lastWiFiStatusCheck != previousCheck;

  if (wifiOnline) {
    // WiFi.localIP() costs two Wi-Fi chip round trips. It used to run on
    // every loop pass, which was the largest drain on sensor timing. Now it
    // only runs with the once-per-second status check.
    if (!justChecked && localServerStarted) return;
    IPAddress latestIP = WiFi.localIP();
    if (!localServerStarted || (latestIP != localIP && latestIP[0] != 0)) {
      localIP = latestIP;
      server.begin();
      localServerStarted = true;
      Serial.print("Local control page: http://");
      Serial.println(localIP);
    }
    return;
  }

  localServerStarted = false;

  // Keep pulse and movement sampling uninterrupted during a workout
  // or while a finger is currently on the pulse sensor.
  if (workoutState == 1 || fingerPresent) return;
  if (millis() - lastWiFiAttempt < WIFI_RETRY_INTERVAL) return;

  lastWiFiAttempt = millis();
  Serial.println("Trying hotspot again...");
  WiFi.begin(ssid, pass);

  if (WiFi.status() == WL_CONNECTED) {
    wifiOnline = true;
    startLocalServerIfConnected();
  } else {
    Serial.println("Still offline; pulse monitor remains active");
  }
}

void setup() {
  Serial.begin(115200);
  delay(1500);
  Wire.begin();
  randomSeed(analogRead(A0) ^ micros());

  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    Serial.println("SSD1306 display not found");
    while (true) delay(1000);
  }

  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(WHITE);

  if (!initializeMpuSensor()) {
    Serial.println("MPU sensor not found at 0x68 or 0x69; reconnect its wires to retry");
    display.setCursor(0, 0);
    display.println("Motion: WIRE ERROR");
    display.println("Reconnect sensor");
    display.display();
  }

  if (!initializePulseSensor()) {
    Serial.println("MAX30102 not found; reconnect its wires to retry");
    display.clearDisplay();
    display.setCursor(0, 0);
    display.println("Pulse: WIRE ERROR");
    display.println("Reconnect sensor");
    display.display();
  }

  if (WiFi.status() == WL_NO_MODULE) {
    Serial.println("WiFi module not found");
    display.setCursor(0, 0);
    display.println("WiFi module error");
    display.display();
    while (true) delay(1000);
  }

  Serial.print("WiFi firmware: ");
  Serial.println(WiFi.firmwareVersion());
  WiFi.setTimeout(3000);
  connectToWiFi();
  lastScreenUpdate = millis();
}

void loop() {
  checkPulseSensorConnection();
  checkMpuConnection();
  samplePulseSensor();
  sampleAccelerometer();
  samplePulseSensor();
  updateOLED();
  samplePulseSensor();
  handleWebClient();
  samplePulseSensor();
  maintainWiFi();
  printRepDiagnostics(millis());
}
