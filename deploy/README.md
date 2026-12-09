# OCI production deployment

Deployed on 2026-12-09 to the Oracle Linux VM accessible with `ssh quiz`.

- Players: `https://quiz.racingdemo.online/`
- Host: `https://quiz.racingdemo.online/host`
- Audience: `https://quiz.racingdemo.online/display`
- Health: `https://quiz.racingdemo.online/api/health`

Nginx listens on ports 80 and 443. The Node application listens only on `127.0.0.1:4000`.
Redis is local, with append-only persistence enabled. All three services start at boot.
The host panel requires a password. All host-only API operations require a valid
server-side session, including bare and `/api/` URL variants. Player joins, answers
and the audience display remain public.
The named host redirects HTTP to HTTPS. Direct HTTP access at `92.6.38.103` is
retained for compatibility with existing sessions and local deployment health checks.

## HTTPS

The public OCI DNS zone `racingdemo.online` in compartment `Racing_Challenge_Demo`
contains `quiz.racingdemo.online A 92.6.38.103` (TTL 300). The apex domain continues
to point at its original service, `158.180.35.107`.

A Let's Encrypt certificate was issued on 2026-12-09; its initial expiry is
2027-03-09. The private key remains on the VM under `/etc/letsencrypt/` and is
never included in release archives. Certbot and its Nginx plugin are installed in
the isolated Python 3.12 environment `/opt/certbot`.

`quiz-certbot-renew.timer` checks renewal twice daily with a randomized delay,
and the deploy hook reloads Nginx after renewal. The Nginx authenticator handles
HTTP-01 validation; inbound TCP/80 must remain available. TCP/443 is permitted
in the existing OCI subnet security list and the VM firewall.

```bash
ssh quiz 'sudo systemctl list-timers quiz-certbot-renew.timer'
ssh quiz 'sudo journalctl -u quiz-certbot-renew.service -n 50 --no-pager'
ssh quiz 'sudo /opt/certbot/bin/certbot renew --dry-run --no-random-sleep-on-renew'
```

The installer selects the saved HTTPS config when the certificate exists. On a
fresh VM it uses `quiz.http.nginx.conf`; after DNS points to that VM, add a named
Nginx host for `quiz.racingdemo.online`, then issue the certificate with
`/opt/certbot/bin/certbot --nginx --redirect -d quiz.racingdemo.online`. Enable the
renewal timer and open HTTPS in both OCI and the OS firewall. No certificate keys
or ACME account credentials should be copied to the repository.

## Operations

```bash
ssh quiz 'sudo systemctl status millionaire-quiz nginx redis --no-pager'
ssh quiz 'sudo journalctl -u millionaire-quiz -n 100 --no-pager'
ssh quiz 'sudo systemctl restart millionaire-quiz'
ssh quiz 'sudo systemctl stop millionaire-quiz'
ssh quiz 'sudo systemctl start millionaire-quiz'
```

Code is installed in timestamped `/opt/millionaire-quiz/releases/` directories.
`/opt/millionaire-quiz/current` points to the active release. State is stored separately
in Redis under `quiz:state:v1`, so deploying or rolling back code does not reset the game.
The service runs as the dedicated `quiz` user with read-only application files.
Logs go to the system journal; Nginx access/error logs are in `/var/log/nginx/`.

## Host password

The installer generates a strong password on first deployment and preserves it on
subsequent releases. Retrieve it through your existing SSH access:

```bash
ssh quiz 'sudo cat /etc/millionaire-quiz/host-password.txt'
```

Use it at `https://quiz.racingdemo.online/host`. No username is required. The server
loads a salted scrypt hash from `/etc/millionaire-quiz/host.env` using systemd's
`EnvironmentFile`. The plaintext recovery file and hash file are root-only (0600),
outside releases and the repository. Do not copy them into source control.

Sessions use random opaque tokens in a host-only HttpOnly, Secure, SameSite=Strict
cookie and expire after 12 hours. Production session records live in Redis under
`quiz:host-session:v1:*`, separately from the game snapshot, with a matching TTL.
Game resets, application restarts and deployments preserve valid sessions. Logout
or a password-hash change revokes access. In-memory local development mode retains
sessions only for that process's lifetime.
Host login/control over plain HTTP is refused in production. Other-origin login
and control requests are rejected. Login guesses are rate limited.
If the password hash is missing/invalid, host controls fail closed with HTTP 503.

To rotate the generated password, archive both existing files in a root-only backup
directory, rerun `deploy/provision-host-auth.mjs` as root, then restart
`millionaire-quiz`. Existing sessions are invalidated because they are bound to the
previous password hash; an ordinary restart with the same hash preserves sessions.

## Redeploy from the Mac

