# google-flow-mcp (flow-consistency)

MCP server (stdio) that adds a consistency layer on top of Google Flow for long videos: cast/character registry, anchors, keyframes, identity QA, clip generation and ffmpeg assembly. It drives the Flow web UI with its own clean-room driver (`playwright-core` over CDP).

**Warning:** the driver automates the Flow UI, not an official API. Selectors live in `src/driver/selectors.ts` and can break when Flow changes its interface. Generation spends real credits; use the budget guards (`FLOW_MAX_CREDITS`, `max_credits`).

## The trick: dedicated Chrome with remote debugging
The driver attaches to a dedicated Chrome (profile `.flow-profile/`, remote debugging on `127.0.0.1:9333`) that you log into Flow **manually**. The tool never types passwords. Keep the profile out of synced folders (OneDrive/Dropbox/Drive) or set `FLOW_PROFILE_DIR`.

## Setup (order matters)
1. Requirements: Node >= 22, ffmpeg/ffprobe on PATH (or `FFMPEG_PATH` / `FFPROBE_PATH`), Chrome (`CHROME_PATH` if not auto-detected).
2. `npm install && npm run build`
3. `npm run login`: opens the dedicated Chrome on Flow; log in manually and leave the window open.
4. Register the MCP server (see `.mcp.json.example`) with absolute paths; restart the client session, since MCP tools load only at startup.
5. `npm test` (builds, then runs the node test suite).

## Environment variables
`FLOW_PROJECT_URL` (open a specific Flow project), `FLOW_URL`, `FLOW_CDP_PORT` (9333), `CHROME_PATH`, `FLOW_PROFILE_DIR`, `FLOW_STATE_DIR`, `FLOW_PROJECTS_DIR`, `FLOW_REVIEW_DIR`, `FLOW_MAX_CREDITS`, `FLOW_MAX_REFS`, `FLOW_FORCE_EN=1`, `FLOW_SKIP_FRAME_REVIEW` (do not use in normal runs). Details in `docs/FLOW_DRIVER_NOTES.md`.

## Rules enforced by the tools
- **Character identity:** a registered character is rendered exactly as registered, never generic. Lint blocks silhouette / from-behind / hidden-face / unnamed "a man" prompts unless the beat explicitly opts out.
- **Review gate:** every keyframe needs a recorded `pass` review (for its current sha256) before upload, and clips need identity-checked first/last frames before credits are spent.

## Docs
- `PLAYBOOK.md`: step-by-step workflow (cast, anchors, plan, keyframes, clips, QA, assembly).
- `SPEC.md`: design spec.
- `docs/FLOW_DRIVER_NOTES.md`: non-obvious driver/UI gotchas.

Projects, media and the Chrome profile are local data and are git-ignored.
