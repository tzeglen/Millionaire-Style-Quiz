#!/usr/bin/env bash
# Run as root on the dedicated Oracle Linux quiz VM after extracting a release.
set -euo pipefail
source_dir=$(cd "$(dirname "$0")/.." && pwd)
release_dir="/opt/millionaire-quiz/releases/$(date -u +%Y%m%dT%H%M%SZ)"

id quiz >/dev/null 2>&1 || useradd --system --home-dir /var/lib/millionaire-quiz --create-home --shell /sbin/nologin quiz
install -d -o quiz -g quiz "$release_dir" /var/cache/millionaire-quiz/npm
cp -R "$source_dir/server" "$source_dir/client" "$source_dir/deploy" "$release_dir/"
chown -R quiz:quiz "$release_dir"
runuser -u quiz -- bash -c 'cd "$1/server" && npm ci --omit=dev --cache /var/cache/millionaire-quiz/npm' _ "$release_dir"
runuser -u quiz -- bash -c 'cd "$1/server" && npm test' _ "$release_dir"
# Application code is read-only to the service; state lives in Redis.
chown -R root:root "$release_dir"
/usr/bin/node "$release_dir/deploy/provision-host-auth.mjs"

if [ ! -e /etc/nginx/nginx.conf.pre-quiz ]; then
    cp -a /etc/nginx/nginx.conf /etc/nginx/nginx.conf.pre-quiz
fi
install -m 0644 "$source_dir/deploy/nginx.conf" /etc/nginx/nginx.conf
if [ -f /etc/letsencrypt/live/quiz.racingdemo.online/fullchain.pem ]; then
    install -m 0644 "$source_dir/deploy/quiz.nginx.conf" /etc/nginx/conf.d/quiz.conf
else
    # Bootstrap a fresh VM over HTTP before requesting its TLS certificate.
    install -m 0644 "$source_dir/deploy/quiz.http.nginx.conf" /etc/nginx/conf.d/quiz.conf
fi
nginx -t
# Keep SELinux enforcing while permitting Nginx to reach the local backend.
setsebool -P httpd_can_network_connect 1

if [ ! -e /etc/redis/redis.conf.pre-quiz ]; then
    cp -a /etc/redis/redis.conf /etc/redis/redis.conf.pre-quiz
fi
sed -i 's/^appendonly no$/appendonly yes/' /etc/redis/redis.conf
systemctl enable --now redis

install -m 0644 "$source_dir/deploy/millionaire-quiz.service" /etc/systemd/system/millionaire-quiz.service
previous_release=$(readlink -f /opt/millionaire-quiz/current || true)
install -d -m 0700 /var/lib/millionaire-quiz/backups
redis-cli --raw GET quiz:state:v1 > "/var/lib/millionaire-quiz/backups/$(basename "$release_dir").json"
ln -sfn "$release_dir" /opt/millionaire-quiz/current
systemctl daemon-reload
systemctl enable millionaire-quiz nginx
systemctl restart millionaire-quiz nginx
healthy=false
for attempt in {1..30}; do
    if curl --fail --silent http://127.0.0.1/api/health >/dev/null; then
        healthy=true
        break
    fi
    sleep 1
done
if [ "$healthy" != true ]; then
    if [ -n "$previous_release" ]; then
        ln -sfn "$previous_release" /opt/millionaire-quiz/current
        systemctl restart millionaire-quiz
    fi
    echo "New release failed its health check; restored previous application release." >&2
    exit 1
fi
# Redis and Node stay local; publish HTTP and HTTPS when a certificate exists.
firewall-cmd --permanent --add-service=http
firewall-cmd --add-service=http
if [ -f /etc/letsencrypt/live/quiz.racingdemo.online/fullchain.pem ]; then
    firewall-cmd --permanent --add-service=https
    firewall-cmd --add-service=https
    install -m 0644 "$source_dir/deploy/quiz-certbot-renew.service" /etc/systemd/system/quiz-certbot-renew.service
    install -m 0644 "$source_dir/deploy/quiz-certbot-renew.timer" /etc/systemd/system/quiz-certbot-renew.timer
    systemctl daemon-reload
    systemctl enable --now quiz-certbot-renew.timer
fi
systemctl --no-pager --full status millionaire-quiz nginx redis
