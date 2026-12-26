# Third-Party Notices

KingsCode is an independent project. It is not affiliated with, endorsed by, sponsored by, or maintained by T3 Tools, Inc.

Portions of KingsCode are derived from T3 Code, MIT-licensed, Copyright (c) 2026 T3 Tools Inc. The copyright and permission notice is in [LICENSE](./LICENSE).

Other bundled third-party code keeps its own license next to it, for example:

- `apps/web/src/terminal/ghostty/fonts/LICENSE` (MIT, Ryan L McIntyre)
- `native/libghostty-vt/LICENSE` (MIT, Mitchell Hashimoto and Ghostty contributors), the pinned upstream key-event header that the vendored terminal WebAssembly is checked against
- `apps/web/src/components/files/office/LICENSE.opencode` (MIT, opencode)

## Excluded assets

Assets without an open-source license are not included in this repository:

- Apple device models used for the optional 3D device frame (`apps/web/src/components/device/models/*.glb`). Without them the app shows no device frame.
- The upstream patch for the proprietary `@cursor/sdk` package.
