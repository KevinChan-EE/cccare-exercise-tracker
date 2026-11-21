#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include "MAX30105.h"
#include "heartRate.h"
#include <WiFiS3.h>
#include <math.h>

// Wi-Fi credentials are in secrets.h, which is not committed to git.
// Copy secrets.example.h to secrets.h and enter your network name and password.
#include "secrets.h"
String userName = "Test Patient";

// ============================================================
// DEVICE SETTINGS
// ============================================================
const char DEVICE_ID[] = "arduino-uno-r4-1";
const char DEVICE_NAME[] = "Wearable Tracker 01";

// --- DIRECT CLOUD CONNECTION (Phase 5) ---
// The tracker sends workouts to the website and fetches the patient's Start,
// Skip and End commands itself, over HTTPS, so no laptop bridge is needed.
// It only runs when secrets.h holds a real DEVICE_SECRET. Do not run the
// laptop bridge at the same time.
const char CLOUD_HOST[] = "cccare-exercise-tracker.cccare-project.workers.dev";
const unsigned long CLOUD_POLL_INTERVAL = 2000;      // fetch commands (also the "online" check-in)
const unsigned long CLOUD_UPDATE_INTERVAL = 2000;    // live update during a workout
const unsigned long CLOUD_CHANGE_MIN_INTERVAL = 500; // a new rep or exercise is sent this soon
const unsigned long CLOUD_RESPONSE_TIMEOUT = 5000;
const unsigned long CLOUD_RETRY_MIN = 2000;
const unsigned long CLOUD_RETRY_MAX = 30000;
// A secure connection takes 1-3 seconds to open and blocks the sensors for
// that whole time, so the connection is kept open between requests and is
// re-opened at most this often while a workout is running.
const unsigned long CLOUD_RECONNECT_DURING_WORKOUT = 20000;
const size_t CLOUD_MAX_RESPONSE = 2048;

WiFiSSLClient cloudClient;
bool cloudEnabled = false;
bool cloudHealthy = false;
String cloudSessionId = "";
bool cloudStarted = false;
bool cloudCompleted = false;
unsigned long cloudSequence = 0;
unsigned long lastSentRevision = 0;
unsigned long lastCloudPoll = 0;
unsigned long lastCloudUpdate = 0;
unsigned long lastCloudConnectAttempt = 0;
unsigned long cloudRetryAt = 0;
unsigned long cloudRetryDelay = CLOUD_RETRY_MIN;
String lastCloudError = "";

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
// How long the last good reading is kept on screen while the finger stays
// on the sensor but no new beat is accepted (movement, pressure changes).
const unsigned long PULSE_STALE_INTERVAL = 10000;

// MAX30102 FIFO registers. The sketch reads the sensor's own 32-sample FIFO
// directly because the SparkFun library buffers only 4 samples (40 ms at
// 100 Hz), so any slower loop pass silently dropped pulse samples.
const byte MAX_REG_FIFO_WR_PTR = 0x04;
const byte MAX_REG_FIFO_OVF = 0x05;
const byte MAX_REG_FIFO_RD_PTR = 0x06;
const byte MAX_REG_FIFO_DATA = 0x07;
const byte MAX_REG_MODE_CONFIG = 0x09;
// Counts how often a sensor had reset itself and was set up again.
unsigned long sensorRecoveries = 0;
const byte PULSE_FIFO_DEPTH = 32;
const byte PULSE_BYTES_PER_SAMPLE = 6;  // Red + IR, 3 bytes each
const byte PULSE_SAMPLES_PER_READ = 5;  // 30 bytes fits the I2C buffer

// Beats rejected as implausible are remembered. If several in a row agree
// with each other, the heart rate really changed, so the average restarts
// from them instead of rejecting every beat until the reading times out.
const byte RETRAIN_BEATS = 3;
const int RETRAIN_TOLERANCE_BPM = 12;
int rejectedRates[RETRAIN_BEATS] = {0, 0, 0};
byte rejectedCount = 0;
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
// Calibration offsets for this sensor module, added to each axis in g.
// This module's Z axis reads about 0.46 g too high. Without correction the
// resting reading swings from 0.54 g to 1.46 g as the wrist turns, so reps
// are missed or never end. If you swap in a different sensor, lay it flat
// and still, read the axes from the "[Reps]" Serial line, and set these so
// X and Y read about 0.00 and Z reads about 1.00.
const float X_OFFSET = 0.00;
const float Y_OFFSET = 0.03;
const float Z_OFFSET = -0.46;

// Rep logic from the working group version: a rep starts when movement goes
// above REP_THRESHOLD and is counted when it settles back below
// REST_THRESHOLD.
const float REP_THRESHOLD = 1.35;                // g
const float REST_THRESHOLD = 1.10;               // g
const float SMOOTHING_MS = 45.0;                 // about the same as the old 0.8/0.2 filter
const unsigned long MIN_REP_INTERVAL = 600;      // fastest allowed rep
const unsigned long EXERCISE_DONE_HOLD = 2500;   // show final rep before moving on
const unsigned long ACCEL_SAMPLE_INTERVAL = 10;

// Bicep curls and shoulder presses make two movement bursts per rep: the
// lift and the lowering. The first burst is counted and the second (the
// return) is ignored if it arrives within RETURN_WINDOW. Squats are unchanged.
const unsigned long RETURN_WINDOW = 4000;        // ms after a counted rep
bool ignoreNextBurst = false;
unsigned long ignoreUntil = 0;

// Moving the arm into the starting position is not a rep. For curls and
// presses, nothing is counted until the hand has been still in the start
// position for SETUP_STILL_MS.
const unsigned long SETUP_STILL_MS = 1000;
const float STILL_LOW = 0.90;   // g
const float STILL_HIGH = 1.10;  // g
bool setupDone = false;
unsigned long stillSince = 0;

