const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const pty = require('@lydell/node-pty');
const multer = require('multer');
const { execSync, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const PORT = 3001;
const WORK_DIR = path.resolve(process.argv[2] || process.cwd());

// Resolve claude binary path — prefer the real .exe, not the .cmd wrapper
let CLAUDE_BIN = 'claude';
const CLAUDE_ARGS = ['--dangerously-skip-permissions'];

function resolveClaudeBin() {
  try {
    const raw = execSync('where claude 2>nul', {
      encoding: 'utf8', shell: 'cmd.exe', timeout: 5000,
    }).trim();
    const lines = raw.split(/\r?\n/).filter(Boolean);
    const cmdPath = lines.find(l => /\.cmd$/i.test(l)) || lines[0];
    if (!cmdPath) return;

    const cmdContent = fs.readFileSync(cmdPath, 'utf8');
    const exeMatch = cmdContent.match(/"%dp0%\\(.+\.exe)"/);
    if (exeMatch) {
      const cmdDir = path.dirname(cmdPath);
      const exePath = path.join(cmdDir, exeMatch[1]);
      if (fs.existsSync(exePath)) {
        CLAUDE_BIN = exePath;
        return;
      }
    }
    CLAUDE_BIN = cmdPath;
  } catch { /* use default */ }
}
resolveClaudeBin();
console.log(`Claude binary: ${CLAUDE_BIN}`);

// Ensure uploads directory exists
const uploadsDir = path.join(__dirname, 'uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
// Serve character.png from project root
app.get('/character.png', (_req, res) => {
  res.sendFile(path.join(__dirname, 'character.png'));
});

// File upload — multer
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const dest = path.join(uploadsDir, file.originalname);
      if (fs.existsSync(dest)) {
        const ext = path.extname(file.originalname);
        const base = path.basename(file.originalname, ext);
        cb(null, `${base}_${Date.now()}${ext}`);
      } else {
        cb(null, file.originalname);
      }
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});
app.post('/upload', upload.array('files', 20), (req, res) => {
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No files uploaded' });
  }
  const files = req.files.map(f => ({
    originalName: f.originalname,
    path: path.resolve(f.path),
    size: f.size,
  }));
  res.json({ files });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

let ptyProcess = null;
let ptyDead = true;
const clients = new Set();

function broadcast(msg) {
  const raw = JSON.stringify(msg);
  for (const ws of clients) {
    if (ws.readyState === 1) ws.send(raw);
  }
}

// ── Chat message extraction ─────────────────
function stripAllEscapes(str) {
  // OSC sequences: ESC ] ... (BEL or ESC\)
  str = str.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '');
  // CSI sequences: ESC [ ... letter
  str = str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  // Other escape sequences
  str = str.replace(/\x1b[()][0-2]|\x1b\]0;|\x1b\\/g, '');
  return str;
}

// Box-drawing chars: lines that START with these are TUI frame content
const BOX_LEAD = /^[\s]*[╭╮╯╰─━│┃┏┓┗┛┣┫┳┻╋┌┐└┘├┤┬┴┼]/;
const PURE_BOX = /^[\s│╭╮╯╰─━┃┏┓┗┛┣┫┳┻╋┌┐└┘├┤┬┴┼╴╵╶╷╸╹╺╻╼╽╾╿]+$/;
const STATUS_RE = /\b(thinking\.{2,}|Crunched|Brewed|Cooked|bypass.permissions|shift\+tab|esc to interrupt|for shortcuts|max[·.\s]|effort)\b/i;
const TOOL_START = /^\s*\*\s+(Running|Reading|Writing|Executing|Browsing|Searching|Fetching|Calling|Using)/;
const WELCOME_RE = /\b(Welcome|Tips for getting started|What.s new|release.notes|Quick start|Getting started)\b/i;

let chatMsgActive = false;
let lineBuffer = '';
let echoSuppressUntil = 0;
let inFrameBlock = false;
let chatMsgCount = 0;
const recentHashes = [];
const MAX_HASHES = 30;

function hashStr(s) { return s.length + ':' + s.slice(0, 40); }

