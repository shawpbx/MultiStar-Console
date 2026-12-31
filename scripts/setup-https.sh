#!/usr/bin/env bash
# Configures Nginx HTTPS (port 443 + HTTP port 80 redirect) for MultiStarConsole
# and generates a local SAN TLS certificate if one is not already installed.
set -euo pipefail

INSTALL_DIR="${1:-/opt/multistarconsole}"
TLS_DIR="/etc/mmdvmhost/tls"
CERT_FILE="${TLS_DIR}/multistarconsole.crt"
KEY_FILE="${TLS_DIR}/multistarconsole.key"
NGINX_SRC="${INSTALL_DIR}/systemd/multistarconsole-nginx.conf"
NGINX_AVAIL="/etc/nginx/sites-available/multistarconsole"
NGINX_ENABLED="/etc/nginx/sites-enabled/multistarconsole"

if ! command -v nginx >/dev/null 2>&1 || ! command -v openssl >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends nginx openssl
fi

# Allow nginx (www-data) to connect to /run/multistarconsole/web.sock (owned by multistarconsole:mmdvm)
if id -u www-data >/dev/null 2>&1 && getent group mmdvm >/dev/null 2>&1; then
  usermod -aG mmdvm www-data 2>/dev/null || true
fi

install -d -m 0750 -o root -g root "${TLS_DIR}"

if [[ ! -s "${CERT_FILE}" || ! -s "${KEY_FILE}" ]]; then
  HOST_SHORT="$(hostname -s 2>/dev/null || echo multistar)"
  HOST_FQDN="$(hostname -f 2>/dev/null || echo "${HOST_SHORT}.local")"
  SAN_ENTRIES="DNS:localhost,DNS:${HOST_SHORT},DNS:${HOST_SHORT}.local,IP:127.0.0.1,IP:10.42.0.1,IP:10.42.1.1"
  if [[ -n "${HOST_FQDN}" && "${HOST_FQDN}" != "${HOST_SHORT}" && "${HOST_FQDN}" != "${HOST_SHORT}.local" ]]; then
    SAN_ENTRIES="${SAN_ENTRIES},DNS:${HOST_FQDN}"
  fi
  for ip in $(hostname -I 2>/dev/null || true); do
    if [[ "${ip}" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then
      if [[ ",${SAN_ENTRIES}," != *",IP:${ip},"* ]]; then
        SAN_ENTRIES="${SAN_ENTRIES},IP:${ip}"
      fi
    fi
  done

  OPENSSL_CNF="$(mktemp)"
  cat > "${OPENSSL_CNF}" <<EOF
[req]
default_bits = 2048
prompt = no
default_md = sha256
x509_extensions = v3_req
distinguished_name = dn

[dn]
CN = ${HOST_SHORT}.local
O = MultiStarConsole

[v3_req]
subjectAltName = ${SAN_ENTRIES}
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
EOF

  openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
    -keyout "${KEY_FILE}" \
    -out "${CERT_FILE}" \
    -config "${OPENSSL_CNF}" >/dev/null 2>&1
  rm -f "${OPENSSL_CNF}"
  chmod 0600 "${KEY_FILE}"
  chmod 0644 "${CERT_FILE}"
  chown root:root "${KEY_FILE}" "${CERT_FILE}"
fi

if [[ -f "${NGINX_SRC}" ]]; then
  install -m 0644 -o root -g root "${NGINX_SRC}" "${NGINX_AVAIL}"
  ln -sfn "${NGINX_AVAIL}" "${NGINX_ENABLED}"
  rm -f /etc/nginx/sites-enabled/default
  if nginx -t >/dev/null 2>&1; then
    systemctl enable nginx.service >/dev/null 2>&1 || true
    systemctl reload-or-restart nginx.service >/dev/null 2>&1 || true
  fi
fi
