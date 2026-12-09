import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { hashHostPassword } from "../host-auth.js";

test("answer time limits via the API", async (t) => {
  // Use an isolated in-memory server, never the running game's Redis state.
  const child = spawn(process.execPath, ["index.js"], {
    cwd: new URL("../", import.meta.url),
    env: { ...process.env, NODE_ENV: "test", HOST_PASSWORD_HASH: hashHostPassword("api-test-host-password"), STORE_BACKEND: "memory", PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
  });
  const base = await new Promise((resolve, reject) => {
    const fail = (error) => {
      clearTimeout(timeout);
      reject(error);
    };
    const timeout = setTimeout(() => fail(new Error("Server startup timed out")), 5000);
    const lines = createInterface({ input: child.stdout });
    child.once("error", fail);
    child.once("exit", () => fail(new Error(`Server exited before startup: ${errors}`)));
    lines.on("line", (line) => {
      const match = line.match(/Quiz server ready on (http:\/\/localhost:\d+)/);
      if (match) {
        clearTimeout(timeout);
        lines.close();
        resolve(match[1]);
      }
    });
  });
  const login = await fetch(`${base}/api/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: "api-test-host-password" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const api = async (path, body, asHost = true) => {
    const response = await fetch(`${base}/api${path}`, {
      headers: { "Content-Type": "application/json", ...(asHost ? { Cookie: cookie } : {}) },
      ...(body === undefined ? {} : {
      method: "POST",
      body: JSON.stringify(body),
      }),
    });
    return { status: response.status, data: await response.json() };
  };
  const sendQuestion = (extra = {}) => api("/question", {
    prompt: "Timed question?", options: ["A", "B"], correctIndex: 1, ...extra,
  });
  t.beforeEach(async () => assert.equal((await api("/reset", {})).status, 200));

  await t.test("guest quiz metadata contains only the loaded name and never game data", async () => {
    assert.deepEqual((await api("/quiz-info", undefined, false)).data, { name: null });
    const set = (await api("/sets")).data.sets.find((s) => s.id === "oracle-christmas-2026");
    await api("/sets/start", { setId: set.id });
    await api("/sets/next", {});
    for (const prefix of ["", "/api"]) {
      const response = await fetch(`${base}${prefix}/quiz-info`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.deepEqual(await response.json(), { name: set.name });
    }
    await api("/reset", {});
    assert.deepEqual((await api("/quiz-info", undefined, false)).data, { name: null });
  });

  await t.test("game reset keeps the host logged in and authorized", async () => {
    for (let i = 0; i < 3; i++) {
      assert.equal((await api("/reset", {})).status, 200);
      assert.equal((await api("/auth/session")).data.authenticated, true);
      assert.equal((await api("/sets")).status, 200);
    }
  });

  await t.test("leaving and rejoining with the same device identity preserves nickname, score and answer", async () => {
    const first = await api("/join", { nickname: "Returning player" }, false);
    const playerId = first.data.playerId;
    await sendQuestion();
    await api("/answer", { playerId, answerIndex: 1 }, false);
    await api("/reveal", { correctIndex: 1 });
    assert.equal((await api("/leave", { playerId }, false)).status, 200);
    const returned = await api("/join", { nickname: "Returning player", playerId }, false);
    assert.equal(returned.status, 201);
    assert.equal(returned.data.playerId, playerId);
    assert.equal(returned.data.state.leaderboard.find((p) => p.id === playerId).score, 10);
    assert.equal(returned.data.state.selfAnswer.answerIndex, 1);
    assert.equal(returned.data.state.selfAnswer.correct, true);
    assert.equal((await api("/join", { nickname: "Returning player" }, false)).status, 409);
  });

  await t.test("players cannot control the game through API aliases or forged cookies", async () => {
    const initial = (await api("/state", undefined, false)).data;
    for (const prefix of ["", "/api"]) {
      for (const path of ["/question", "/reveal", "/reset", "/sets/start", "/sets/next", "/sets/reveal", "/display/background", "/RESET/"]) {
        const response = await fetch(`${base}${prefix}${path}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        });
        assert.equal(response.status, 401, `${prefix}${path}`);
      }
    }
    assert.equal((await api("/sets", undefined, false)).status, 401);
    assert.equal((await fetch(`${base}/api/reset`, {
      method: "POST", headers: { Cookie: "quiz_host_session=" + "a".repeat(64) },
    })).status, 401);
    const later = (await api("/state", undefined, false)).data;
    assert.deepEqual(later.question, initial.question);
    assert.deepEqual(later.leaderboard, initial.leaderboard);
    const publicJoin = await api("/join", { nickname: "Public player" }, false);
    assert.equal(publicJoin.status, 201);
    await sendQuestion();
    assert.equal((await api("/answer", { playerId: publicJoin.data.playerId, answerIndex: 1 }, false)).status, 200);
    assert.equal((await api("/reveal", { correctIndex: 1 })).status, 200);
    assert.equal((await api("/state", undefined, false)).data.question.status, "revealed");
  });

  await t.test("incremental streams retain private answers, legacy streams and reconnects get full state", async () => {
    const join = await api("/join", { nickname: "Stream player" });
    const playerId = join.data.playerId;
    const other = (await api("/join", { nickname: "Other stream player" })).data.playerId;
    const controllers = [];
    const stream = async (query) => {
      const controller = new AbortController();
      controllers.push(controller);
      const res = await fetch(`${base}/api/events${query}`, { signal: controller.signal });
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      return async (type, accept = () => true) => {
        const timeout = setTimeout(() => controller.abort(), 5000);
        try {
          while (true) {
            while (!buffer.includes("\n\n")) {
              const { value, done } = await reader.read();
              assert.equal(done, false);
              buffer += value;
            }
            const end = buffer.indexOf("\n\n");
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (!frame.startsWith(`event: ${type}\n`)) continue;
            const data = JSON.parse(frame.split("\n").find((l) => l.startsWith("data: ")).slice(6));
            if (accept(data)) return data;
          }
        } finally { clearTimeout(timeout); }
      };
    };
    try {
      const mine = await stream(`?updates=1&playerId=${playerId}`);
      const theirs = await stream(`?updates=1&playerId=${other}`);
      const legacy = await stream("");
      assert.equal((await mine("state")).selfAnswer, null);
      await theirs("state");
      await legacy("state");
      const q = (await sendQuestion()).data.questionId;
      for (const next of [mine, theirs, legacy]) await next("state", (s) => s.question.id === q);
      const accepted = await api("/answer", { playerId, answerIndex: 1 });
      assert.equal(accepted.data.questionId, q);
      assert.equal(accepted.data.selfAnswer.answerIndex, 1);
      const progress = await mine("progress", (s) => s.answerCounts[1] === 1);
      assert.equal(progress.questionId, q);
      assert.equal(progress.selfAnswer.answerIndex, 1);
      for (const key of ["question", "leaderboard", "answers", "correctIndex"]) {
        assert.equal(Object.hasOwn(progress, key), false);
      }
      assert.equal((await theirs("progress", (s) => s.answerCounts[1] === 1)).selfAnswer, null);
      const old = await legacy("state", (s) => s.answerCounts[1] === 1);
      assert.equal(old.question.correctIndex, null);
      assert.equal(old.selfAnswer, null);
      const reconnected = await stream(`?updates=1&playerId=${playerId}`);
      assert.equal((await reconnected("state")).selfAnswer.answerIndex, 1);
      const duplicate = await api("/answer", { playerId, answerIndex: 0 });
      assert.equal(duplicate.data.duplicate, true);
      assert.equal(duplicate.data.selfAnswer.answerIndex, 1);
      await api("/reveal", { correctIndex: 1 });
      const revealed = await mine("state", (s) => s.question.status === "revealed");
      assert.equal(revealed.selfAnswer.correct, true);
      assert.equal(revealed.leaderboard.find((p) => p.id === playerId).score, 10);
      await api("/reset", {});
      const reset = await mine("state", (s) => s.question.status === "idle");
      assert.equal(reset.selfAnswer, null);
      assert.deepEqual(reset.answerCounts, []);
    } finally { controllers.forEach((c) => c.abort()); }
  });

  await t.test("display backgrounds sync live without replacing the question and survive game reset", async () => {
    assert.equal((await api("/state")).data.displayBackground, "christmas-tree");
    await sendQuestion();
    const initialQuestion = (await api("/state")).data.question;
    const controller = new AbortController();
    const events = await fetch(`${base}/api/events`, { signal: controller.signal });
    const reader = events.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    const nextState = async () => {
      while (!buffer.includes("\n\n")) {
        const { value, done } = await reader.read();
        assert.equal(done, false);
        buffer += value;
      }
      const end = buffer.indexOf("\n\n");
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return JSON.parse(frame.split("\n").find((line) => line.startsWith("data: ")).slice(6));
    };
    try {
      assert.equal((await nextState()).displayBackground, "christmas-tree");
      for (const background of ["christmas-village", "oracle-redbull", "christmas-tree"]) {
        const result = await api("/display/background", { background });
        assert.equal(result.status, 200);
        assert.equal(result.data.displayBackground, background);
        assert.equal((await nextState()).displayBackground, background);
        const state = (await api("/state")).data;
        assert.equal(state.displayBackground, background);
        assert.deepEqual(state.question, initialQuestion);
      }
      for (const background of ["unknown", "", null, {}, 1]) {
        assert.equal((await api("/display/background", { background })).status, 400);
      }
      assert.equal((await api("/state")).data.displayBackground, "christmas-tree");
      await api("/display/background", { background: "christmas-village" });
      await api("/reset", {});
      assert.equal((await api("/state")).data.displayBackground, "christmas-village");
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
  });

  await t.test("accepts answers before the deadline and rejects late answers", async () => {
    assert.equal((await sendQuestion({ timeForAnswer: 1 })).status, 201);
    const { data: initial } = await api("/state");
    assert.equal(initial.question.answerDeadline - initial.question.createdAt, 1000);
    assert.equal(initial.question.timeForAnswer, 1);
    assert.equal((await api("/answer", { playerId: "early", answerIndex: 1 })).status, 200);
    assert.equal((await api("/state")).data.question.answerDeadline, initial.question.answerDeadline);
    await delay(Math.max(0, initial.question.answerDeadline - Date.now()) + 30);
    const late = await api("/answer", { playerId: "late", answerIndex: 1 });
    assert.equal(late.status, 409);
    const { data: expired } = await api("/state");
    assert.equal(expired.question.answerDeadline, initial.question.answerDeadline);
    assert.deepEqual(expired.answerCounts, [0, 1]);
    assert.equal(expired.question.status, "revealed");
    assert.equal(expired.question.correctIndex, 1);
    assert.equal((await api("/reveal", { correctIndex: 1 })).status, 409);
    const { data: revealed } = await api("/state");
    assert.equal(revealed.question.status, "revealed");
    assert.equal(revealed.leaderboard.length, 1);
    assert.equal(revealed.leaderboard[0].id, "early");
  });

  await t.test("omitted or null limits keep questions untimed", async () => {
    for (const extra of [{}, { timeForAnswer: null }]) {
      assert.equal((await sendQuestion(extra)).status, 201);
      const { data } = await api("/state");
      assert.equal(data.question.timeForAnswer, null);
      assert.equal(data.question.answerDeadline, null);
      assert.equal((await api("/answer", { playerId: "untimed", answerIndex: 0 })).status, 200);
    }
  });

  await t.test("correct answers stay private until automatic reveal", async () => {
    await sendQuestion({ timeForAnswer: 1 });
    const { data } = await api("/state");
    assert.equal(data.question.correctIndex, null);
    assert.deepEqual(data.answers, []);
    await delay(1100);
    assert.equal((await api("/state")).data.question.correctIndex, 1);
  });

  await t.test("manual reveal cancels the timer and scores only once", async () => {
    await sendQuestion({ timeForAnswer: 1 });
    await api("/answer", { playerId: "manual", answerIndex: 1 });
    assert.equal((await api("/reveal", { correctIndex: 1 })).status, 200);
    const { data: initial } = await api("/state");
    await delay(1100);
    const { data: later } = await api("/state");
    assert.deepEqual(later.leaderboard, initial.leaderboard);
    assert.ok(later.leaderboard.find((p) => p.id === "manual")?.score > 0);
  });

  await t.test("reset and replacement cancel old reveal timers", async () => {
    await sendQuestion({ timeForAnswer: 1 });
    await sendQuestion({ timeForAnswer: null });
    const { data: replacement } = await api("/state");
    await delay(1100);
    const { data: later } = await api("/state");
    assert.equal(later.question.id, replacement.question.id);
    assert.equal(later.question.status, "active");
    await sendQuestion({ timeForAnswer: 1 });
    await api("/reset", {});
    await delay(1100);
    assert.equal((await api("/state")).data.question.status, "idle");
  });

  await t.test("timed custom questions require a valid correct answer", async () => {
    for (const correctIndex of [null, -1, 2, 0.5, "1"]) {
      assert.equal((await sendQuestion({ timeForAnswer: 1, correctIndex })).status, 400);
    }
  });

  await t.test("invalid limits are rejected without replacing the question", async () => {
    await sendQuestion({ timeForAnswer: 20 });
    const { data: initial } = await api("/state");
    for (const timeForAnswer of [0, -1, 1.5, "20", "bad", false, Number.MAX_SAFE_INTEGER]) {
      assert.equal((await sendQuestion({ timeForAnswer })).status, 400);
    }
    assert.equal((await api("/state")).data.question.id, initial.question.id);
  });

  await t.test("set questions carry individual limits and reset clears timing", async () => {
    const { data: { sets } } = await api("/sets");
    const set = sets.find((entry) => entry.questions.some((q) => q.timeForAnswer === 20));
    assert.ok(set, "An example set contains a 20-second question");
    assert.equal((await api("/sets/start", { setId: set.id })).status, 200);
    const target = set.questions.findIndex((q) => q.timeForAnswer === 20);
    for (let index = 0; index <= target; index += 1) {
      assert.equal((await api("/sets/next", {})).status, 201);
      const { data } = await api("/state");
      assert.equal(data.question.timeForAnswer, set.questions[index].timeForAnswer);
      if (index < target) assert.equal((await api("/sets/reveal", {})).status, 200);
      else assert.equal(data.question.answerDeadline - data.question.createdAt, 20000);
    }
    await api("/answer", { playerId: "set-player", answerIndex: 0 });
    const { data: started } = await api("/state");
    await delay(Math.max(0, started.question.answerDeadline - Date.now()) + 100);
    const { data: revealed } = await api("/state");
    assert.equal(revealed.question.status, "revealed");
    assert.equal(typeof revealed.question.correctIndex, "number");
    assert.equal((await api("/sets/reveal", {})).status, 409);
    assert.equal((await api("/sets/next", {})).status, 201);
    await api("/reset", {});
    const { data } = await api("/state");
    assert.equal(data.question.answerDeadline, null);
    assert.equal(data.question.timeForAnswer, null);
    assert.equal((await api("/answer", { playerId: "after-reset", answerIndex: 0 })).status, 409);
  });
});
