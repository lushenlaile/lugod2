const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const pty = require('@lydell/node-pty');
const multer = require('multer');
const { execSync } = require('child_process');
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

function spawnPTY() {
  if (ptyProcess && !ptyDead) return;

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
      broadcast({ type: 'stdout', data });
    });

    ptyProcess.onExit(({ exitCode, signal }) => {
      console.log(`PTY exited (code=${exitCode}, signal=${signal})`);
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
    if (msg.type === 'stdin' && ptyProcess && !ptyDead) {
      ptyProcess.write(msg.data.replace(/\n/g, '\r\n'));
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