Use the project root. Build the client, package only runtime files and tests, then install:

```bash
(cd client && npm ci && npm run build)
COPYFILE_DISABLE=1 tar --no-xattrs -czf /tmp/quiz-release.tar.gz \
  server/index.js server/host-auth.js server/package.json server/package-lock.json \
  server/question_sets server/test client/dist deploy
ssh quiz 'cat > /tmp/quiz-release.tar.gz' < /tmp/quiz-release.tar.gz
ssh quiz 'set -eu; stage=$(mktemp -d /tmp/quiz-deploy.XXXXXX); tar -xzf /tmp/quiz-release.tar.gz -C "$stage"; sudo bash "$stage/deploy/install.sh"'
```

The installer runs API tests against an isolated in-memory server before activating
the release. It is intended for this dedicated VM and manages the main Nginx config;
the original Nginx and Redis configs are saved with `.pre-quiz` suffixes.

First-time package setup on Oracle Linux 9:

```bash
sudo dnf -y module enable nodejs:24 nginx:1.26 redis:7
sudo dnf -y install nodejs npm nginx redis
```

The OS firewall permits HTTP/HTTPS. OCI network rules must also allow inbound TCP/80 and TCP/443.
At deployment time the public health endpoint responded with HTTP 200 from the VM.
HTTP requests from the Mac were intercepted with HTTP 503 by the corporate Secure
Web Gateway; this response did not come from the application.

## Performance and load tests

For 200 concurrent players, answer/lobby updates are coalesced at 100 ms intervals.
New clients subscribe with `/api/events?updates=1` and receive compact `progress`
events; they merge these only when the question ID matches. Question changes,
reveals, resets and background changes still send full state immediately. Existing
clients without the query flag receive compatible full states at the same bounded
rate. Each answer POST returns the player's accepted choice for immediate feedback.
Slow SSE clients retain at most one pending resynchronization, and connections get
heartbeat comments every 20 seconds.

Redis snapshots are coalesced over 10 ms and written in order. A successful answer
still waits for the Redis write before acknowledgment. Startup loads Redis before
listening; SIGTERM closes streams and flushes state before exiting.

Reproduce the 200-player test on the VM (separate local Node, Nginx and Redis
processes, ports 4001/18080/16379; production state is not used):

```bash
ssh quiz 'node /opt/millionaire-quiz/current/deploy/load-test.mjs'
ssh quiz 'UPDATES=0 node /opt/millionaire-quiz/current/deploy/load-test.mjs'
ssh quiz 'LOAD_ROUNDS=15 HOLD_SECONDS=60 node /opt/millionaire-quiz/current/deploy/load-test.mjs'
```

Run these tests sequentially because they share isolated test ports. The report is
written to `/tmp/quiz-loadtest-result.json`, overridable via `REPORT_PATH`.
`QUIZ_APP_DIR` can point at a candidate release's `server` directory before deploying.

Recorded results from 2026-12-09 are in [reports](reports/). The four-round comparison
uses 200 players and two additional SSE screens, three simultaneous answer bursts
and one round spread over five seconds. Tests also verify every player's score,
private accepted answer, and restoration from Redis after restarting the test app.
The extended run adds 15 rounds and a 60-second idle hold to exercise heartbeats.
These are VM-local API/SSE tests; browser rendering and WAN latency are not load-tested.

Final deployed release: `20261209T153501Z`. After activation, the public pages and
SSE endpoint passed smoke checks, and Redis state matched the predeployment backup.
All 11 functional tests passed. The deployed release was also exercised using the
isolated four-round load test, with no HTTP errors or SSE disconnects:

| Metric | Baseline | Deployed version |
| --- | ---: | ---: |
| Worst round's p95 answer acknowledgment (simultaneous burst) | 6689.9 ms | 74.3 ms |
| p95 acknowledgment with answers spread over 5 seconds | 2197.4 ms | 16.3 ms |
| SSE traffic across the four rounds and lobby | 2070.1 MiB | 46.2 MiB |
| Peak application RSS | 267.8 MiB | 247.6 MiB |

The longer test passed 15 rounds (3000 accepted answers), a 60-second idle hold,
and a restart/durable-state check. Old clients also passed the four-round scenario.
Refresh open browser tabs to use compact progress events and the immediate answer
acknowledgment UI.

The load test authenticates only its host-control requests with a generated test
password; 200 simulated players and both SSE screens have no host credentials.
It uses `NODE_ENV=test` for its isolated loopback HTTP services so production's
HTTPS-only session cookie policy is exercised separately by the authentication tests.
It also reuses the exact same host cookie after restarting the isolated application,
and again after resetting its game, to verify that both operations preserve login.
