import cors from "cors";
import express from "express";
import { randomUUID } from "crypto";
import { existsSync, readdirSync, readFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createClient } from "redis";
import { createHostAuth } from "./host-auth.js";

const app = express();
const PORT = process.env.PORT || 4000;
const HOST = process.env.HOST || "0.0.0.0";
const QUESTION_POINTS = Number(process.env.QUESTION_POINTS || 10);
//const STORE_BACKEND = (process.env.STORE_BACKEND || "memory").toLowerCase();
const STORE_BACKEND = (process.env.STORE_BACKEND || "redis").toLowerCase();
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SETS_DIR = path.join(__dirname, "question_sets");
const DIST_DIR = path.join(__dirname, "..", "client", "dist");
// Only the local reverse proxy may supply the original HTTPS protocol/IP.
app.set("trust proxy", "loopback");

app.use(cors());
app.use(express.json());
// Allow both "/api/..." and bare paths to hit the same handlers in production.
app.use((req, _res, next) => {
  if (req.url.startsWith("/api/")) {
    req.url = req.url.replace(/^\/api/, "");
  }
  next();
});

const hostAuth = createHostAuth({
  passwordHash: process.env.HOST_PASSWORD_HASH,
  secure: process.env.NODE_ENV === "production",
  sessionStore: STORE_BACKEND === "redis" ? {
    async get(key) {
      if (!redisClient?.isReady) throw new Error("Redis is not ready");
      return JSON.parse(await redisClient.get(`quiz:host-session:v1:${key}`) || "null");
    },
    async set(key, session, ttl) {
      if (!redisClient?.isReady) throw new Error("Redis is not ready");
      await redisClient.set(`quiz:host-session:v1:${key}`, JSON.stringify(session), { PX: ttl });
    },
    async delete(key) {
      if (!redisClient?.isReady) throw new Error("Redis is not ready");
      await redisClient.del(`quiz:host-session:v1:${key}`);
    },
  } : undefined,
});
hostAuth.mount(app);

// Guard against malformed encoded URLs (common in scanning attempts).
app.use((err, _req, res, next) => {
  if (err instanceof URIError) {
    console.warn("Rejected malformed URI", err.message);
    return res.status(400).send("Bad request");
  }
  next(err);
});

const players = new Map(); // playerId -> { id, nickname, score }
let question = {
  id: null,
  prompt: "",
  options: [],
  status: "idle", // idle | active | revealed
  correctIndex: null,
  createdAt: null,
  timeForAnswer: null,
  answerDeadline: null,
  setId: null,
  setName: null,
  setQuestionIndex: null,
};
let answers = new Map(); // playerId -> { answerIndex, answeredAt, correct }
let questionSets = new Map(); // id -> { id, name, questions }
let activeSet = null; // { id, name, index, total }
let activeSetAnswerIndex = null;
let questionRevealTimer = null;
const DISPLAY_BACKGROUNDS = ["christmas-tree", "christmas-village", "oracle-redbull"];
let displayBackground = "christmas-tree";

const connections = new Set(); // { res, playerId }
let redisClient = null;

const cleanNickname = (name) =>
  String(name || "")
    .trim()
    .slice(0, 24) || "Player";

const nicknameTaken = (nickname) => {
  const lowered = nickname.toLowerCase();
  for (const player of players.values()) {
    if (player.nickname.toLowerCase() === lowered) return true;
  }
  return false;
};

const nicknameTakenBySamePlayer = (nickname, playerId) => {
  if (!playerId) return false;
  const player = players.get(playerId);
  if (!player) return false;
  return player.nickname.toLowerCase() === nickname.toLowerCase();
};

