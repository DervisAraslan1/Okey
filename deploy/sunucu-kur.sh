#!/usr/bin/env bash
# Okey'i VoidPanel sunucusuna kurar ya da günceller (aynı komut).
#   Kullanım: ./deploy/sunucu-kur.sh [alan-adı]      (varsayılan: okey.voidsoft.com.tr)
#   SSH hedefi SSH_HOST ile değişir (varsayılan: voidsoft).
# Yapı: tek konteyner "okey" (voidpanel.managed=1), oda kayıtları vp-okey volume'ünde (gece yedeği),
# port sadece 127.0.0.1'de; dışarıya Caddy açar (HTTPS + WebSocket).
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${1:-okey.voidsoft.com.tr}"
SSH_HOST="${SSH_HOST:-voidsoft}"
if [[ ! "$HOST" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ ]]; then echo "geçersiz alan adı: $HOST" >&2; exit 1; fi

echo "==> derleniyor"
npm run build -w web >/dev/null
npm run build -w server >/dev/null

echo "==> paketleniyor"
stage=$(mktemp -d)
cp deploy/Dockerfile server/dist/main.js "$stage/"
cp -r web/dist "$stage/public"
tar -czf "$stage.tgz" -C "$stage" .
scp -q "$stage.tgz" "$SSH_HOST:/tmp/okey-build.tgz"
rm -rf "$stage" "$stage.tgz"

echo "==> sunucuda kuruluyor"
ssh "$SSH_HOST" HOST="$HOST" 'bash -s' <<'REMOTE'
set -euo pipefail
b=/tmp/okey-build
rm -rf "$b"; mkdir -p "$b"
tar -xzf /tmp/okey-build.tgz -C "$b"; rm -f /tmp/okey-build.tgz
docker build -q -t okey-app:latest "$b" >/dev/null
rm -rf "$b"
echo "imaj hazır: okey-app:latest"

port=""
if docker inspect okey >/dev/null 2>&1; then
  port=$(docker port okey 8787 | head -1 | sed 's/.*://')
  docker stop -t 10 okey >/dev/null || true   # SIGTERM: odalar diske yazılır
  docker rm -f okey >/dev/null
fi
if [ -z "$port" ]; then
  # durmuş konteynerlerin portları "docker ps"te görünmez; hepsinin ayarına bakılır
  used=$(docker ps -aq | xargs -r docker inspect -f '{{range $k, $v := .HostConfig.PortBindings}}{{range $v}}{{.HostPort}} {{end}}{{end}}')
  for p in $(seq 20000 29999); do
    if ! ss -ltn | grep -q ":$p " && ! grep -qw "$p" <<<"$used"; then port=$p; break; fi
  done
fi
docker run -d --name okey --label voidpanel.managed=1 --restart unless-stopped \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  --memory 256m -p "127.0.0.1:$port:8787" -v vp-okey:/data okey-app:latest >/dev/null
code=000
for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "127.0.0.1:$port/health" || true)
  [ "$code" = 200 ] && break
  sleep 1
done
echo "uygulama: 127.0.0.1:$port -> $code"
[ "$code" = 200 ] || { docker logs --tail 40 okey >&2; exit 1; }

python3 - "$HOST" "$port" <<'PY'
import json, sys, datetime, os
host, port = sys.argv[1], sys.argv[2]
p = "/var/lib/voidpanel/domains.json"
lst = json.load(open(p)) if os.path.exists(p) else []
up = "127.0.0.1:" + port
for d in lst:
    if d["host"] == host:
        if d.get("upstream") == up and d.get("app") == "okey":
            sys.exit(0)
        d.update({"kind": "app", "app": "okey", "upstream": up})
        break
else:
    lst.append({"host": host, "kind": "app", "app": "okey", "upstream": up,
                "created": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")})
tmp = p + ".tmp"
json.dump(lst, open(tmp, "w"), indent=2); os.chmod(tmp, 0o600); os.replace(tmp, p)
print("alan adı kaydedildi:", host)
open("/tmp/vp-restart-okey", "w").write("1")
PY
if [ -f /tmp/vp-restart-okey ]; then
  rm -f /tmp/vp-restart-okey
  systemctl restart voidpanel; sleep 3
  echo "panel yeniden başlatıldı (Caddy ayarı + SSL)"
fi
docker image prune -f >/dev/null
REMOTE
echo "==> bitti: https://$HOST"
