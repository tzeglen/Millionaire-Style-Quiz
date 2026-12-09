import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import test from "node:test";
import { createHostAuth, hashHostPassword } from "../host-auth.js";

const password = "isolated-host-auth-test-password";
const passwordHash = hashHostPassword(password);

async function fixture(t, options = {}) {
  const app = express();
  app.set("trust proxy", "loopback");
  app.use(express.json());
  const auth = createHostAuth({ passwordHash, ...options });
  auth.mount(app);
  app.post("/reset", auth.requireHost, (_req, res) => res.json({ authorized: true }));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, body, headers = {}) => fetch(base + path, {
    headers: { "Content-Type": "application/json", ...headers },
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
  });
  const login = async (headers = {}) => {
    const response = await request("/auth/login", { password }, headers);
    assert.equal(response.status, 200);
    return response.headers.get("set-cookie");
  };
  return { request, login, base };
}

test("host sessions are private, rotate, persist across requests and revoke on logout", async (t) => {
  const { request, login } = await fixture(t);
  assert.deepEqual(await (await request("/auth/session")).json(), { authenticated: false });
  assert.equal((await request("/reset", {})).status, 401);
  assert.equal((await request("/auth/login", { password: "wrong" })).status, 401);
  const setCookie = await login();
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);
  assert.match(setCookie, /Path=\//);
  assert.ok(!setCookie.includes(password));
  const cookie = setCookie.split(";")[0];
  assert.equal((await request("/reset", {}, { Cookie: cookie })).status, 200);
  assert.equal((await (await request("/auth/session", undefined, { Cookie: cookie })).json()).authenticated, true);
  const rotated = (await login({ Cookie: cookie })).split(";")[0];
  assert.notEqual(rotated, cookie);
  assert.equal((await request("/reset", {}, { Cookie: cookie })).status, 401);
  assert.equal((await request("/reset", {}, { Cookie: rotated })).status, 200);
  const loggedOut = await request("/auth/logout", {}, { Cookie: rotated });
  assert.equal(loggedOut.status, 200);
  assert.match(loggedOut.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await request("/reset", {}, { Cookie: rotated })).status, 401);
});

test("host requests reject cross-origin attempts and missing configuration", async (t) => {
  const { request, login } = await fixture(t);
  assert.equal((await request("/auth/login", { password }, { Origin: "https://attacker.example" })).status, 403);
  const cookie = (await login()).split(";")[0];
  for (const path of ["/reset", "/auth/logout"]) {
    assert.equal((await request(path, {}, { Cookie: cookie, Origin: "https://attacker.example" })).status, 403);
  }
  assert.equal((await request("/reset", {}, { Cookie: cookie })).status, 200);
  const disabled = await fixture(t, { passwordHash: "" });
  assert.equal((await disabled.request("/reset", {})).status, 503);
  assert.equal((await disabled.request("/auth/login", { password })).status, 503);
});

test("production uses secure host-only cookies and refuses HTTP control", async (t) => {
  const { request, login } = await fixture(t, { secure: true });
  assert.equal((await request("/auth/login", { password })).status, 403);
  const setCookie = await login({ "X-Forwarded-Proto": "https" });
  assert.ok(setCookie.startsWith("__Host-quiz_host_session="));
  assert.match(setCookie, /; Secure/);
  assert.doesNotMatch(setCookie, /; Domain=/i);
  const cookie = setCookie.split(";")[0];
  assert.equal((await request("/reset", {}, { Cookie: cookie })).status, 403);
  assert.equal((await request("/reset", {}, { Cookie: cookie, "X-Forwarded-Proto": "https" })).status, 200);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 13 * 60 * 60 * 1000);
  assert.equal((await request("/reset", {}, { Cookie: cookie, "X-Forwarded-Proto": "https" })).status, 401);
});

test("repeated password guesses are rate limited", async (t) => {
  const { request } = await fixture(t);
  for (let i = 0; i < 8; i++) {
    assert.equal((await request("/auth/login", { password: "wrong" })).status, 401);
  }
  const blocked = await request("/auth/login", { password });
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
});

test("stored sessions survive a new auth instance and remain revocable", async (t) => {
  const saved = new Map();
  const sessionStore = {
    get: async (key) => saved.get(key),
    set: async (key, value, ttl) => {
      assert.equal(ttl, 12 * 60 * 60 * 1000);
      assert.match(key, /^[a-f0-9]{64}$/);
      saved.set(key, value);
    },
    delete: async (key) => saved.delete(key),
  };
  const first = await fixture(t, { sessionStore });
  const cookie = (await first.login()).split(";")[0];
  const restarted = await fixture(t, { sessionStore });
  assert.equal((await restarted.request("/auth/session", undefined, { Cookie: cookie })).status, 200);
  assert.equal((await restarted.request("/reset", {}, { Cookie: cookie })).status, 200);
  assert.equal((await restarted.request("/auth/session", undefined, { Cookie: cookie }).then((r) => r.json())).authenticated, true);
  await restarted.request("/auth/logout", {}, { Cookie: cookie });
  assert.equal((await first.request("/reset", {}, { Cookie: cookie })).status, 401);
  assert.equal(saved.size, 0);

  const oldCookie = (await first.login()).split(";")[0];
  const changedPassword = await fixture(t, { sessionStore, passwordHash: hashHostPassword("new-password") });
  assert.equal((await changedPassword.request("/reset", {}, { Cookie: oldCookie })).status, 401);
});

test("unavailable session storage fails closed without invalidating the browser cookie", async (t) => {
  let unavailable = false;
  const saved = new Map();
  const sessionStore = {
    get: async (key) => { if (unavailable) throw new Error("offline"); return saved.get(key); },
    set: async (key, value) => saved.set(key, value),
    delete: async (key) => saved.delete(key),
  };
  const { request, login } = await fixture(t, { sessionStore });
  const cookie = (await login()).split(";")[0];
  unavailable = true;
  for (const [path, body] of [["/auth/session", undefined], ["/reset", {}]]) {
    const response = await request(path, body, { Cookie: cookie });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("set-cookie"), null);
  }
  unavailable = false;
  assert.equal((await request("/reset", {}, { Cookie: cookie })).status, 200);
});