const generateNickname = (first) => {
  const suffixes = [
    "Slayer",
    "Rider",
    "Blade",
    "Hunter",
    "Ghost",
    "Shadow",
    "Strike",
    "Storm",
    "Nova",
    "Vortex",
    "Fury",
    "Drift",
    "Rogue",
    "Phantom",
    "Wolf",
    "Dragon",
    "Reaper",
    "Flash",
    "Venom",
    "Spike",
    "Burst",
  ];

  const modifiers = ["", "X", "Pro", "Ultra", "Neo", "Dark", "Night", "Zero", "Alpha", "Omega"];
  const numbers = ["", "07", "13", "99", "404", "777", "1337"];

  const suf = suffixes[Math.floor(Math.random() * suffixes.length)];
  const mod = modifiers[Math.floor(Math.random() * modifiers.length)];
  const num = numbers[Math.floor(Math.random() * numbers.length)];

  return first + mod + suf + num;
};

const stateKey = "quiz:state:v1";

const snapshotState = () => ({
  displayBackground,
  players: Array.from(players.values()),
  question,
  answers: Array.from(answers.entries()).map(([playerId, value]) => ({
    playerId,
    ...value,
  })),
  activeSet,
  activeSetAnswerIndex,
});

const hydrateState = (data) => {
  if (!data) return;
  displayBackground = DISPLAY_BACKGROUNDS.includes(data.displayBackground)
    ? data.displayBackground : "christmas-tree";
  players.clear();
  (data.players || []).forEach((p) => {
    if (p?.id) players.set(p.id, p);
  });
  question = {
    id: data.question?.id || null,
    prompt: data.question?.prompt || "",
    options: data.question?.options || [],
    status: data.question?.status || "idle",
    correctIndex: data.question?.correctIndex ?? null,
    createdAt: data.question?.createdAt || null,
    timeForAnswer: data.question?.timeForAnswer ?? null,
    answerDeadline: data.question?.answerDeadline ?? null,
    setId: data.question?.setId || null,
    setName: data.question?.setName || null,
    setQuestionIndex:
      typeof data.question?.setQuestionIndex === "number"
        ? data.question.setQuestionIndex
        : null,
  };
  answers = new Map();
  (data.answers || []).forEach((a) => {
    if (a?.playerId && typeof a.answerIndex === "number") {
      answers.set(a.playerId, {
        answerIndex: a.answerIndex,
        answeredAt: a.answeredAt || null,
        correct: Boolean(a.correct),
      });
    }
  });
  activeSet = data.activeSet || null;
  activeSetAnswerIndex =
    typeof data.activeSetAnswerIndex === "number"
      ? data.activeSetAnswerIndex
      : null;
  scheduleQuestionReveal();
};

let persistenceTimer = null;
let persistenceWaiters = [];
let persistenceChain = Promise.resolve();
const persistState = () => {
  if (STORE_BACKEND !== "redis" || !redisClient) return Promise.resolve();
  // Coalesce a burst into one snapshot. Every caller still waits for its write;
  // serialize writes so an older snapshot cannot overwrite a newer one.
  const persisted = new Promise((resolve) => persistenceWaiters.push(resolve));
  if (!persistenceTimer) persistenceTimer = setTimeout(() => {
    persistenceTimer = null;
    const waiters = persistenceWaiters;
    persistenceWaiters = [];
    const snapshot = JSON.stringify(snapshotState());
    persistenceChain = persistenceChain.then(() => redisClient.set(stateKey, snapshot))
      .catch((error) => console.error("Failed to persist state to Redis", error))
      .finally(() => waiters.forEach((resolve) => resolve()));
  }, 10);
  return persisted;
};

const loadState = async () => {
  if (STORE_BACKEND !== "redis" || !redisClient) return;
  try {
    const raw = await redisClient.get(stateKey);
    if (raw) {
      hydrateState(JSON.parse(raw));
      console.log("State loaded from Redis");
    }
  } catch (error) {
    console.error("Failed to load state from Redis", error);
  }
};

const buildAnswerCounts = () => {
  const counts = question.options.map(() => 0);
  answers.forEach(({ answerIndex }) => {
    if (typeof counts[answerIndex] === "number") counts[answerIndex] += 1;
  });
  return counts;
};

