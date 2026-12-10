#!/bin/sh
# Self-signed certificate for LAN use. Phones only expose Web Crypto (needed for E2EE) on HTTPS.
# usage: scripts/gen-cert.sh 192.168.1.20      (your laptop's LAN IP)
set -e
IP="${1:?usage: gen-cert.sh <laptop-lan-ip>}"
mkdir -p certs
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -keyout certs/key.pem -out certs/cert.pem \
  -subj "/CN=$IP" -addext "subjectAltName=IP:$IP,DNS:localhost,IP:127.0.0.1"
echo "Run: TLS_CERT=certs/cert.pem TLS_KEY=certs/key.pem npm start   (accept the browser warning once on each phone)"
