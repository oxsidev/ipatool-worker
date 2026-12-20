# SAP signing: provenance and license

`worker/src/sap/` implements Apple's SAP request signing used by the App Store
login path (`X-Apple-ActionSignature`). No Apple binary, private framework or
executable is included; only reimplemented algorithm code and fixed tables.

Chain of origin:

1. [ApplePackage](https://github.com/Lakr233/ApplePackage) (revision `773583a`)
2. [AssppWeb](https://github.com/Lakr233/AssppWeb) `frontend/src/apple/sap/`
   (revision `485be0b`), a browser-side TypeScript implementation
3. ipatool Docker edition (ruanrrn/ipatool) `server/src/sap/`, a Rust port
4. this repository, a TypeScript/Worker port of (3)

Files:

| Path | Origin |
| --- | --- |
| `worker/src/sap/*.ts` | TypeScript port of `server/src/sap/*.rs` |
| `worker/src/sap/tables-data.ts` | `server/src/sap/tables.json`, packed by `scripts/build-sap-tables.py` |
| `worker/tests/sap-handshake.json` | `server/src/sap/testdata/sap-handshake.json`, unchanged |

## Test data

`sap-handshake.json` is synthetic. The certificate in it is a self-signed
"Synthetic SAP Compatibility Test" certificate and the vectors use a synthetic
reply labelled `SYNTHETIC TEST SESSION ONLY!`. It contains no Apple
certificate, no real account and no captured production session, so the vectors
prove the port matches the reference implementation — they do not prove a real
Apple login succeeds.

## License

Ported code and data are used under the MIT license:

```
MIT License

Copyright (c) 2025 Lakr233 with his friends

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