const sortedLeaderboard = () =>
  Array.from(players.values())
    .filter((player) => player.score > 0)
    .sort((a, b) => b.score - a.score);

const countZeroScorePlayers = () => {
  let count = 0;
  players.forEach((player) => {
    if (player.score === 0) count += 1;
  });
  return count;
};

const revealedAnswers = () => {
  if (question.status !== "revealed") return [];
  return Array.from(answers.entries()).map(([playerId, value]) => ({
    playerId,
    nickname: players.get(playerId)?.nickname || "Player",
    answerIndex: value.answerIndex,
    correct: value.correct,
    answeredAt: value.answeredAt,
  }));
};

const disconnectPlayer = (playerId) => {
  if (!playerId) return false;
  let hadConnection = false;
  connections.forEach((connection) => {
    if (connection.playerId === playerId) {
      hadConnection = true;
      try {
        connection.res.end();
      } catch {
        // ignore
      }
      connections.delete(connection);
    }
  });
  return hadConnection;
};

const getOnlinePlayersCount = () => {
  const online = new Set();
  connections.forEach((connection) => {
    if (connection.playerId && players.has(connection.playerId)) {
      online.add(connection.playerId);
    }
  });
  return online.size;
};

const buildState = (requestingPlayerId) => ({
  displayBackground,
  serverNow: Date.now(),
  question: {
    id: question.id,
    prompt: question.prompt,
    options: question.options,
    status: question.status,
    correctIndex: question.status === "revealed" ? question.correctIndex : null,
    createdAt: question.createdAt,
    timeForAnswer: question.timeForAnswer,
    answerDeadline: question.answerDeadline,
    setId: question.setId,
    setName: question.setName,
    setQuestionIndex:
      typeof question.setQuestionIndex === "number" ? question.setQuestionIndex : null,
  },
  leaderboard: sortedLeaderboard(),
  zeroScorePlayers: countZeroScorePlayers(),
  answerCounts:
    question.status === "idle" ? [] : buildAnswerCounts(question.options),
  answers: revealedAnswers(),
  selfAnswer: answers.get(requestingPlayerId) || null,
  playersOnline: getOnlinePlayersCount(),
  activeSet: activeSet
    ? {
        id: activeSet.id,
        name: activeSet.name,
        index: activeSet.index,
        total: activeSet.total,
      }
    : null,
});

const sendSerializedEvent = (connection, event, serialized) => {
  if (connection.blocked) {
    connection.needsState = true;
    return;
  }
  try {
    connection.blocked = !connection.res.write(`event: ${event}\ndata: ${serialized}\n\n`);
  } catch (error) {
    console.error("Failed to write SSE event", error);
  }
};

const sendEvent = (connection, event, payload) =>
  sendSerializedEvent(connection, event, JSON.stringify(payload));

const withSelfAnswer = (serializedCommon, playerId) =>
  `${serializedCommon.slice(0, -1)},"selfAnswer":${JSON.stringify(answers.get(playerId) || null)}}`;

let progressTimer = null;
let stateTimer = null;
const broadcastState = () => {
  clearTimeout(stateTimer);
  stateTimer = null;
  clearTimeout(progressTimer);
  progressTimer = null;
  // Sort, count and serialize the common state only once, not once per player.
  const { selfAnswer, ...common } = buildState();
  const serialized = JSON.stringify(common);
  connections.forEach((connection) => {
    sendSerializedEvent(connection, "state", withSelfAnswer(serialized, connection.playerId));
  });
};

const scheduleStateBroadcast = () => {
  if (!stateTimer) stateTimer = setTimeout(broadcastState, 100);
};

