import { randomBytes } from "node:crypto";
import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { hashHostPassword } from "../server/host-auth.js";

const directory = process.argv[2] || "/etc/millionaire-quiz";
mkdirSync(directory, { recursive: true, mode: 0o700 });
const envFile = `${directory}/host.env`;
if (existsSync(envFile)) {
  if (!/^HOST_PASSWORD_HASH=scrypt:[a-f0-9]{32}:[a-f0-9]{128}\n?$/.test(readFileSync(envFile, "utf8"))) {
    throw new Error("Existing host.env is invalid; refusing to replace host credentials.");
  }
} else {
  const password = randomBytes(24).toString("base64url");
  writeFileSync(`${directory}/host-password.txt`, `${password}\n`, { mode: 0o600, flag: "wx" });
  writeFileSync(envFile, `HOST_PASSWORD_HASH=${hashHostPassword(password)}\n`, { mode: 0o600, flag: "wx" });
}
console.log("Host credentials configured; password was not printed.");
