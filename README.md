# Claude Terminal

Cyberpunk-themed Web UI for driving Claude Code through a browser — complete with xterm.js terminal emulation, file upload, and an anime character mascot.

## Requirements

- **Node.js 18+**
- **Claude Code CLI** installed globally (`npm i -g @anthropic-ai/claude-code`)
- Valid **`ANTHROPIC_BASE_URL`** and **`ANTHROPIC_AUTH_TOKEN`** (or `ANTHROPIC_API_KEY`) set as environment variables
- A `character.png` (transparent PNG) placed in the project root for the mascot

## Install

```bash
git clone <this-repo> && cd clui
npm install
```

Place your character PNG at `./character.png` (optional — the UI still works without it).

## Usage

```bash
npm start              # use current directory as Claude's working directory
npm start /path/to/dir # use a specific directory
```

Open **http://localhost:3001** in your browser.

- Type in the bottom input box, press Enter to send, Shift+Enter for newline
- Click 📎 or drag files to upload them
- The first connection spawns a Claude session inside a PTY; all subsequent connections share it

## Project structure

```
clui/
├── server.js           # Express + WebSocket + node-pty backend
├── public/
│   └── index.html      # Single-page frontend (xterm.js terminal + UI)
├── uploads/            # Uploaded files (created at runtime)
├── character.png       # Mascot image (transparent PNG, user-provided)
├── package.json
└── README.md
```

## Screenshot

![screenshot](./screenshot.png)