const broadcastProgress = () => {
  if (progressTimer) return;
  progressTimer = setTimeout(() => {
    progressTimer = null;
    const progress = JSON.stringify({
      questionId: question.id,
      serverNow: Date.now(),
      answerCounts: question.status === "idle" ? [] : buildAnswerCounts(),
      playersOnline: getOnlinePlayersCount(),
      zeroScorePlayers: countZeroScorePlayers(),
    });
    let legacyState;
    connections.forEach((connection) => {
      if (connection.incremental) {
        sendSerializedEvent(connection, "progress", withSelfAnswer(progress, connection.playerId));
      } else {
        // Existing open tabs keep working until they are refreshed.
        legacyState ??= JSON.stringify({ ...buildState(), selfAnswer: undefined });
        sendSerializedEvent(connection, "state", withSelfAnswer(legacyState, connection.playerId));
      }
    });
  }, 100);
};

const heartbeat = setInterval(() => {
  connections.forEach((connection) => {
    if (!connection.blocked) connection.blocked = !connection.res.write(": keepalive\n\n");
  });
}, 20000);
heartbeat.unref();

const loadQuestionSets = () => {
  if (!existsSync(SETS_DIR)) return new Map();
  const found = new Map();
  const files = readdirSync(SETS_DIR).filter((f) => f.endsWith(".json"));
  files.forEach((file) => {
    const fullPath = path.join(SETS_DIR, file);
    try {
      const parsed = JSON.parse(readFileSync(fullPath, "utf-8"));
      const id = parsed.id || path.basename(file, ".json");
      if (!Array.isArray(parsed?.questions) || parsed.questions.length === 0) {
        console.warn(`Skipping set ${file}: no questions`);
        return;
      }
      const name = parsed.name || id;
      const questions = parsed.questions
        .map((q, idx) => {
          const prompt = String(q?.prompt || "").trim();
          const options = Array.isArray(q?.options)
            ? q.options.map((o) => String(o || "").trim()).filter(Boolean)
            : [];
          const correctIndex = Number.parseInt(q?.correctIndex, 10);
          if (!prompt || options.length < 2) {
            console.warn(`Skipping invalid question ${idx} in ${file}`);
            return null;
          }
          if (
            Number.isNaN(correctIndex) ||
            correctIndex < 0 ||
            correctIndex >= options.length
          ) {
            console.warn(`Skipping invalid correctIndex for ${id} question ${idx}`);
            return null;
          }
          const timeForAnswer = q.timeForAnswer ?? null;
          if (!isValidAnswerTime(timeForAnswer)) {
            console.warn(`Skipping invalid timeForAnswer for ${id} question ${idx}`);
            return null;
          }
          return { prompt, options: options.slice(0, 6), correctIndex, timeForAnswer };
        })
        .filter(Boolean);
      if (questions.length === 0) {
        console.warn(`Skipping set ${file}: no valid questions`);
        return;
      }
      found.set(id, { id, name, questions });
    } catch (error) {
      console.error(`Failed to read set ${file}`, error);
    }
  });
  return found;
};

const isValidAnswerTime = (seconds) =>
  seconds === null || (
    Number.isSafeInteger(seconds) && seconds > 0 &&
    seconds <= (Number.MAX_SAFE_INTEGER - Date.now()) / 1000
  );

const questionTiming = (timeForAnswer) => {
  const createdAt = Date.now();
  return {
    createdAt,
    timeForAnswer,
    answerDeadline: timeForAnswer === null ? null : createdAt + timeForAnswer * 1000,
  };
};

questionSets = loadQuestionSets();
console.log(`Loaded ${questionSets.size} question set(s)`);

const clearQuestionState = () => {
  clearTimeout(questionRevealTimer);
  questionRevealTimer = null;
  question = {
    id: null,
    prompt: "",
    options: [],
    status: "idle",
    correctIndex: null,
    createdAt: null,
    timeForAnswer: null,
    answerDeadline: null,
    setId: null,
    setName: null,
    setQuestionIndex: null,
  };
  answers = new Map();
  activeSetAnswerIndex = null;
};