function processForChat(data) {
  if (Date.now() < echoSuppressUntil) { console.log('[CHAT] echo suppress skip'); return; }
  const clean = stripAllEscapes(data);
  lineBuffer += clean;
  const lines = lineBuffer.split('\n');
  lineBuffer = lines.pop();

  let delta = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      if (inFrameBlock) { inFrameBlock = false; console.log('[DROP] frame block end (empty line)'); }
      continue;
    }

    // Frame block: lines starting with box-drawing chars
    if (BOX_LEAD.test(trimmed)) {
      if (!inFrameBlock) {
        inFrameBlock = true;
        console.log('[DROP] frame block start:', trimmed.substring(0, 60));
      }
      console.log('[DROP] frame line:', trimmed.substring(0, 60));
      continue;
    }

    // If we're inside a frame, keep skipping
    if (inFrameBlock) {
      console.log('[DROP] inside frame:', trimmed.substring(0, 60));
      continue;
    }

    // Pure box line (edge case)
    if (PURE_BOX.test(trimmed)) {
      console.log('[DROP] pure box:', trimmed.substring(0, 60));
      continue;
    }

    // Welcome banner content (only at session start)
    if (chatMsgCount === 0 && WELCOME_RE.test(trimmed)) {
      console.log('[DROP] welcome:', trimmed.substring(0, 60));
      continue;
    }

    // Status line
    if (STATUS_RE.test(trimmed)) {
      console.log('[DROP] status:', trimmed.substring(0, 60));
      continue;
    }

    // Tool call block — skip the header line and enter tool-block mode
    if (TOOL_START.test(trimmed)) {
      inFrameBlock = true;
      console.log('[DROP] tool call:', trimmed.substring(0, 60));
      continue;
    }

    // Clean content — keep it
    console.log('[KEEP]', trimmed.substring(0, 80));
    if (!chatMsgActive) { chatMsgActive = true; chatMsgCount++; }
    delta += (delta ? '\n' : '') + trimmed;
  }

  if (delta) {
    const h = hashStr(delta);
    if (!recentHashes.includes(h)) {
      recentHashes.push(h);
      if (recentHashes.length > MAX_HASHES) recentHashes.shift();
      broadcast({ type: 'chat_message_delta', content: delta });
    } else {
      console.log('[CHAT] duplicate suppressed');
    }
  }
}

function endChatMessage() {
  if (chatMsgActive) {
    chatMsgActive = false;
    lineBuffer = '';
    inFrameBlock = false;
    recentHashes.length = 0;
    broadcast({ type: 'chat_message_end' });
  }
}

// Reset chat state when new session starts
function resetChatState() {
  chatMsgActive = false;
  lineBuffer = '';
  inFrameBlock = false;
  chatMsgCount = 0;
  recentHashes.length = 0;
  chatSessionId = null;
}

// ── Claude print (clean JSON output for chat) ──
let chatSessionId = null;

function getChatSessionId() {
  if (!chatSessionId) {
    chatSessionId = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
    console.log('[CHAT] new session:', chatSessionId);
  }
  return chatSessionId;
}

function sendChatText(text) {
  if (!text) return;
  broadcast({ type: 'chat_message_delta', content: text });
}

function extractTextFromAssistant(obj) {
  if (obj.type !== 'assistant' || !obj.message?.content) return '';
  return obj.message.content
    .filter(c => c.type === 'text' && c.text)
    .map(c => c.text)
    .join('');
}