bool repStarted = false;
unsigned long exerciseDoneAt = 0;
unsigned long lastRepTime = 0;
unsigned long lastAccelSample = 0;
unsigned long lastMagnitudeAt = 0;
int repsDone = 0;
float smoothedMagnitude = 1.0;
float lastAxisX = 0;
float lastAxisY = 0;
float lastAxisZ = 0;

// --- REP DIAGNOSTICS (Serial Monitor, 115200 baud) ---
// Prints one line per second during a workout so you can see whether the
// sensor is sampled often enough and how hard each movement is.
const bool REP_DEBUG = true;
unsigned long diagStartedAt = 0;
unsigned long diagSamples = 0;
unsigned long diagLongestGap = 0;
float diagHigh = 0;
float diagLow = 10;

// --- WEB SERVER TIMING ---
// Every Wi-Fi call on the UNO R4 is a blocking command to its separate
// Wi-Fi chip over a 115200 baud serial link. These limits keep those calls
// from starving the accelerometer.
const unsigned long SERVER_POLL_INTERVAL = 25;    // check for page requests this often
const unsigned long REQUEST_READ_TIMEOUT = 300;   // wait this long for a request to arrive
const size_t RESPONSE_CHUNK_BYTES = 256;          // about 22 ms on the serial link
unsigned long lastServerPoll = 0;

// --- WORKOUT PLAN ---
// Start from the patient page sends that patient's plan (set by staff). The
// local page's Start uses the last plan received, or this default.
const int MAX_EXERCISES = 6;
const unsigned int MAX_EXERCISE_NAME = 20;  // fits on one OLED line
int numExercises = 3;
String exerciseNames[MAX_EXERCISES] = {
  "Squats",
  "Bicep Curls",
  "Shoulder Press"
};
int targetReps[MAX_EXERCISES] = {12, 10, 12};
// true when the lift and the return are two movement bursts that count as
// one rep (curls, presses); false for one movement per rep (squats).
bool exerciseReturnBurst[MAX_EXERCISES] = {false, true, true};

// --- WORKOUT STATE ---
int workoutState = 0;  // 0 = Ready, 1 = Active, 2 = Finished
int currentRoutine = 0;
int actualReps[MAX_EXERCISES] = {0, 0, 0, 0, 0, 0};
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
  if (currentRoutine >= numExercises) return numExercises - 1;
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
  rejectedCount = 0;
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
  ignoreNextBurst = false;
  setupDone = false;
  stillSince = 0;
  exerciseDoneAt = 0;
  lastRepTime = millis();
  smoothedMagnitude = 1.0;
}

bool exerciseHasReturnBurst(int routine) {
  return routine >= 0 && routine < numExercises && exerciseReturnBurst[routine];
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

  for (int i = 0; i < numExercises; i++) actualReps[i] = 0;

  sessionId = makeSessionId();
  stateRevision++;
  speechText = "Let's go " + userName + "! First exercise: " +
               exerciseNames[0] + ". " + String(targetReps[0]) + " reps.";

  Serial.print("Workout started: ");
  Serial.println(sessionId);
}

