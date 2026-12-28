#!/usr/bin/env bash
set -Eeuo pipefail

usage() {
  printf 'Usage: %s [--storage tmpfs|volume]\n' "${0##*/}" >&2
}

storage=volume
if [ "$#" -eq 1 ] && { [ "$1" = "--help" ] || [ "$1" = "-h" ]; }; then
  usage
  exit 0
elif [ "$#" -eq 2 ] && [ "$1" = "--storage" ]; then
  storage=$2
elif [ "$#" -ne 0 ]; then
  usage
  exit 2
fi
if [ "$storage" != "volume" ] && [ "$storage" != "tmpfs" ]; then
  usage
  exit 2
fi
if [ "$(uname -s)" != "Linux" ]; then
  printf 'This compatibility probe requires Linux.\n' >&2
  exit 2
fi
for required_command in docker python3 openssl; do
  if ! command -v "$required_command" >/dev/null 2>&1; then
    printf 'Required command is unavailable: %s\n' "$required_command" >&2
    exit 2
  fi
done

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
tsx="$repo_root/node_modules/.bin/tsx"
if [ ! -x "$tsx" ]; then
  printf 'Local tsx executable is unavailable; run this from an installed checkout.\n' >&2
  exit 2
fi
host_gid=$(id -g)
verified_gid=$(
  cd -- "$repo_root"
  "$tsx" --eval \
    'import { readFileSync } from "node:fs"; import { enumerateConfiguredHostIdentityGroups, verifyPrivatePrimaryGroupId } from "./scripts/postgres-test-provisioner.ts"; const gid = verifyPrivatePrimaryGroupId({ uid: process.getuid(), gid: process.getgid(), effectiveGid: process.getegid() }, () => enumerateConfiguredHostIdentityGroups(readFileSync("/etc/nsswitch.conf", "utf8"))); process.stdout.write(String(gid));'
)
if [[ ! "$verified_gid" =~ ^[0-9]+$ ]] || [ "$verified_gid" != "$host_gid" ]; then
  printf 'Private primary group verification failed.\n' >&2
  exit 2
fi
readonly gid="$verified_gid"

readonly image='docker.io/library/postgres@sha256:e7213419f07ddec4185ba84d357ab644cf19c52e7ef95ac59ff37cb6c8e1c763'
readonly probe_id="tcc-compat-$(openssl rand -hex 12)"
readonly container_name="$probe_id"
readonly volume_name="${probe_id}-data"
temp_dir=''
container_owned=0
volume_owned=0

cleanup() {
  local status=$?
  trap - EXIT
  if [ "$container_owned" -eq 1 ]; then
    local label
    label=$(docker inspect --format '{{ index .Config.Labels "com.cyberconnect.postgres-compat-probe.id" }}' "$container_name" 2>/dev/null || true)
    if [ "$label" = "$probe_id" ]; then
      docker rm -f "$container_name" >/dev/null 2>&1 || status=1
    fi
  fi
  if [ "$volume_owned" -eq 1 ]; then
    local label
    label=$(docker volume inspect --format '{{ index .Labels "com.cyberconnect.postgres-compat-probe.id" }}' "$volume_name" 2>/dev/null || true)
    if [ "$label" = "$probe_id" ]; then
      docker volume rm "$volume_name" >/dev/null 2>&1 || status=1
    fi
  fi
  if [ -n "$temp_dir" ] && [ -d "$temp_dir" ]; then
    rm -rf -- "$temp_dir" || status=1
  fi
  exit "$status"
}
trap cleanup EXIT

if docker container inspect "$container_name" >/dev/null 2>&1; then
  printf 'Generated container name already exists; refusing to touch it.\n' >&2
  exit 2
fi
if [ "$storage" = volume ] && docker volume inspect "$volume_name" >/dev/null 2>&1; then
  printf 'Generated volume name already exists; refusing to touch it.\n' >&2
  exit 2
fi