const revealWithIndex = async (correctIndex) => {
  if (question.status !== "active") return;
  clearTimeout(questionRevealTimer);
  questionRevealTimer = null;
  question = { ...question, status: "revealed", correctIndex };
  answers.forEach((entry, playerId) => {
    const isCorrect = entry.answerIndex === correctIndex;
    if (isCorrect) {
      const player = players.get(playerId);
      if (player) {
        player.score += QUESTION_POINTS;
        players.set(playerId, player);
      }
    }
    answers.set(playerId, { ...entry, correct: isCorrect });
  });
  activeSetAnswerIndex = null;
  await persistState();
  broadcastState();
};

const scheduleQuestionReveal = () => {
  clearTimeout(questionRevealTimer);
  questionRevealTimer = null;
  const correctIndex = activeSetAnswerIndex ?? question.correctIndex;
  if (question.status !== "active" || question.answerDeadline === null ||
      !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= question.options.length) return;
  const questionId = question.id;
  const remaining = Math.max(0, question.answerDeadline - Date.now());
  questionRevealTimer = setTimeout(() => {
    if (question.id !== questionId || question.status !== "active") return;
    // Node timers support at most 2^31-1 milliseconds per timeout.
    if (Date.now() < question.answerDeadline) return scheduleQuestionReveal();
    void revealWithIndex(correctIndex);
  }, Math.min(remaining, 2147483647));
};

app.get("/health", (_req, res) => res.json({ ok: true }));

app.get("/quiz-info", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ name: activeSet?.name || null });
});

app.post("/display/background", hostAuth.requireHost, async (req, res) => {
  const background = req.body?.background;
  if (!DISPLAY_BACKGROUNDS.includes(background)) {
    return res.status(400).json({ message: "Choose a valid display background." });
  }
  displayBackground = background;
  await persistState();
  broadcastState();
  res.json({ displayBackground });
});

app.get("/state", (req, res) => {
  const playerId = req.query.playerId;
  res.json(buildState(playerId));
});

app.get("/events", (req, res) => {
  const playerId = req.query.playerId;
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  const connection = { res, playerId, incremental: req.query.updates === "1", blocked: false, needsState: false };
  connections.add(connection);
  res.on("drain", () => {
    connection.blocked = false;
    if (connection.needsState) {
      connection.needsState = false;
      sendEvent(connection, "state", buildState(playerId));
    }
  });
  sendEvent(connection, "state", buildState(playerId));
  if (playerId && players.has(playerId)) {
    broadcastProgress();
  }
  req.on("close", () => {
    connections.delete(connection);
    if (playerId && players.has(playerId)) {
      broadcastProgress();
    }
  });
});

app.post("/join", async (req, res) => {
  const nickname = cleanNickname(req.body?.nickname);
  const providedPlayerId = String(req.body?.playerId || "").trim();

  const isClaimingOwnName = nicknameTakenBySamePlayer(nickname, providedPlayerId);
  if (nicknameTaken(nickname) && !isClaimingOwnName) {
    const suggestions = [];
    while (suggestions.length < 5) {
      const candidate = generateNickname(nickname);
      if (!nicknameTaken(candidate) && !suggestions.includes(candidate)) {
        suggestions.push(candidate);
      }
    }
    return res
      .status(409)
      .json({ message: "Nickname already taken. Pick one of these.", suggestions });
  }
  const existingPlayer = providedPlayerId ? players.get(providedPlayerId) : null;
  const id = existingPlayer ? existingPlayer.id : providedPlayerId || randomUUID();
  players.set(id, { id, nickname, score: existingPlayer?.score || 0 });
  await persistState();
  res.status(201).json({ playerId: id, nickname, state: buildState(id) });
  scheduleStateBroadcast();
});

