#!/usr/bin/env python3
"""Regenerate the SAP algorithm table asset from ipatool's tables.json.

Usage:
    python3 scripts/build-sap-tables.py /path/to/ipatool-docker/server/src/sap/tables.json

The source file comes from the ipatool Docker edition (ruanrrn/ipatool), which
ports the AssppWeb / ApplePackage implementation (MIT, Copyright (c) 2025
Lakr233 with his friends). The generated data file keeps that attribution in its
header; see LICENSE-SAP.md.

Writes the table module used by the Worker signer:
    worker/src/sap/tables-data.ts

Only the Worker signs Apple requests, so there is exactly one copy; the browser
never loads the tables.

The payload is: for each field in FIELD_ORDER, a 4-byte little-endian length
followed by the raw bytes, then gzip (level 9) and base64. Keeping it
compressed matters: the raw tables are 147 KB and the Worker bundle would
otherwise carry an incompressible ~185 KB base64 blob.
"""

import base64
import gzip
import hashlib
import json
import struct
import sys

FIELD_ORDER = [
    # (output name, source key, slice length or None)
    ('bytes', 'byte-tables', 256 * 200),
    ('words', 'word-tables', 1024 * 72),
    ('masks', 'carry-masks', None),
    ('f2', 'f2-tables', None),
    ('ivWhiten', 'IV_WHITEN', None),
    ('f1Whiten', 'F1_WHITEN', None),
    ('f1Rc', 'F1_RC', None),
    ('f1Template', 'F1_TEMPLATE', None),
    ('initializeWhiten', 'INITIALIZE_WHITEN', None),
    ('exchangeWhiten', 'EXCHANGE_WHITEN', None),
    ('f1G', 'F1_G', None),
    ('padRows', 'padRows', None),
    ('padColumns', 'padColumns', None),
]

HEADER = '''// Fixed lookup tables and permutations of the SAP request-signing algorithm.
//
// Provenance: ported from AssppWeb (frontend/src/apple/sap/, revision 485be0b),
// which ports ApplePackage (revision 773583a), via the ipatool Docker edition's
// Rust port in server/src/sap/tables.json. MIT licensed, see LICENSE-SAP.md.
//
// The payload is the concatenation of the four binary table blobs plus the
// fixed permutations, gzip-compressed and base64-encoded. Regenerate with
// scripts/build-sap-tables.py.

export const SAP_TABLES_GZIP_BASE64 =
'''

TARGET = 'worker/src/sap/tables-data.ts'


def resource_bytes(raw, key):
    value = raw[key]
    if isinstance(value, dict):
        blob = base64.b64decode(value['base64'])
        if len(blob) != value['size']:
            raise SystemExit(f'{key}: size mismatch')
        if hashlib.sha256(blob).hexdigest() != value['sha256']:
            raise SystemExit(f'{key}: sha256 mismatch')
        return blob
    flat = []
    for item in value:
        if isinstance(item, list):
            flat.extend(item)
        else:
            flat.append(item)
    return bytes(flat)


def main(argv):
    if len(argv) != 2:
        raise SystemExit(__doc__)
    raw = json.load(open(argv[1]))
    payload = b''
    for name, key, limit in FIELD_ORDER:
        data = resource_bytes(raw, key)
        if limit is not None:
            if len(data) < limit:
                raise SystemExit(f'{key}: source blob is shorter than {limit} bytes')
            data = data[0:limit]
        payload += struct.pack('<I', len(data)) + data
    compressed = gzip.compress(payload, 9)
    encoded = base64.b64encode(compressed).decode('ascii')
    lines = [encoded[i:i + 120] for i in range(0, len(encoded), 120)]
    body = ' +\n  '.join("'" + line + "'" for line in lines)
    text = HEADER + '  ' + body + '\n'
    with open(TARGET, 'w', encoding='utf-8') as handle:
        handle.write(text)
    print(
        f'raw {len(payload)} bytes -> gzip {len(compressed)} bytes '
        f'-> base64 {len(encoded)} chars (sha256 {hashlib.sha256(payload).hexdigest()})'
    )


if __name__ == '__main__':
    main(sys.argv)