docker image inspect "$image" | python3 -c '
import json, sys
img, = json.load(sys.stdin)
full = sys.argv[1]
refs = img.get("RepoDigests")
if (img.get("Os"), img.get("Architecture")) != ("linux", "amd64"):
    raise SystemExit("Wrong image platform")
if not isinstance(refs,list) or not any(r in (full,full[len("docker.io/library/"):]) for r in refs):
    raise SystemExit("Wrong image digest")
' "$image" || exit 2

temp_dir=$(mktemp -d "${TMPDIR:-/tmp}/${probe_id}.XXXXXXXX")
case "$temp_dir" in
  *,*)
    printf 'Temporary path contains a character unsafe for Docker mount parsing.\n' >&2
    exit 2
    ;;
esac
chmod 0710 "$temp_dir"
umask 077
dummy_password=$(openssl rand -hex 32)
printf '%s' "$dummy_password" > "$temp_dir/bootstrap-password"
printf 'SELECT 1;\n' > "$temp_dir/bootstrap.sql"
unset dummy_password
chmod 0440 "$temp_dir/bootstrap-password"
chmod 0440 "$temp_dir/bootstrap.sql"

wrapper=$(
  cd -- "$repo_root"
  PROBE_SECRET_GID="$gid" "$tsx" --eval \
    'import { createBootstrapEntrypointCommand } from "./scripts/postgres-test-provisioner.ts"; process.stdout.write(createBootstrapEntrypointCommand(Number(process.env.PROBE_SECRET_GID)));' \
)
if [ -z "$wrapper" ]; then
  printf 'Could not generate the production bootstrap wrapper.\n' >&2
  exit 2
fi

if [ "$storage" = volume ]; then
  docker volume create \
    --label "com.cyberconnect.postgres-compat-probe.id=$probe_id" \
    "$volume_name" >/dev/null
  volume_owned=1
  database_mount=(--mount "type=volume,source=$volume_name,target=/var/lib/postgresql,volume-nocopy")
else
  database_mount=(--tmpfs "/var/lib/postgresql:rw,noexec,nosuid,nodev,size=1073741824,mode=0755")
fi

docker run --detach \
  --pull never \
  --platform linux/amd64 \
  --name "$container_name" \
  --network none \
  --restart no \
  --read-only \
  --tmpfs "/tmp:rw,noexec,nosuid,nodev,size=67108864,mode=1777" \
  --tmpfs "/var/run/postgresql:rw,noexec,nosuid,nodev,size=67108864,mode=0770" \
  --shm-size 64m \
  "${database_mount[@]}" \
  --mount "type=bind,source=$temp_dir,target=/run/secrets/postgres,readonly" \
  --env POSTGRES_PASSWORD_FILE=/run/secrets/postgres/bootstrap-password \
  --env POSTGRES_DB=postgres \
  --env 'POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 --auth-local=trust' \
  --env PGDATA=/var/lib/postgresql/18/docker \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --pids-limit 128 \
  --memory 2g \
  --cpus 2 \
  --group-add "$gid" \
  --cap-add CHOWN \
  --cap-add SETGID \
  --cap-add SETUID \
  --label "com.cyberconnect.postgres-compat-probe.id=$probe_id" \
  --entrypoint /bin/bash \
  "$image" \
  -ec "$wrapper" >/dev/null || {
    container_owned=1
    printf 'Probe container failed to start; diagnostics are withheld to protect credentials.\n' >&2
    exit 1
  }
container_owned=1

inspection=$(docker inspect "$container_name" 2>/dev/null) || {
  printf 'Could not inspect the probe container.\n' >&2
  exit 1
}
printf '%s' "$inspection" | python3 -c '
import json, sys
obj = json.load(sys.stdin)[0]
host = obj["HostConfig"]
expected_image = sys.argv[1]
expected_gid = sys.argv[2]
storage = sys.argv[3]
probe_id = sys.argv[4]
secret_source = sys.argv[5]
volume_name = sys.argv[6]
expected_wrapper = sys.argv[7]
caps = host.get("CapAdd")
allowed = {"CHOWN", "SETGID", "SETUID"}
normalized = []
for cap in caps or []:
    if cap.startswith("CAP_"):
        cap = cap[4:]
    if cap not in allowed:
        raise SystemExit("unexpected bootstrap capability configuration")
    normalized.append(cap)