app.post("/question", hostAuth.requireHost, async (req, res) => {
  const timeForAnswer = req.body?.timeForAnswer ?? null;
  if (!isValidAnswerTime(timeForAnswer)) {
    return res.status(400).json({ message: "timeForAnswer must be a positive whole number of seconds." });
  }
  const prompt = String(req.body?.prompt || "").trim();
  const rawOptions = Array.isArray(req.body?.options)
    ? req.body.options
    : [];
  const options = rawOptions.map((opt) => String(opt || "").trim()).filter(Boolean);
  if (!prompt || options.length < 2) {
    return res
      .status(400)
      .json({ message: "Question and at least two options are required." });
  }
  const correctIndex = req.body?.correctIndex ?? null;
  if ((timeForAnswer !== null && correctIndex === null) ||
      (correctIndex !== null && (!Number.isInteger(correctIndex) || correctIndex < 0 ||
        correctIndex >= Math.min(options.length, 6)))) {
    return res.status(400).json({ message: "Select a valid correct answer before starting a timed question." });
  }

  question = {
    id: randomUUID(),
    prompt,
    options: options.slice(0, 6),
    status: "active",
    correctIndex,
    ...questionTiming(timeForAnswer),
    setId: null,
    setName: null,
    setQuestionIndex: null,
  };
  answers = new Map();
  activeSetAnswerIndex = null;
  scheduleQuestionReveal();
  await persistState();
  broadcastState();
  res.status(201).json({ questionId: question.id });
});

app.get("/sets", hostAuth.requireHost, (_req, res) => {
  const sets = Array.from(questionSets.values()).map((set) => ({
    id: set.id,
    name: set.name,
    total: set.questions.length,
    questions: set.questions.map((q) => ({
      prompt: q.prompt,
      options: q.options,
      timeForAnswer: q.timeForAnswer,
    })),
  }));
  res.json({ sets });
});

app.post("/sets/start", hostAuth.requireHost, async (req, res) => {
  const setId = String(req.body?.setId || "").trim();
  const set = questionSets.get(setId);
  if (!set) {
    return res.status(404).json({ message: "Question set not found." });
  }
  activeSet = { id: set.id, name: set.name, index: -1, total: set.questions.length };
  clearQuestionState();
  await persistState();
  broadcastState();
  res.json({ activeSet });
});

app.post("/sets/next", hostAuth.requireHost, async (_req, res) => {
  if (!activeSet) {
    return res.status(409).json({ message: "No active set. Start one first." });
  }
  if (question.status === "active") {
    return res.status(409).json({ message: "Current question still live." });
  }
  const set = questionSets.get(activeSet.id);
  if (!set) {
    return res.status(410).json({ message: "Active set data missing." });
  }
  const nextIndex = activeSet.index + 1;
  if (nextIndex >= set.questions.length) {
    return res.status(404).json({ message: "No more questions in set." });
  }

  const setQuestion = set.questions[nextIndex];
  question = {
    id: randomUUID(),
    prompt: setQuestion.prompt,
    options: setQuestion.options,
    status: "active",
    correctIndex: setQuestion.correctIndex,
    ...questionTiming(setQuestion.timeForAnswer),
    setId: set.id,
    setName: set.name,
    setQuestionIndex: nextIndex,
  };
  activeSet = { ...activeSet, index: nextIndex };
  answers = new Map();
  activeSetAnswerIndex = setQuestion.correctIndex;
  scheduleQuestionReveal();
  await persistState();
  broadcastState();
  res.status(201).json({
    questionId: question.id,
    setId: set.id,
    index: nextIndex,
    remaining: set.questions.length - nextIndex - 1,
  });
});

