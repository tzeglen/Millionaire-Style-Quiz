import { randomBytes, createHash, scrypt as deriveKey, scryptSync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(deriveKey);
const COOKIE = "quiz_host_session";
const SESSION_MS = 12 * 60 * 60 * 1000;
const digest = (token) => createHash("sha256").update(token).digest("hex");

export const hashHostPassword = (password) => {
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${scryptSync(password, salt, 64).toString("hex")}`;
};

export function createHostAuth({ passwordHash, secure = false, sessionStore }) {
  const cookieName = secure ? `__Host-${COOKIE}` : COOKIE;
  const sessions = new Map();
  const passwordFingerprint = digest(passwordHash || "");
  const store = sessionStore || {
    get: (key) => sessions.get(key),
    set: (key, session) => {
      for (const [id, value] of sessions) if (value.expires <= Date.now()) sessions.delete(id);
      if (sessions.size >= 64) sessions.delete(sessions.keys().next().value);
      sessions.set(key, session);
    },
    delete: (key) => sessions.delete(key),
  };
  const handleStorageErrors = (handler) => (req, res, next) => {
    Promise.resolve(handler(req, res, next)).catch(() => {
      console.error("Host session storage is unavailable");
      if (!res.headersSent) res.status(503).json({ message: "Host session is temporarily unavailable. Try again shortly." });
    });
  };
  const attempts = new Map();
  let verifying = 0;
  const parts = (passwordHash || "").split(":");
  const configured = parts.length === 3 && parts[0] === "scrypt" &&
    /^[a-f0-9]{32}$/.test(parts[1]) && /^[a-f0-9]{128}$/.test(parts[2]);

  const tokenFrom = (req) => (req.headers.cookie || "").split(";")
    .map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
  const authenticated = async (req) => {
    const token = tokenFrom(req);
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return false;
    const key = digest(token);
    const session = await store.get(key);
    if (!session) return false;
    if (session.expires <= Date.now() || session.passwordFingerprint !== passwordFingerprint) {
      await store.delete(key);
      return false;
    }
    return true;
  };
  const sameOrigin = (req) => !req.headers.origin ||
    req.headers.origin === `${req.protocol}://${req.get("host")}`;
  const transportAllowed = (req, res) => {
    if (secure && !req.secure) {
      res.status(403).json({ message: "Open the host panel using HTTPS." });
      return false;
    }
    return true;
  };
  const setCookie = (res, token, maxAge) => res.cookie(cookieName, token, {
    httpOnly: true, secure, sameSite: "strict", path: "/", maxAge,
  });

  const requireHost = handleStorageErrors(async (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!transportAllowed(req, res)) return;
    if (!configured) return res.status(503).json({ message: "Host password is not configured." });
    if (!await authenticated(req)) return res.status(401).json({ message: "Log in as the host to control the game." });
    if (!sameOrigin(req)) return res.status(403).json({ message: "Cross-origin host requests are not allowed." });
    next();
  });

  const mount = (app) => {
    app.get("/auth/session", handleStorageErrors(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.json({ authenticated: (!secure || req.secure) && await authenticated(req) });
    }));
    app.post("/auth/login", handleStorageErrors(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (!transportAllowed(req, res)) return;
      if (!sameOrigin(req)) return res.status(403).json({ message: "Cross-origin login is not allowed." });
      if (!configured) return res.status(503).json({ message: "Host password is not configured." });
      const now = Date.now();
      for (const [ip, attempt] of attempts) if (attempt.until <= now) attempts.delete(ip);
      const ip = req.ip;
      const attempt = attempts.get(ip) || { count: 0, until: now + 15 * 60 * 1000 };
      if (attempt.count >= 8 || verifying >= 2) {
        res.setHeader("Retry-After", "900");
        return res.status(429).json({ message: "Too many login attempts. Try again later." });
      }
      if (attempts.size >= 1000 && !attempts.has(ip)) attempts.delete(attempts.keys().next().value);
      attempt.count += 1;
      attempts.set(ip, attempt);
      const password = req.body?.password;
      if (typeof password !== "string" || !password.length || password.length > 256) {
        return res.status(401).json({ message: "Incorrect host password." });
      }
      verifying += 1;
      let valid = false;
      try {
        const key = await scrypt(password, parts[1], 64);
        valid = timingSafeEqual(key, Buffer.from(parts[2], "hex"));
      } catch {
        return res.status(503).json({ message: "Login is temporarily unavailable." });
      } finally { verifying -= 1; }
      if (!valid) return res.status(401).json({ message: "Incorrect host password." });
      attempts.delete(ip);
      // Session data is independent of the game snapshot and bound to this password.
      const oldToken = tokenFrom(req);
      const token = randomBytes(32).toString("hex");
      await store.set(digest(token), { expires: Date.now() + SESSION_MS, passwordFingerprint }, SESSION_MS);
      if (oldToken) await store.delete(digest(oldToken));
      setCookie(res, token, SESSION_MS);
      res.json({ authenticated: true });
    }));
    app.post("/auth/logout", handleStorageErrors(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (!transportAllowed(req, res)) return;
      if (!sameOrigin(req)) return res.status(403).json({ message: "Cross-origin logout is not allowed." });
      const token = tokenFrom(req);
      if (token) await store.delete(digest(token));
      setCookie(res, "", 0);
      res.json({ authenticated: false });
    }));
  };
  return { mount, requireHost };
}