if len(normalized) != 3 or set(normalized) != allowed:
    raise SystemExit("unexpected bootstrap capability configuration")
if (obj["Config"].get("Image") != expected_image
        or obj["Config"].get("Labels") != {
            "com.cyberconnect.postgres-compat-probe.id": probe_id
        }
        or obj["Config"].get("Entrypoint") != ["/bin/bash"]
        or obj["Config"].get("Cmd") != ["-ec", expected_wrapper]
        or host.get("CapDrop") != ["ALL"]
        or host.get("Privileged") is not False
        or host.get("ReadonlyRootfs") is not True
        or host.get("NetworkMode") != "none"
        or host.get("PidMode") not in (None, "", "private")
        or host.get("IpcMode") not in (None, "", "private")
        or host.get("UTSMode") not in (None, "", "private")
        or host.get("SecurityOpt") != ["no-new-privileges:true"]
        or host.get("GroupAdd") != [expected_gid]
        or host.get("PidsLimit") != 128
        or host.get("Memory") != 2147483648
        or host.get("NanoCpus") != 2000000000
        or host.get("ShmSize") != 67108864
        or host.get("PortBindings") not in (None, {})
        or host.get("Devices") not in (None, [])
        or host.get("DeviceRequests") not in (None, [])
        or host.get("DeviceCgroupRules") not in (None, [])):
    raise SystemExit("probe container security configuration attestation failed")
mounts = obj.get("Mounts", [])
destinations = {m.get("Destination") for m in mounts}
expected = {"/run/secrets/postgres"}
if storage == "volume":
    expected.add("/var/lib/postgresql")
if destinations != expected or len(mounts) != len(expected):
    raise SystemExit("Unexpected mounts")
secret = [m for m in mounts if m.get("Destination") == "/run/secrets/postgres"]
if (len(secret) != 1 or secret[0].get("Type") != "bind" or secret[0].get("RW") is not False
        or secret[0].get("Source") != secret_source):
    raise SystemExit("probe secret mount is not read-only")
tmpfs = host.get("Tmpfs", {})
expected_tmpfs = {
    "/tmp": "rw,noexec,nosuid,nodev,size=67108864,mode=1777",
    "/var/run/postgresql": "rw,noexec,nosuid,nodev,size=67108864,mode=0770",
}
if storage == "volume":
    data = [m for m in mounts if m.get("Destination") == "/var/lib/postgresql"]
    if (len(data) != 1 or data[0].get("Type") != "volume"
            or data[0].get("Name") != volume_name
            or data[0].get("RW") is not True
            or not data[0].get("Driver") == "local"):
        raise SystemExit("probe volume attachment attestation failed")
    host_mounts = host.get("Mounts", [])
    data_config = [m for m in host_mounts if m.get("Target") == "/var/lib/postgresql"]
    if (len(data_config) != 1
            or data_config[0].get("VolumeOptions", {}).get("NoCopy") is not True):
        raise SystemExit("probe volume-nocopy configuration attestation failed")
else:
    expected_tmpfs["/var/lib/postgresql"] = "rw,noexec,nosuid,nodev,size=1073741824,mode=0755"
if tmpfs != expected_tmpfs:
    raise SystemExit("probe tmpfs configuration attestation failed")