void finishWorkout(bool wasEndedEarly) {
  if (workoutState != 1) return;

  if (currentRoutine >= 0 && currentRoutine < numExercises) {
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
  if (workoutState != 1 || currentRoutine >= numExercises) return;

  actualReps[currentRoutine] = repsDone;
  currentRoutine++;
  stateRevision++;

  if (currentRoutine >= numExercises) {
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
    // The tracker works without the pulse sensor, so keep retrying quietly:
    // report the first failed attempt, then about every 30 seconds.
    static unsigned long failedAttempts = 0;
    if (initializePulseSensor()) {
      failedAttempts = 0;
    } else if (failedAttempts++ % 15 == 0) {
      Serial.println("Pulse sensor not connected; reps still count, heart rate is skipped");
    }
    return;
  }

  if (now - lastPulseConnectionCheck < PULSE_CONNECTION_CHECK_INTERVAL) return;
  lastPulseConnectionCheck = now;

  Wire.beginTransmission(PULSE_SENSOR_ADDR);
  if (Wire.endTransmission() != 0) {
    pulseSensorConnected = false;
    resetPulseAverage();
    Serial.println("Pulse sensor wire disconnected");
    return;
  }

  // A split-second power loss (a loose wire moving during exercise) restarts
  // the sensor in its power-on state: LEDs off, no samples, so the page shows
  // "No finger" forever even though the sensor still answers. Its mode
  // register is 0x03 (Red + IR) once set up and 0x00 after a power-on reset.
  byte mode;
  if (readPulseRegister(MAX_REG_MODE_CONFIG, mode) && (mode & 0x87) != 0x03) {
    sensorRecoveries++;
    Serial.println("Pulse sensor had reset itself (power blip or loose wire); setting it up again");
    initializePulseSensor();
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
      bool retrained = false;

      if (!plausible) {
        // Start a new run if this beat disagrees with the previous rejected one.
        if (rejectedCount > 0 &&
            abs(roundedBpm - rejectedRates[rejectedCount - 1]) > RETRAIN_TOLERANCE_BPM) {
          rejectedCount = 0;
        }
        rejectedRates[rejectedCount++] = roundedBpm;

        if (rejectedCount >= RETRAIN_BEATS) {
          for (byte i = 0; i < RATE_SIZE; i++) rates[i] = 0;
          for (byte i = 0; i < RETRAIN_BEATS; i++) rates[i] = (byte)rejectedRates[i];
          validRateCount = RETRAIN_BEATS;
          rateSpot = RETRAIN_BEATS % RATE_SIZE;
          rejectedCount = 0;
          retrained = true;
          Serial.println("Heart rate changed; pulse average restarted");
        }
      }

      if (plausible || retrained) {
        if (plausible) {
          rejectedCount = 0;
          rates[rateSpot++] = (byte)roundedBpm;
          rateSpot %= RATE_SIZE;
          if (validRateCount < RATE_SIZE) validRateCount++;
        }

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

bool readPulseRegister(byte reg, byte &value) {
  Wire.beginTransmission(PULSE_SENSOR_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission() != 0) return false;
  if (Wire.requestFrom(PULSE_SENSOR_ADDR, (uint8_t)1) != 1) return false;
  value = Wire.read();
  return true;
}

uint32_t readPulseValue() {
  uint32_t value = ((uint32_t)Wire.read() << 16);
  value |= ((uint32_t)Wire.read() << 8);
  value |= (uint32_t)Wire.read();
  return value & 0x3FFFF;  // 18-bit sample
}

void samplePulseSensor() {
  if (!pulseSensorConnected) return;

  byte writePtr = 0;
  byte overflow = 0;
  byte readPtr = 0;
  if (!readPulseRegister(MAX_REG_FIFO_WR_PTR, writePtr) ||
      !readPulseRegister(MAX_REG_FIFO_OVF, overflow) ||
      !readPulseRegister(MAX_REG_FIFO_RD_PTR, readPtr)) {
    return;  // checkPulseSensorConnection() handles a lost sensor.
  }

  byte queued = (writePtr - readPtr) & (PULSE_FIFO_DEPTH - 1);
  // A full FIFO has equal pointers, so the overflow counter tells it apart
  // from an empty one.
  if (overflow > 0 && queued == 0) queued = PULSE_FIFO_DEPTH;

  if (overflow > 0) {
    // The loop was blocked for over 320 ms and samples were lost. The gap
    // would corrupt the next beat interval, so restart interval timing, and
    // do not count the blocked time against the current reading.
    lastBeatSampleUs = 0;
    if (lastValidBeatAt > 0) lastValidBeatAt = millis();
    Serial.print("Pulse sensor: ");
    Serial.print(overflow);
    Serial.println(" samples dropped while the loop was busy");
  }

  if (queued > 0) {
    uint32_t sampleTimeUs = micros() -
        ((uint32_t)(queued - 1) * PULSE_SAMPLE_INTERVAL_US);

    while (queued > 0) {
      byte batch = queued > PULSE_SAMPLES_PER_READ ? PULSE_SAMPLES_PER_READ : queued;
      byte bytesWanted = batch * PULSE_BYTES_PER_SAMPLE;

      Wire.beginTransmission(PULSE_SENSOR_ADDR);
      Wire.write(MAX_REG_FIFO_DATA);
      if (Wire.endTransmission() != 0) return;
      if (Wire.requestFrom(PULSE_SENSOR_ADDR, bytesWanted) != bytesWanted) return;

      for (byte i = 0; i < batch; i++) {
        readPulseValue();                 // Red, not used for heart rate
        uint32_t ir = readPulseValue();
        processPulseSample(ir, sampleTimeUs);
        sampleTimeUs += PULSE_SAMPLE_INTERVAL_US;
      }
      queued -= batch;
    }
  }

  if (fingerPresent && lastValidBeatAt > 0 &&
      millis() - lastValidBeatAt > PULSE_STALE_INTERVAL) {
    rateSpot = 0;
    validRateCount = 0;
    lastBeatSampleUs = 0;
    lastValidBeatAt = 0;
    beatAvg = 0;
    rejectedCount = 0;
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
    return;
  }

  // After a split-second power loss the MPU restarts asleep (PWR_MGMT_1 bit
  // 0x40). It still answers but returns frozen readings, so no reps count.
  byte power;
  if (readMpuRegister(0x6B, power) && (power & 0x40)) {
    sensorRecoveries++;
    Serial.println("MPU sensor had reset itself (power blip or loose wire); waking it again");
    initializeMpuSensor();
  }
}

bool readMpuRegister(byte reg, byte &value) {
  Wire.beginTransmission(mpuAddress);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(mpuAddress, (byte)1, (byte)true) != 1) return false;
  value = Wire.read();
  return true;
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

  // An awake accelerometer always has a little noise, so 150 identical
  // readings in a row (about 1.5 s) mean it is stuck. Set it up again.
  static int16_t lastRawX = 0, lastRawY = 0, lastRawZ = 0;
  static unsigned int identicalReadings = 0;
  if (rawX == lastRawX && rawY == lastRawY && rawZ == lastRawZ) {
    if (++identicalReadings >= 150) {
      identicalReadings = 0;
      sensorRecoveries++;
      Serial.println("MPU readings frozen; setting the sensor up again");
      initializeMpuSensor();
      return false;
    }
  } else {
    identicalReadings = 0;
  }
  lastRawX = rawX;
  lastRawY = rawY;
  lastRawZ = rawZ;

  float gX = (rawX / 16384.0) + X_OFFSET;
  float gY = (rawY / 16384.0) + Y_OFFSET;
  float gZ = (rawZ / 16384.0) + Z_OFFSET;
  lastAxisX = gX;
  lastAxisY = gY;
  lastAxisZ = gZ;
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
    diagHigh = 0;
    diagLow = 10;
    return;
  }
  if (now - diagStartedAt < 1000) return;

  // Example: [Reps] samples/s=90 gap=30 ms high=1.52 g low=0.97 g x=0.01 y=-0.02 z=1.00 reps=3
  // high must pass 1.35 and low must drop under 1.10 for a rep to count.
  Serial.print("[Reps] samples/s=");
  Serial.print(diagSamples * 1000UL / (now - diagStartedAt));
  Serial.print(" gap=");
  Serial.print(diagLongestGap);
  Serial.print(" ms high=");
  Serial.print(diagHigh, 2);
  Serial.print(" g low=");
  Serial.print(diagLow, 2);
  Serial.print(" g x=");
  Serial.print(lastAxisX, 2);
  Serial.print(" y=");
  Serial.print(lastAxisY, 2);
  Serial.print(" z=");
  Serial.print(lastAxisZ, 2);
  Serial.print(" reps=");
  Serial.print(repsDone);
  Serial.print(" ir=");
  Serial.print(irValue);
  Serial.print(" recoveries=");
  Serial.println(sensorRecoveries);

  diagStartedAt = now;
  diagSamples = 0;
  diagLongestGap = 0;
  diagHigh = 0;
  diagLow = 10;
}

void sampleAccelerometer() {
  unsigned long now = millis();
  bool counting = workoutState == 1 && currentRoutine < numExercises;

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

  if (!counting || !mpuConnected) return;
  if (now - lastAccelSample < ACCEL_SAMPLE_INTERVAL) return;
  unsigned long gap = now - lastAccelSample;
  lastAccelSample = now;

  float magnitude;
  if (!readAccelMagnitude(magnitude)) return;

  // Time-based smoothing behaves the same whether the loop is fast or slow.
  float dt = now - lastMagnitudeAt;
  if (dt > 200) dt = 200;
  lastMagnitudeAt = now;
  smoothedMagnitude += (1.0 - expf(-dt / SMOOTHING_MS)) * (magnitude - smoothedMagnitude);

  diagSamples++;
  if (gap > diagLongestGap && gap < 1000) diagLongestGap = gap;
  if (smoothedMagnitude > diagHigh) diagHigh = smoothedMagnitude;
  if (smoothedMagnitude < diagLow) diagLow = smoothedMagnitude;

  // Curls and presses: wait for the hand to settle in the start position.
  if (exerciseHasReturnBurst(currentRoutine) && !setupDone) {
    repStarted = false;
    if (smoothedMagnitude > STILL_LOW && smoothedMagnitude < STILL_HIGH) {
      if (stillSince == 0) stillSince = now;
      if (now - stillSince >= SETUP_STILL_MS) {
        setupDone = true;
        lastRepTime = now;
        stateRevision++;
        // The start position is checked again after a sensor reconnects, so
        // the patient may already be part-way through the exercise.
        if (repsDone == 0) {
          speechText = "Ready. Begin your first rep.";
        } else {
          int repsLeft = targetReps[currentRoutine] - repsDone;
          speechText = "Ready. Keep going, " + String(repsLeft) +
                       (repsLeft == 1 ? " rep to go." : " reps to go.");
        }
        Serial.println("Start position held; counting reps");
      }
    } else {
      stillSince = 0;
    }
    return;
  }

  if (!repStarted && smoothedMagnitude > REP_THRESHOLD &&
      now - lastRepTime > MIN_REP_INTERVAL) {
    repStarted = true;
  } else if (repStarted && smoothedMagnitude < REST_THRESHOLD) {
    repStarted = false;

    // This burst is the return half of the rep that was just counted.
    if (ignoreNextBurst && now <= ignoreUntil) {
      ignoreNextBurst = false;
      lastRepTime = now;
      Serial.println("Return movement ignored");
      return;
    }
    ignoreNextBurst = false;

    repsDone++;
    if (repsDone > targetReps[currentRoutine]) repsDone = targetReps[currentRoutine];
    lastRepTime = now;
    stateRevision++;

    if (exerciseHasReturnBurst(currentRoutine)) {
      ignoreNextBurst = true;
      ignoreUntil = now + RETURN_WINDOW;
    }

    Serial.print("Rep counted: ");
    Serial.println(repsDone);

    int repsLeft = targetReps[currentRoutine] - repsDone;
    if (repsLeft == 3) {
      speechText = "Almost there " + userName + ", just three more!";
    } else if (repsDone == targetReps[currentRoutine] / 2) {
      speechText = "Halfway done, " + userName + "!";
    }
  }
}

void advanceAfterCompletedExercise() {
  actualReps[currentRoutine] = repsDone;
  currentRoutine++;
  stateRevision++;

  if (currentRoutine >= numExercises) {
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

  for (int i = 0; i < numExercises; i++) {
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
    <span id="cloud-status" class="pill">Cloud: sent by tracker</span>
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

  <p id="cloud-note" class="cloud-note">The tracker saves workouts to Cloudflare itself (or through the laptop bridge if it has no device secret). This page does not need to stay open.</p>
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
  $('bpm').textContent=!s.pulseSensorConnected?'Not connected':(!s.fingerPresent?'No finger':(s.bpm>0?s.bpm+' BPM':'Detecting...'));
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

// Runs Start, Skip or End the same way for the local page and the cloud.
bool runCommand(const String &command, bool hasName, const String &rawName, String &message) {
  if (command == "start") {
    String cleanName;
    if (workoutState == 1) {
      message = "Workout is already active.";
      return false;
    }
    if (hasName && !cleanPatientName(rawName, cleanName)) {
      message = "Use up to 40 letters, numbers, spaces, hyphens, apostrophes, or periods.";
      return false;
    }
    if (hasName) userName = cleanName;
    startWorkout();
    message = "Workout started.";
    return true;
  }
  if (command == "skip") {
    bool accepted = workoutState == 1 && currentRoutine < numExercises;
    if (accepted) skipExercise();
    message = accepted ? "Exercise skipped." : "No active exercise to skip.";
    return accepted;
  }
  if (command == "end") {
    bool accepted = workoutState == 1;
    if (accepted) endWorkout();
    message = accepted ? "Workout ended." : "No active workout to end.";
    return accepted;
  }
  message = "Unknown command.";
  return false;
}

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

  String message;
  if (requestLine.startsWith("GET /api/state") ||
      requestLine.startsWith("GET /state") ||
      requestLine.startsWith("GET /data")) {
    sendState(client);
  } else if ((requestLine.startsWith("POST /api/commands/start") ||
              requestLine.indexOf("cmd=start") >= 0)) {
    // Without a name parameter the current name is kept, so older
    // clients that only send "start" still work.
    String rawName;
    bool hasName = readNameParam(requestLine, rawName);
    bool accepted = runCommand("start", hasName, rawName, message);
    sendCommandResponse(client, accepted, message.c_str());
  } else if ((requestLine.startsWith("POST /api/commands/skip") ||
              requestLine.indexOf("cmd=skip") >= 0)) {
    bool accepted = runCommand("skip", false, "", message);
    sendCommandResponse(client, accepted, message.c_str());
  } else if ((requestLine.startsWith("POST /api/commands/end") ||
              requestLine.indexOf("cmd=end") >= 0)) {
    bool accepted = runCommand("end", false, "", message);
    sendCommandResponse(client, accepted, message.c_str());
  } else {
    sendMainPage(client);
  }

  client.stop();
}

// ============================================================
// DIRECT CLOUD CONNECTION
// ============================================================

bool deviceSecretConfigured() {
  if (strlen(DEVICE_SECRET) != 64) return false;
  for (int i = 0; i < 64; i++) {
    if (hexValue(DEVICE_SECRET[i]) < 0) return false;
  }
  return true;
}

void reportCloudError(const String &error) {
  cloudHealthy = false;
  if (error != lastCloudError) {
    Serial.print("[Cloud] ");
    Serial.println(error);
    lastCloudError = error;
  }
  cloudRetryAt = millis() + cloudRetryDelay;
  cloudRetryDelay = min(cloudRetryDelay * 2, CLOUD_RETRY_MAX);
}

void reportCloudOk() {
  if (!cloudHealthy) Serial.println("[Cloud] Connected to the website");
  cloudHealthy = true;
  lastCloudError = "";
  cloudRetryDelay = CLOUD_RETRY_MIN;
}

// Reads one byte, servicing the sensors while waiting for it.
int cloudReadByte(unsigned long deadline) {
  while ((long)(deadline - millis()) > 0) {
    if (cloudClient.available() > 0) return cloudClient.read();
    if (!cloudClient.connected()) return -1;
    serviceSensors();
  }
  return -1;
}

bool cloudReadLine(String &line, unsigned long deadline) {
  line = "";
  while (true) {
    int c = cloudReadByte(deadline);
    if (c < 0) return false;
    if (c == '\n') return true;
    if (c != '\r' && line.length() < 300) line += (char)c;
  }
}

bool cloudReadBody(size_t length, String &body, unsigned long deadline) {
  for (size_t i = 0; i < length; i++) {
    int c = cloudReadByte(deadline);
    if (c < 0) return false;
    if (body.length() < CLOUD_MAX_RESPONSE) body += (char)c;
  }
  return true;
}

// Sends one HTTPS request and returns the HTTP status, or -1 when the
// connection failed. The connection is kept open for the next request.
int cloudRequest(const char *method, const String &path, const String &body, String &response) {
  response = "";

  if (!cloudClient.connected()) {
    unsigned long now = millis();
    if (workoutState == 1 && lastCloudConnectAttempt != 0 &&
        now - lastCloudConnectAttempt < CLOUD_RECONNECT_DURING_WORKOUT) {
      return -1;
    }
    lastCloudConnectAttempt = now;
    cloudClient.stop();
    if (workoutState == 1) Serial.println("[Cloud] Reconnecting during a workout; sensors pause for a moment");
    if (!cloudClient.connect(CLOUD_HOST, 443)) return -1;
  }

  String request = String(method) + " " + path + " HTTP/1.1\r\nHost: " + CLOUD_HOST +
                   "\r\nAuthorization: Bearer " + DEVICE_SECRET +
                   "\r\nUser-Agent: CCCARE-Arduino\r\nConnection: keep-alive\r\n";
  if (body.length() > 0) {
    request += "Content-Type: application/json\r\nContent-Length: " + String(body.length()) + "\r\n";
  }
  request += "\r\n";
  request += body;
  writeChunked(cloudClient, (const uint8_t *)request.c_str(), request.length());

  unsigned long deadline = millis() + CLOUD_RESPONSE_TIMEOUT;
  String line;
  if (!cloudReadLine(line, deadline) || !line.startsWith("HTTP/1.")) {
    cloudClient.stop();
    return -1;
  }
  int status = line.substring(9, 12).toInt();

  long contentLength = -1;
  bool chunked = false;
  bool closeAfter = false;
  while (true) {
    if (!cloudReadLine(line, deadline)) {
      cloudClient.stop();
      return -1;
    }
    if (line.length() == 0) break;
    String lower = line;
    lower.toLowerCase();
    if (lower.startsWith("content-length:")) contentLength = lower.substring(15).toInt();
    else if (lower.startsWith("transfer-encoding:") && lower.indexOf("chunked") >= 0) chunked = true;
    else if (lower.startsWith("connection:") && lower.indexOf("close") >= 0) closeAfter = true;
  }

  bool ok = true;
  if (chunked) {
    while (ok) {
      if (!cloudReadLine(line, deadline)) { ok = false; break; }
      long size = strtol(line.c_str(), NULL, 16);
      if (size <= 0) {
        cloudReadLine(line, deadline);  // blank line after the last chunk
        break;
      }
      ok = cloudReadBody(size, response, deadline) && cloudReadLine(line, deadline);
    }
  } else if (contentLength >= 0) {
    ok = cloudReadBody(contentLength, response, deadline);
  } else {
    // No length given: the body ends when the server closes the connection.
    while (cloudReadByte(deadline) >= 0) {}
    closeAfter = true;
  }

  if (!ok || closeAfter) cloudClient.stop();
  return ok ? status : -1;
}

// Reads a "key":"value" string from a small JSON object. Returns false when
// the key is missing or null.
bool jsonStringField(const String &json, const char *key, String &value) {
  String pattern = String("\"") + key + "\":\"";
  int start = json.indexOf(pattern);
  value = "";
  if (start < 0) return false;
  for (unsigned int i = start + pattern.length(); i < json.length(); i++) {
    char c = json.charAt(i);
    if (c == '"') return true;
    if (c == '\\' && i + 1 < json.length()) {
      char next = json.charAt(++i);
      if (next == 'u') { i += 4; continue; }  // non-ASCII is dropped
      c = next == 'n' ? ' ' : next;
    }
    value += c;
  }
  return false;
}

// The website may send any name; keep only what cleanPatientName allows.
String cloudSafeName(const String &raw) {
  String name;
  for (unsigned int i = 0; i < raw.length() && name.length() < MAX_NAME_LENGTH; i++) {
    char c = raw.charAt(i);
    bool allowed = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
                   c == ' ' || c == '-' || c == '\'' || c == '.';
    if (allowed) name += c;
  }
  name.trim();
  return name;
}

// Reads a "key":123 number from a small JSON object, or returns fallback.
long jsonNumberField(const String &json, const char *key, long fallback) {
  String pattern = String("\"") + key + "\":";
  int start = json.indexOf(pattern);
  if (start < 0) return fallback;
  start += pattern.length();
  if (start >= (int)json.length() || !isDigit(json.charAt(start))) return fallback;
  return json.substring(start).toInt();
}

// Loads the exercise plan sent with a Start command:
//   "plan":[{"name":"Squats","reps":12,"style":"single"}, ...]
// Returns false (keeping the current plan) when there is no usable plan.
bool applyCloudPlan(const String &command) {
  int start = command.indexOf("\"plan\":[");
  if (start < 0) return false;
  int end = command.indexOf(']', start);
  if (end < 0) return false;

  String names[MAX_EXERCISES];
  int reps[MAX_EXERCISES];
  bool returnBurst[MAX_EXERCISES];
  int count = 0;

  int position = command.indexOf('{', start);
  while (position >= 0 && position < end && count < MAX_EXERCISES) {
    int close = command.indexOf('}', position);
    if (close < 0 || close > end) break;
    String item = command.substring(position, close + 1);
    position = command.indexOf('{', close);

    String rawName, style;
    if (!jsonStringField(item, "name", rawName)) continue;
    String name = cloudSafeName(rawName).substring(0, MAX_EXERCISE_NAME);
    name.trim();
    long itemReps = jsonNumberField(item, "reps", 0);
    jsonStringField(item, "style", style);
    if (name.length() == 0 || itemReps < 1 || itemReps > 100) continue;

    names[count] = name;
    reps[count] = (int)itemReps;
    returnBurst[count] = style == "double";
    count++;
  }
  if (count == 0) return false;

  numExercises = count;
  for (int i = 0; i < MAX_EXERCISES; i++) {
    exerciseNames[i] = i < count ? names[i] : String("");
    targetReps[i] = i < count ? reps[i] : 0;
    exerciseReturnBurst[i] = i < count ? returnBurst[i] : false;
    actualReps[i] = 0;
  }
  Serial.print("[Cloud] Exercise plan: ");
  for (int i = 0; i < count; i++) {
    if (i > 0) Serial.print(", ");
    Serial.print(exerciseNames[i]);
    Serial.print(" x");
    Serial.print(targetReps[i]);
  }
  Serial.println();
  return true;
}

String bpmJson(int value) {
  return (value >= 20 && value <= 255) ? String(value) : String("null");
}

bool cloudPost(const String &path, const String &body, int &status) {
  String response;
  status = cloudRequest("POST", path, body, response);
  if (status == 401) {
    reportCloudError("The website rejected DEVICE_SECRET. Create a new one with npm run device:add -- --remote.");
    return false;
  }
  if (status < 200 || status >= 300) {
    String error;
    if (status < 0) {
      error = String("Cannot reach ") + CLOUD_HOST;
    } else {
      String detail;
      jsonStringField(response, "error", detail);
      error = "Website answered " + String(status);
      if (detail.length() > 0) error += ": " + detail;
    }
    reportCloudError(error);
    return false;
  }
  reportCloudOk();
  return true;
}

bool cloudStartWorkout() {
  String body = "{\"deviceId\":\"" + jsonEscape(DEVICE_ID) + "\",\"deviceName\":\"" + jsonEscape(DEVICE_NAME) +
                "\",\"participantName\":\"" + jsonEscape(userName) + "\",\"sessionId\":\"" + jsonEscape(cloudSessionId) + "\"}";
  int status;
  if (!cloudPost("/api/v1/workouts/start", body, status)) return false;
  Serial.print("[Cloud] Workout saved as ");
  Serial.println(cloudSessionId);
  return true;
}

bool cloudSendUpdate() {
  int routine = safeRoutineIndex();
  String message = speechText.length() ? speechText.substring(0, 150) : String("Workout in progress");
  cloudSequence++;
  lastSentRevision = stateRevision;
  String body = "{\"deviceId\":\"" + jsonEscape(DEVICE_ID) + "\",\"sessionId\":\"" + jsonEscape(cloudSessionId) +
                "\",\"exerciseIndex\":" + String(routine) + ",\"exerciseName\":\"" + jsonEscape(exerciseNames[routine]) +
                "\",\"currentReps\":" + String(repsDone) + ",\"targetReps\":" + String(targetReps[routine]) +
                ",\"bpm\":" + bpmJson((pulseSensorConnected && fingerPresent) ? beatAvg : 0) +
                ",\"elapsedSeconds\":" + String(currentElapsedSeconds()) + ",\"sequence\":" + String(cloudSequence) +
                ",\"message\":\"" + jsonEscape(message) + "\"}";
  int status;
  return cloudPost("/api/v1/workouts/update", body, status);
}

bool cloudCompleteWorkout() {
  String body = "{\"deviceId\":\"" + jsonEscape(DEVICE_ID) + "\",\"sessionId\":\"" + jsonEscape(cloudSessionId) +
                "\",\"status\":\"" + (endedEarly ? "ended_early" : "completed") +
                "\",\"durationSeconds\":" + String(totalWorkoutSeconds) +
                ",\"averageBpm\":" + bpmJson(calculatedAverageBPM()) + ",\"exercises\":[";
  for (int i = 0; i < numExercises; i++) {
    if (i > 0) body += ",";
    body += "{\"exerciseIndex\":" + String(i) + ",\"exerciseName\":\"" + jsonEscape(exerciseNames[i]) +
            "\",\"targetReps\":" + String(targetReps[i]) + ",\"actualReps\":" + String(actualReps[i]) +
            ",\"status\":\"" + (actualReps[i] >= targetReps[i] ? "completed" : "skipped") + "\"}";
  }
  body += "]}";
  int status;
  if (!cloudPost("/api/v1/workouts/complete", body, status)) return false;
  Serial.println("[Cloud] Finished workout saved");
  return true;
}

// Fetches queued patient commands, runs each one, and reports the result.
// The website hands each command out only once, so all of them are run here.
void cloudPollCommands() {
  String response;
  // Reporting the state lets the website close a workout this board lost by restarting.
  int status = cloudRequest("GET", String("/api/v1/device/commands?deviceId=") + DEVICE_ID +
                            "&state=" + workoutStateName(), "", response);
  if (status == 401) {
    reportCloudError("The website rejected DEVICE_SECRET. Create a new one with npm run device:add -- --remote.");
    return;
  }
  if (status != 200) {
    String error = status < 0 ? String("Cannot reach ") + CLOUD_HOST : String("Website answered ") + String(status);
    reportCloudError(error);
    return;
  }
  reportCloudOk();

  int position = response.indexOf("{\"id\":\"");
  while (position >= 0) {
    int next = response.indexOf("{\"id\":\"", position + 1);
    String item = response.substring(position, next < 0 ? response.length() : next);
    position = next;

    String id, command, participant, message;
    if (!jsonStringField(item, "id", id) || !jsonStringField(item, "command", command)) continue;
    bool hasName = jsonStringField(item, "participantName", participant);
    String name = hasName ? cloudSafeName(participant) : String("");
    // The plan is only swapped in when Start will be accepted, so a refused
    // Start never changes a workout that is already running.
    if (command == "start" && workoutState != 1) applyCloudPlan(item);
    bool accepted = runCommand(command, name.length() > 0, name, message);

    Serial.print("[Cloud] Command ");
    Serial.print(command);
    Serial.print(": ");
    Serial.println(message);

    String ack = "{\"deviceId\":\"" + jsonEscape(DEVICE_ID) + "\",\"status\":\"" + (accepted ? "done" : "failed") +
                 "\",\"message\":\"" + jsonEscape(message) + "\"}";
    int ackStatus;
    cloudPost("/api/v1/device/commands/" + id + "/ack", ack, ackStatus);
  }
}

// Does at most one cloud job per call, in this order: save a new workout,
// save a finished one, send a new rep or exercise, fetch commands, send the
// regular live update.
void cloudTick() {
  if (!cloudEnabled || !wifiOnline) return;
  unsigned long now = millis();
  if ((long)(cloudRetryAt - now) > 0) return;

  if (workoutState != 0 && sessionId.length() > 0 && sessionId != cloudSessionId) {
    cloudSessionId = sessionId;
    cloudStarted = false;
    cloudCompleted = false;
    cloudSequence = 0;
  }

  if (cloudSessionId.length() > 0 && !cloudStarted) {
    cloudStarted = cloudStartWorkout();
    if (cloudStarted) lastCloudUpdate = 0;
  } else if (workoutState == 2 && cloudStarted && !cloudCompleted) {
    cloudCompleted = cloudCompleteWorkout();
  } else if (workoutState == 1 && cloudStarted && stateRevision != lastSentRevision &&
             now - lastCloudUpdate >= CLOUD_CHANGE_MIN_INTERVAL) {
    lastCloudUpdate = now;
    cloudSendUpdate();
  } else if (now - lastCloudPoll >= CLOUD_POLL_INTERVAL) {
    lastCloudPoll = now;
    cloudPollCommands();
  } else if (workoutState == 1 && cloudStarted && now - lastCloudUpdate >= CLOUD_UPDATE_INTERVAL) {
    lastCloudUpdate = now;
    cloudSendUpdate();
  }
}

void printCloudOnOLED() {
  if (!cloudEnabled) display.println("Cloud: bridge mode");
  else if (cloudHealthy) display.println("Cloud: Connected");
  else display.println("Cloud: Connecting");
}

void printLivePulseOnOLED() {
  if (!pulseSensorConnected) {
    display.println("Pulse: not connected");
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
    printCloudOnOLED();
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
    if (cloudEnabled) printCloudOnOLED();
    if (!mpuConnected) display.println("Motion: WIRE ERR");
    else if (exerciseHasReturnBurst(routine) && !setupDone) display.println("Hold start pos...");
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
  Serial.println(cloudEnabled
    ? "This tracker sends workouts to the cloud itself; the local page remains available for technicians."
    : "The laptop bridge forwards workouts to the cloud; the local page remains available as a fallback.");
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

// --- I2C BUS RECOVERY ---
// The OLED, MPU and pulse sensor share one I2C bus. If a wire flickers in the
// middle of a transfer, a sensor can be left holding SDA low and the R4's I2C
// peripheral can stay in an error state, so every later transfer fails until
// power is removed. Both sensors then show disconnected and never reconnect.
// When that happens, free the bus by hand and restart the I2C peripheral.
const unsigned long I2C_TROUBLE_BEFORE_RECOVERY = 4000;  // both sensors down this long
const unsigned long I2C_SINGLE_TROUBLE_BEFORE_RECOVERY = 15000;  // one sensor down this long
const unsigned long I2C_RECOVERY_INTERVAL = 10000;
unsigned long i2cBothDownSince = 0;
unsigned long i2cOneDownSince = 0;
unsigned long lastI2cRecovery = 0;

void recoverI2cBus() {
  Wire.end();

  // Clock SCL up to 9 times so a sensor stuck mid-byte finishes it and
  // releases SDA. The pull-ups bring the lines high when they are released.
  pinMode(SDA, INPUT_PULLUP);
  pinMode(SCL, INPUT_PULLUP);
  delayMicroseconds(10);
  for (int i = 0; i < 9 && digitalRead(SDA) == LOW; i++) {
    pinMode(SCL, OUTPUT);
    digitalWrite(SCL, LOW);
    delayMicroseconds(10);
    pinMode(SCL, INPUT_PULLUP);
    delayMicroseconds(10);
  }

  // Send a STOP (SDA rising while SCL is high) so every device resets its
  // I2C state machine.
  pinMode(SDA, OUTPUT);
  digitalWrite(SDA, LOW);
  delayMicroseconds(10);
  pinMode(SCL, INPUT_PULLUP);
  delayMicroseconds(10);
  pinMode(SDA, INPUT_PULLUP);
  delayMicroseconds(10);

  Wire.begin();
  Wire.setClock(400000);  // the speed the pulse sensor set up at startup
}

void checkI2cBus() {
  unsigned long now = millis();
  bool bothDown = !mpuConnected && !pulseSensorConnected;
  bool oneDown = !mpuConnected || !pulseSensorConnected;

  if (!bothDown) i2cBothDownSince = 0;
  else if (i2cBothDownSince == 0) i2cBothDownSince = now;
  if (!oneDown) i2cOneDownSince = 0;
  else if (i2cOneDownSince == 0) i2cOneDownSince = now;
  if (!oneDown) return;

  bool bothDue = bothDown && now - i2cBothDownSince >= I2C_TROUBLE_BEFORE_RECOVERY;
  bool oneDue = now - i2cOneDownSince >= I2C_SINGLE_TROUBLE_BEFORE_RECOVERY;
  if (!bothDue && !oneDue) return;
  if (lastI2cRecovery != 0 && now - lastI2cRecovery < I2C_RECOVERY_INTERVAL) return;

  // With one sensor missing and the other working, the bus is only stuck if
  // SDA is held low. Otherwise that sensor is simply unplugged (the tracker
  // runs without the pulse sensor), so leave the working one alone.
  bool sdaLow = digitalRead(SDA) == LOW;
  if (!bothDue && !sdaLow) return;

  lastI2cRecovery = now;
  sensorRecoveries++;

  Serial.print("I2C bus stuck (SDA ");
  Serial.print(sdaLow ? "held low" : "high");
  Serial.println("); freeing it and restarting the sensors");
  recoverI2cBus();

  // A working sensor keeps its state; only the lost ones are set up again.
  if (!mpuConnected && initializeMpuSensor()) Serial.println("MPU sensor back after bus recovery");
  if (!pulseSensorConnected && initializePulseSensor()) Serial.println("Pulse sensor back after bus recovery");
  // The screen shares the bus and may have lost its settings too.
  if (bothDown) display.begin(SSD1306_SWITCHCAPVCC, 0x3C);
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
    Serial.println("MAX30102 not found; reps still count without it. Reconnect its wires to add heart rate");
    display.clearDisplay();
    display.setCursor(0, 0);
    display.println("Pulse: not connected");
    display.println("Reps still count");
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

  cloudEnabled = deviceSecretConfigured();
  Serial.println(cloudEnabled
    ? "[Cloud] DEVICE_SECRET found; this tracker sends workouts to the website itself"
    : "[Cloud] No DEVICE_SECRET in secrets.h; direct cloud connection is off (use the laptop bridge)");

  connectToWiFi();
  lastScreenUpdate = millis();
}

void loop() {
  checkPulseSensorConnection();
  checkMpuConnection();
  checkI2cBus();
  samplePulseSensor();
  sampleAccelerometer();
  samplePulseSensor();
  updateOLED();
  samplePulseSensor();
  handleWebClient();
  samplePulseSensor();
  cloudTick();
  samplePulseSensor();
  maintainWiFi();
  printRepDiagnostics(millis());
}
