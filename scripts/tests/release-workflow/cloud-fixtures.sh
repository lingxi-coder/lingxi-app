#!/usr/bin/env bash
set -euo pipefail
umask 077

root=/var/lib/lingxi-release-qa
install -d -m 0700 "$root"
exec 9>"$root/bootstrap.lock"
flock 9
[[ ! -f "$root/ready" ]] || exit 0
cd "$root"

if [[ ! -f config.json ]]; then
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq docker.io openssl python3
systemctl enable --now docker

public_ip="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip)"
private_ip="$(curl -fsS -H 'Metadata-Flavor: Google' http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/ip)"
export public_ip private_ip
install -d -m 0755 tls init objects
openssl req -x509 -newkey rsa:3072 -nodes -days 2 -subj '/CN=Release QA CA' -keyout ca.key -out tls/ca.pem \
  -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' -addext 'keyUsage=critical,keyCertSign,cRLSign'
openssl req -new -newkey rsa:3072 -nodes -subj "/CN=$public_ip" -keyout tls/server.key -out server.csr
printf 'subjectAltName=IP:%s,IP:%s,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' "$public_ip" "$private_ip" > server.ext
openssl x509 -req -in server.csr -CA tls/ca.pem -CAkey ca.key -CAcreateserial -out tls/server.pem -days 2 -sha256 -extfile server.ext
install -o 999 -g 999 -m 0600 tls/server.key tls/postgres.key
python3 - <<'PY'
import csv
import json
import os
import secrets
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

def secret():
    return secrets.token_hex(24)

def env(name, values):
    Path(name + ".env").write_text("".join(f"{key}={value}\n" for key, value in values.items()))

host = os.environ["public_ip"]
pg_admin, pg_reader, pg_writer, my_admin, my_reader, mongo_admin, mongo_reader, redis_admin, redis_reader = (
    secret() for _ in range(9)
)
env("postgres", {"POSTGRES_PASSWORD": pg_admin, "POSTGRES_DB": "lingxi_qa"})
env("mysql", {"MYSQL_ROOT_PASSWORD": my_admin, "MYSQL_DATABASE": "lingxi_qa", "MYSQL_USER": "fixture", "MYSQL_PASSWORD": my_reader})
env("mongo", {"MONGO_INITDB_ROOT_USERNAME": "qa_root", "MONGO_INITDB_ROOT_PASSWORD": mongo_admin})

source = datetime(2024, 1, 1, tzinfo=timezone.utc)
rows = [
    (i, ["east", "west", "north"][i % 3], "paid" if i % 4 else "open",
     str(Decimal(i * 125) / 100), i % 7, 9007199254740992 + i,
     (source + timedelta(hours=i)).strftime("%Y-%m-%d %H:%M:%S"), None if i % 5 == 0 else f"n{i}")
    for i in range(1, 121)
]
columns = "id,region,status,total,qty,big,placed,note".split(",")

def literal(value):
    if value is None:
        return "NULL"
    if isinstance(value, int):
        return str(value)
    return "'" + value.replace("'", "''") + "'"

insert = "INSERT INTO orders (" + ",".join(columns) + ") VALUES\n" + ",\n".join(
    "(" + ",".join(map(literal, row)) + ")" for row in rows) + ";\n"