app.post("/answer", async (req, res) => {
  const { playerId, answerIndex, nickname } = req.body || {};
  if (!playerId || typeof playerId !== "string") {
    return res.status(400).json({ message: "Player ID is required." });
  }
  if (question.status !== "active") {
    return res.status(409).json({ message: "No active question." });
  }
  const answeredAt = Date.now();
  if (question.answerDeadline !== null && answeredAt >= question.answerDeadline) {
    return res.status(409).json({ message: "Time is up. Answers are closed." });
  }
  const parsedIndex = Number.parseInt(answerIndex, 10);
  if (
    Number.isNaN(parsedIndex) ||
    parsedIndex < 0 ||
    parsedIndex >= question.options.length
  ) {
    return res.status(400).json({ message: "Invalid answer option." });
  }
  if (answers.has(playerId)) {
    return res.json({ received: true, duplicate: true, questionId: question.id, selfAnswer: answers.get(playerId) });
  }

  if (!players.has(playerId)) {
    const newNickname = cleanNickname(nickname) || "Player";
    players.set(playerId, { id: playerId, nickname: newNickname, score: 0 });
  }

  answers.set(playerId, {
    answerIndex: parsedIndex,
    answeredAt,
    correct: false,
  });
  await persistState();
  broadcastProgress();
  res.json({ received: true, questionId: question.id, selfAnswer: answers.get(playerId) || null });
});

app.post("/reveal", hostAuth.requireHost, async (req, res) => {
  if (question.status !== "active") {
    return res.status(409).json({ message: "No active question to reveal." });
  }
  const correctIndex = Number.parseInt(req.body?.correctIndex, 10);
  if (
    Number.isNaN(correctIndex) ||
    correctIndex < 0 ||
    correctIndex >= question.options.length
  ) {
    return res.status(400).json({ message: "Invalid correct option index." });
  }

  await revealWithIndex(correctIndex);
  res.json({ revealed: true, correctIndex });
});

app.post("/leave", async (req, res) => {
  const playerId = String(req.body?.playerId || "").trim();
  if (!playerId) {
    return res.status(400).json({ message: "Player ID is required." });
  }
  const removed = disconnectPlayer(playerId);
  await persistState();
  broadcastState();
  res.json({ removed });
});

app.post("/sets/reveal", hostAuth.requireHost, async (_req, res) => {
  if (question.status !== "active") {
    return res.status(409).json({ message: "No active question to reveal." });
  }
  if (!activeSet || question.setId !== activeSet.id) {
    return res
      .status(409)
      .json({ message: "Current question is not from the active set." });
  }
  if (
    activeSetAnswerIndex === null ||
    activeSetAnswerIndex < 0 ||
    activeSetAnswerIndex >= question.options.length
  ) {
    return res.status(400).json({ message: "No stored correct answer for this set question." });
  }
  const correctIndex = activeSetAnswerIndex;
  await revealWithIndex(correctIndex);
  res.json({ revealed: true, correctIndex });
});

app.post("/reset", hostAuth.requireHost, async (_req, res) => {
  clearQuestionState();
  activeSet = null;
  players.forEach((player, id) => {
    players.set(id, { ...player, score: 0 });
  });
  await persistState();
  broadcastState();
  res.json({ cleared: true });
});

if (existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.get("*", (req, res, next) => {
    if (req.originalUrl.startsWith("/api")) return next();
    res.sendFile(path.join(DIST_DIR, "index.html"));
  });
}

const bootstrap = async () => {
  if (STORE_BACKEND === "redis") {
    try {
      redisClient = createClient({ url: REDIS_URL });
      redisClient.on("error", (err) => console.error("Redis error", err));
      await redisClient.connect();
      await loadState();
      console.log("Redis store enabled");
    } catch (error) {
      console.error("Failed to init Redis, falling back to memory", error);
      redisClient = null;
    }
  }
};

await bootstrap();
const server = app.listen(PORT, HOST, () => {
  console.log(`Quiz server ready on http://localhost:${server.address().port}`);
});

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  clearInterval(heartbeat);
  clearTimeout(questionRevealTimer);
  clearTimeout(progressTimer);
  clearTimeout(stateTimer);
  connections.forEach(({ res }) => res.end());
  server.close(async () => {
    await persistState();
    if (redisClient?.isOpen) await redisClient.quit();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
