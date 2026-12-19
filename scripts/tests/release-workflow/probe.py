#!/usr/bin/env python3
"""Cloud Run Job probe. Validates TLS and availability without test credentials."""

import argparse
import json
import socket
import ssl
import struct
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def receive(client, count):
    data = bytearray()
    while len(data) < count:
        chunk = client.recv(count - len(data))
        if not chunk:
            raise OSError("Server closed the connection")
        data.extend(chunk)
    return data


def negotiate_mysql(client):
    header = receive(client, 4)
    hello = receive(client, int.from_bytes(header[:3], "little"))
    if not hello or hello[0] != 10:
        raise OSError("MySQL protocol greeting unavailable")
    flags = (1 << 9) | (1 << 11) | (1 << 15)       # protocol 4.1, TLS and secure connection
    client.sendall(b"\x20\x00\x00\x01" + struct.pack("<IIB23x", flags, 1 << 20, 45))


def verify(host, port, ca, provider):
    with socket.create_connection((host, port), timeout=8) as client:
        if provider == "postgres":
            client.sendall(struct.pack("!II", 8, 80877103))
            if receive(client, 1) != b"S":
                raise OSError("PostgreSQL did not accept TLS")
        elif provider == "mysql":
            negotiate_mysql(client)
        with ca.wrap_socket(client, server_hostname=host) as tls:
            return {"provider": provider, "port": port, "tls": tls.version()}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", required=True)
    parser.add_argument("--ca", type=Path, required=True)
    parser.add_argument("--bucket", required=True)
    args = parser.parse_args()
    context = ssl.create_default_context(cafile=args.ca)
    results = [verify(args.host, port, context, provider) for provider, port in
               [("postgres", 5432), ("mysql", 3306), ("mongodb", 27017), ("redis", 6379)]]
    try:
        with urlopen(Request("https://storage.googleapis.com/" + args.bucket, method="HEAD"), timeout=8):
            raise OSError("The fixture object bucket allowed an unauthenticated read")
    except HTTPError as exc:
        if exc.code not in (401, 403):
            raise
    results.append({"provider": "objects", "unauthenticated": "denied"})
    print(json.dumps(results))


if __name__ == "__main__":
    main()