schema = """
CREATE TABLE orders (
    id integer PRIMARY KEY, region varchar(32) NOT NULL, status varchar(20) NOT NULL,
    total numeric(18,2) NOT NULL, qty integer NOT NULL, big bigint NOT NULL,
    placed timestamp NOT NULL, note varchar(160), review_status varchar(20) NOT NULL DEFAULT 'open',
    review_note varchar(160), review_revision integer NOT NULL DEFAULT 1
);
"""
postgres = schema + insert + f"""
CREATE ROLE fixture LOGIN PASSWORD '{pg_reader}';
CREATE ROLE review_writer LOGIN PASSWORD '{pg_writer}';
GRANT CONNECT ON DATABASE lingxi_qa TO fixture, review_writer;
GRANT USAGE ON SCHEMA public TO fixture, review_writer;
GRANT SELECT ON orders TO fixture, review_writer;

CREATE TABLE order_review_receipts (
    operation text PRIMARY KEY, record_id integer NOT NULL, actor text NOT NULL, partition text NOT NULL,
    expected_revision integer NOT NULL, changes jsonb NOT NULL, outcome text NOT NULL
);
GRANT SELECT ON order_review_receipts TO fixture;
"""
postgres += """
CREATE FUNCTION apply_order_review(op text, record integer, who text, part text, expected integer, fields jsonb)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $action$
DECLARE
    receipt public.order_review_receipts%ROWTYPE;
    outcome text;
BEGIN
    IF op !~ '^[A-Za-z0-9_-]{1,64}$' OR char_length(who) NOT BETWEEN 1 AND 128
       OR jsonb_typeof(fields) <> 'object' OR fields = '{}'::jsonb
       OR fields - 'review_status' - 'review_note' <> '{}'::jsonb
       OR fields ? 'review_status' AND (jsonb_typeof(fields->'review_status') <> 'string'
         OR fields->>'review_status' NOT IN ('open', 'accepted', 'hold'))
       OR fields ? 'review_note' AND (jsonb_typeof(fields->'review_note') <> 'string'
         OR char_length(fields->>'review_note') > 160) THEN
        RETURN 'rejected';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(op, 0));
    SELECT * INTO receipt FROM public.order_review_receipts WHERE operation = op;
    IF FOUND THEN
        IF (receipt.record_id, receipt.actor, receipt.partition, receipt.expected_revision, receipt.changes)
           IS DISTINCT FROM (record, who, part, expected, fields) THEN RETURN 'conflict'; END IF;
        RETURN receipt.outcome;
    END IF;
    UPDATE public.orders
       SET review_status = COALESCE(fields->>'review_status', review_status),
           review_note = COALESCE(fields->>'review_note', review_note),
           review_revision = review_revision + 1
     WHERE id = record AND region = part AND review_revision = expected;
    outcome := CASE WHEN FOUND THEN 'applied' ELSE 'conflict' END;
    INSERT INTO public.order_review_receipts VALUES(op, record, who, part, expected, fields, outcome);
    RETURN outcome;
END
$action$;
REVOKE ALL ON FUNCTION apply_order_review(text, integer, text, text, integer, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION apply_order_review(text, integer, text, text, integer, jsonb) TO review_writer;
"""
(Path("init") / "postgres.sql").write_text(postgres)
(Path("init") / "mysql.sql").write_text(schema + insert + """
REVOKE ALL PRIVILEGES, GRANT OPTION FROM 'fixture'@'%';
GRANT SELECT ON lingxi_qa.orders TO 'fixture'@'%';
""")
mongo_rows = []
for row in rows:
    item = dict(zip(columns, row))
    item["_id"] = item["id"]
    item["big"] = {"$numberLong": str(item["big"])}
    item["total"] = {"$numberDecimal": item["total"]}
    item["placed"] = {"$date": item["placed"].replace(" ", "T") + "Z"}
    mongo_rows.append(item)
Path("init/mongo.js").write_text(f"""
db = db.getSiblingDB('lingxi_qa');
db.orders.insertMany(EJSON.deserialize({json.dumps(mongo_rows)}, {{relaxed:false}}));
db.createUser({{user:'fixture',pwd:'{mongo_reader}',roles:[{{role:'read',db:'lingxi_qa'}}]}});
""")
Path("init/redis.conf").write_text(f"""
port 0
tls-port 6379
tls-cert-file /tls/server.pem
tls-key-file /tls/server.key
tls-ca-cert-file /tls/ca.pem
tls-auth-clients no
protected-mode yes
bind 0.0.0.0
user default off
user qa_seed on >{redis_admin} ~* &* +@all
user fixture on >{redis_reader} ~orders:* resetchannels +@read +ping +info +select +client +scan +type
""".lstrip())
with Path("init/redis.resp").open("wb") as pipe:
    def command(*args):
        values = [str(v).encode() for v in args]
        pipe.write(f"*{len(values)}\r\n".encode())
        for value in values:
            pipe.write(f"${len(value)}\r\n".encode() + value + b"\r\n")
    command("AUTH", "qa_seed", redis_admin)
    for row in rows:
        item = dict(zip(columns, row))
        item["big"] = str(item["big"])
        command("SET", f"orders:{row[0]}", json.dumps(item, separators=(",", ":")))