function callClaudePrint(userMessage) {
  return new Promise((resolve) => {
    const sessionId = getChatSessionId();
    const args = [
      '--print',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--session-id', sessionId,
      '--include-partial-messages',
      '--verbose',
      '--permission-mode', 'bypassPermissions',
    ];

    console.log('[CHAT] print spawn:', userMessage.substring(0, 60));

    const child = spawn(CLAUDE_BIN, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    let buf = '';
    let textSent = false;

    function processLine(line) {
      let obj;
      try { obj = JSON.parse(line); } catch { return; }

      // Path 1: streaming text_delta chunks
      if (obj.type === 'stream_event' &&
          obj.event?.type === 'content_block_delta' &&
          obj.event?.delta?.type === 'text_delta' &&
          obj.event?.delta?.text) {
        sendChatText(obj.event.delta.text);
        textSent = true;
        return;
      }

      // Path 2: complete assistant text block (catch what deltas missed)
      if (obj.type === 'assistant') {
        const text = extractTextFromAssistant(obj);
        if (text && !textSent) {
          sendChatText(text);
          textSent = true;
        }
        return;
      }

      // Path 3: result fallback (last resort for tool-only turns)
      if (obj.type === 'result' && !textSent && obj.result) {
        sendChatText(obj.result);
        textSent = true;
      }
    }

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (line.trim()) processLine(line);
      }
    });

    child.on('close', (code) => {
      console.log('[CHAT] print exit:', code);
      if (buf.trim()) processLine(buf.trim());
      broadcast({ type: 'chat_message_end' });
      resolve();
    });

    child.stderr.on('data', (d) => {
      console.error('[CHAT] stderr:', d.toString().substring(0, 200));
    });

    child.on('error', (err) => {
      console.error('[CHAT] spawn error:', err.message);
      broadcast({ type: 'chat_message_end' });
      resolve();
    });

    const input = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: userMessage }] }
    }) + '\n';
    child.stdin.write(input);
    child.stdin.end();
  });
}

function spawnPTY() {
  if (ptyProcess && !ptyDead) return;

  resetChatState();
  try {
    // Env with UTF-8 encoding forced
    const env = { ...process.env };
    env.PYTHONIOENCODING = 'utf-8';
    env.LANG = 'en_US.UTF-8';
    env.LC_ALL = 'en_US.UTF-8';

    ptyProcess = pty.spawn('cmd.exe', [], {
      cwd: WORK_DIR,
      env,
      cols: 160,
      rows: 50,
      name: 'xterm-256color',
    });
    ptyDead = false;
    console.log(`PTY spawned (cwd: ${WORK_DIR})`);

    ptyProcess.onData((data) => {
      broadcast({ type: 'terminal_chunk', data });
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      console.log(`PTY exited (code=${exitCode}, signal=${signal})`);
      endChatMessage();
      ptyDead = true;
      ptyProcess = null;
      broadcast({ type: 'exit', code: exitCode });
    });

    // Switch codepage to UTF-8, then launch claude
    ptyProcess.write('chcp 65001\r\n');
    const claudeCmd = `"${CLAUDE_BIN}" ${CLAUDE_ARGS.join(' ')}\r\n`;
    setTimeout(() => {
      if (ptyProcess && !ptyDead) {
        ptyProcess.write(claudeCmd);
        console.log('Launched claude');
      }
    }, 600);
  } catch (err) {
    console.error('Failed to spawn PTY:', err.message);
    ptyDead = true;
  }
}

wss.on('connection', (ws) => {
  clients.add(ws);
  console.log(`Client connected (total: ${clients.size})`);

  ws.send(JSON.stringify({
    type: 'status',
    cwd: WORK_DIR,
    model: process.env.ANTHROPIC_MODEL || 'default',
    baseUrl: process.env.ANTHROPIC_BASE_URL || '',
    alive: !ptyDead,
  }));

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg.type === 'stdin') {
      const userText = msg.data.replace(/\r?\n/g, '').trim();
      if (userText) {
        endChatMessage();
        broadcast({ type: 'chat_message', role: 'user', content: userText });
        callClaudePrint(userText).catch(err => console.error('[CHAT] print error:', err.message));
      }
      if (ptyProcess && !ptyDead) {
        ptyProcess.write(msg.data.replace(/\n/g, '\r\n'));
      }
    }
    if (msg.type === 'resize' && ptyProcess && !ptyDead) {
      try { ptyProcess.resize(msg.cols, msg.rows); } catch {}
    }
    if (msg.type === 'start_claude') {
      spawnPTY();
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    console.log(`Client disconnected (total: ${clients.size})`);
  });

  ws.on('error', () => {
    clients.delete(ws);
  });
});

server.listen(PORT, () => {
  console.log(`Claude Terminal :: http://localhost:${PORT}`);
  console.log(`Working directory  :: ${WORK_DIR}`);
});
