# Bun compiler notices

`c6da4a4d3010e5553438c60f6bd76d981976867c/LICENSE.md` is the byte-identical notice for Bun 1.4.3, from the pinned compiler revision:
https://github.com/oven-sh/bun/blob/c6da4a4d3010e5553438c60f6bd76d981976867c/LICENSE.md

- Git blob: `34e645fa30fc8c8893c1bf45b7bf924d43ad4dac`
- SHA-256: `056696884250b0d682365260cf1487a6501b1665a343ec60e23a1e647043c572`
- Length: 5,807 bytes.

The official `bun-v1.4.3` tag resolves to the same commit, and its notice bytes match. `scripts/mod-bun.mjs` validates the snapshot before staging and checks the pinned hash again when verifying the staged package. When upgrading Bun, obtain the notice from the new full commit, compare it to the official release, update the snapshot metadata and binary pin together, and run `test/mod-bun.test.mjs`. Do not edit or normalize the upstream notice.