' "$image" "$gid" "$storage" "$probe_id" "$temp_dir" "$volume_name" "$wrapper" || exit 1
capabilities=$(docker inspect --format '{{json .HostConfig.CapAdd}}' "$container_name")
none_network_inspection=$(docker network inspect --format '{{json .}}' none) || {
  printf 'Could not inspect Docker built-in none-network identity.\n' >&2
  exit 1
}
running_inspection=$(docker inspect --format '{{json .}}' "$container_name" 2>/dev/null) || {
  printf 'Could not read the running bootstrap inspection.\n' >&2
  exit 1
}
printf '%s\n%s\n' "$running_inspection" "$none_network_inspection" | (
  cd -- "$repo_root"
  "$tsx" --eval '
    import { readFileSync } from "node:fs";
    import {
      verifyBootstrapNoneNetworkAttachment,
      verifyBootstrapNoneNetworkInspection,
    } from "./scripts/postgres-test-provisioner.ts";
    const [containerJson, networkJson] = readFileSync(0, "utf8").trim().split("\n");
    const container = JSON.parse(containerJson);
    const network = JSON.parse(networkJson);
    const ports = container.NetworkSettings?.Ports;
    if (
      container.HostConfig?.NetworkMode !== "none" ||
      !verifyBootstrapNoneNetworkAttachment(container.NetworkSettings?.Networks, true) ||
      Object.values(ports ?? {}).some((bindings) => bindings !== null && bindings.length > 0) ||
      Object.values(container.HostConfig?.PortBindings ?? {}).some((bindings) => bindings !== null && bindings.length > 0)
    ) {
      process.stderr.write("Running none-network attestation failed.\n");
      process.exit(1);
    }
    try {
      verifyBootstrapNoneNetworkInspection(container, network);
    } catch {
      process.stderr.write("Built-in none-network identity attestation failed.\n");
      process.exit(1);
    }
  ' || exit 1
) || exit 1
printf 'Verified Docker bootstrap capability report: %s\n' "$capabilities"

ready=0
for _ in $(seq 1 180); do
  running=$(docker inspect --format '{{.State.Running}}' "$container_name" 2>/dev/null || true)
  if [ "$running" != true ]; then
    break
  fi
  if docker exec --user postgres "$container_name" pg_isready -h 127.0.0.1 -U postgres -d postgres >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  printf 'PostgreSQL initialization/readiness verification failed; logs are withheld.\n' >&2
  exit 1
fi

postgres_uid=$(docker exec "$container_name" id -u postgres)
[ "$(docker exec --user postgres "$container_name" cat /proc/1/comm)" = postgres ] || exit 1
effective_uid=$(docker exec --user postgres "$container_name" awk '/^Uid:/ {print $3}' /proc/1/status)
postgres_gid=$(docker exec "$container_name" id -g postgres)
[ "$effective_uid" = "$postgres_uid" ] || {
  printf 'Effective postgres identity verification failed.\n' >&2
  exit 1
}
for directory in /var/lib/postgresql /var/lib/postgresql/18 /var/lib/postgresql/18/docker; do
  docker exec "$container_name" gosu postgres test -x "$directory" || {
    printf 'PostgreSQL directory traversal verification failed.\n' >&2
    exit 1
  }
done

password_metadata=$(docker exec "$container_name" stat -c '%u:%g:%a' /run/postgresql/.bootstrap-password)
sql_metadata=$(docker exec "$container_name" stat -c '%u:%g:%a' /run/postgresql/.bootstrap.sql)
[ "$password_metadata" = "$postgres_uid:$gid:440" ] || {
  printf 'Staged password ownership or mode verification failed.\n' >&2
  exit 1
}
[ "$sql_metadata" = "$postgres_uid:$postgres_gid:400" ] || {
  printf 'Staged SQL ownership or mode verification failed.\n' >&2
  exit 1
}
pgdata_metadata=$(docker exec "$container_name" stat -c '%u:%a' /var/lib/postgresql/18/docker)
[ "$pgdata_metadata" = "$postgres_uid:700" ] || {
  printf 'PGDATA ownership or mode verification failed.\n' >&2
  exit 1
}
result=$(docker exec --user postgres "$container_name" psql -X -qAt -U postgres -d postgres -v ON_ERROR_STOP=1 -f /run/postgresql/.bootstrap.sql)
[ "$result" = 1 ] || exit 1

printf 'PostgreSQL bootstrap compatibility probe passed (%s storage).\n' "$storage"