with Path("objects/orders.csv").open("w", newline="") as file:
    writer = csv.writer(file)
    writer.writerow(columns)
    writer.writerows(rows)
Path("objects/orders.json").write_text(json.dumps([dict(zip(columns, row)) for row in rows]))
Path("config.json").write_text(json.dumps({
    "host": host, "privateHost": os.environ["private_ip"], "ca": Path("tls/ca.pem").read_text(),
    "postgres": {"user": "fixture", "secret": pg_reader, "writerUser": "review_writer", "writerSecret": pg_writer},
    "mysql": {"user": "fixture", "secret": my_reader},
    "mongodb": {"uri": f"mongodb://fixture:{mongo_reader}@{host}:27017/lingxi_qa?authSource=lingxi_qa&tls=true"},
    "redis": {"url": f"rediss://fixture:{redis_reader}@{host}:6379"},
}))
PY
cat tls/server.pem tls/server.key > tls/mongo.pem
chmod 0644 tls/{ca.pem,server.pem,server.key,mongo.pem} init/{postgres.sql,mysql.sql,mongo.js,redis.conf} objects/*

fi

start() {
  local name="$1"
  shift
  if ! docker container inspect "$name" >/dev/null 2>&1; then
    docker run -d --name "$name" --restart unless-stopped "$@"
  else
    docker start "$name" >/dev/null
  fi
}

start fixture-postgres -p 5432:5432 --env-file postgres.env \
  -v "$root/tls:/tls:ro" -v "$root/init/postgres.sql:/docker-entrypoint-initdb.d/seed.sql:ro" postgres:16-bookworm \
  -c ssl=on -c ssl_cert_file=/tls/server.pem -c ssl_key_file=/tls/postgres.key -c ssl_ca_file=/tls/ca.pem
start fixture-mysql -p 3306:3306 --env-file mysql.env \
  -v "$root/tls:/tls:ro" -v "$root/init/mysql.sql:/docker-entrypoint-initdb.d/seed.sql:ro" mysql:8.4 \
  --require_secure_transport=ON --ssl-ca=/tls/ca.pem --ssl-cert=/tls/server.pem --ssl-key=/tls/server.key
start fixture-mongo -p 27017:27017 --env-file mongo.env \
  -v "$root/tls:/tls:ro" -v "$root/init/mongo.js:/docker-entrypoint-initdb.d/seed.js:ro" mongo:7.0 \
  --tlsMode requireTLS --tlsCertificateKeyFile /tls/mongo.pem --tlsCAFile /tls/ca.pem --tlsAllowConnectionsWithoutCertificates
start fixture-redis -p 6379:6379 \
  -v "$root/tls:/tls:ro" -v "$root/init/redis.conf:/config/redis.conf:ro" redis:7.4-bookworm redis-server /config/redis.conf
for i in {1..60}; do
  if docker exec fixture-redis redis-cli --tls --cacert /tls/ca.pem ping | grep -q NOAUTH; then break; fi
  sleep 2
done
docker exec -i fixture-redis redis-cli --tls --cacert /tls/ca.pem --pipe < init/redis.resp
docker inspect -f '{{.Name}} {{.Image}}' fixture-postgres fixture-mysql fixture-mongo fixture-redis > images.txt
touch ready
