const express = require('express');
const multer = require('multer');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const PLAYLIST = path.join(__dirname, 'playlist.txt');
const MAX_FILE_MB = 500;

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let ffmpegProc = null;
let wantStream = false;
let streamKey = '';
let startedAt = null;
let restarts = 0;
let restartTimer = null;
let lastLog = '';

function listVideos() {
  try {
    return fs.readdirSync(UPLOAD_DIR).filter((f) => !f.startsWith('.')).sort();
  } catch (e) {
    return [];
  }
}

function clearUploads() {
  for (const f of listVideos()) {
    try {
      fs.unlinkSync(path.join(UPLOAD_DIR, f));
    } catch (e) {}
  }
  try {
    fs.unlinkSync(PLAYLIST);
  } catch (e) {}
}

function writePlaylist(files) {
  const lines = files.map((f) => {
    const full = path.join(UPLOAD_DIR, f).replace(/'/g, "'\\''");
    return `file '${full}'`;
  });
  fs.writeFileSync(PLAYLIST, lines.join('\n') + '\n');
}

function spawnFfmpeg() {
  if (!wantStream || ffmpegProc) return;

  const rtmpUrl = 'rtmp://a.rtmp.youtube.com/live2/' + streamKey;
  const args = [
    '-hide_banner',
    '-loglevel', 'warning',
    '-re',
    '-fflags', '+genpts',
    '-stream_loop', '-1',
    '-f', 'concat',
    '-safe', '0',
    '-i', PLAYLIST,
    '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,format=yuv420p',
    '-r', '30',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-b:v', '1500k',
    '-maxrate', '1500k',
    '-bufsize', '3000k',
    '-g', '60',
    '-keyint_min', '60',
    '-sc_threshold', '0',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-ar', '44100',
    '-ac', '2',
    '-f', 'flv',
    rtmpUrl
  ];

  const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  ffmpegProc = proc;
  if (!startedAt) startedAt = Date.now();

  proc.stderr.on('data', (d) => {
    const text = d.toString().split(streamKey).join('***');
    lastLog = (lastLog + text).slice(-600);
  });

  proc.on('error', (err) => {
    lastLog = ('Failed to start ffmpeg: ' + err.message).slice(-600);
  });

  proc.on('close', (code) => {
    if (ffmpegProc === proc) ffmpegProc = null;
    if (wantStream) {
      restarts++;
      lastLog = (lastLog + `\nffmpeg exited (code ${code}), restarting in 5s...`).slice(-600);
      restartTimer = setTimeout(spawnFfmpeg, 5000);
    }
  });
}

function stopStream() {
  wantStream = false;
  startedAt = null;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  const proc = ffmpegProc;
  if (proc) {
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) {
        try {
          proc.kill('SIGKILL');
        } catch (e) {}
      }
    }, 5000);
  }
  streamKey = '';
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    req._count = (req._count || 0) + 1;
    const ext = (path.extname(file.originalname) || '.mp4').toLowerCase().replace(/[^.a-z0-9]/g, '') || '.mp4';
    cb(null, `video${req._count}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_MB * 1024 * 1024, files: 6 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('video/')) cb(null, true);
    else cb(new Error('Only video files are allowed'));
  }
});

app.post('/upload', (req, res) => {
  if (wantStream) {
    return res.status(409).json({ ok: false, message: 'Stop the stream before uploading new videos.' });
  }
  clearUploads();

  upload.array('videos', 6)(req, res, (err) => {
    if (err) {
      clearUploads();
      return res.status(400).json({ ok: false, message: 'Upload failed: ' + err.message });
    }
    const files = listVideos();
    if (!files.length) {
      return res.status(400).json({ ok: false, message: 'No video files received.' });
    }
    writePlaylist(files);
    res.json({ ok: true, message: `${files.length} video(s) uploaded.`, count: files.length });
  });
});

app.post('/start', (req, res) => {
  const key = ((req.body && req.body.streamKey) || '').trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(key)) {
    return res.status(400).json({ ok: false, message: 'Invalid YouTube stream key.' });
  }
  if (wantStream) {
    return res.status(409).json({ ok: false, message: 'Stream is already running.' });
  }
  const files = listVideos();
  if (!files.length || !fs.existsSync(PLAYLIST)) {
    return res.status(400).json({ ok: false, message: 'Upload at least 1 video first.' });
  }

  streamKey = key;
  wantStream = true;
  restarts = 0;
  lastLog = '';
  startedAt = Date.now();
  spawnFfmpeg();
  res.json({ ok: true, message: 'Live stream started.' });
});

app.post('/stop', (req, res) => {
  stopStream();
  res.json({ ok: true, message: 'Live stream stopped.' });
});

app.get('/status', (req, res) => {
  res.json({
    ok: true,
    streaming: wantStream && !!ffmpegProc,
    wanted: wantStream,
    uptimeSeconds: startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0,
    videos: listVideos().length,
    restarts,
    lastLog: lastLog.slice(-300)
  });
});

app.get('/health', (req, res) => res.send('ok'));

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log('Server listening on port ' + PORT);
});
server.requestTimeout = 0;
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

function shutdown() {
  stopStream();
  setTimeout(() => process.exit(0), 1000);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
