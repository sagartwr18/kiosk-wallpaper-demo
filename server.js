const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const { execFile } = require('child_process');
const selfsigned = require('selfsigned');
const QRCode = require('qrcode');
const { WebSocketServer } = require('ws');

// Load .env if present (no external dotenv dependency needed)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (k && !process.env[k]) process.env[k] = v;
    }
  }
}

const USE_HTTP =
  process.env.USE_HTTP === '1' ||
  Boolean(process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME);
const PORT = process.env.PORT || (USE_HTTP ? 8080 : 8444);
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash-image';
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_DIR = path.join(__dirname, 'certs');
const SESSIONS_DIR = path.join(__dirname, 'sessions');

[PUBLIC_DIR, CERT_DIR, SESSIONS_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {}
  }
});

const STYLE_PROMPTS = {
  anime: `Transform this photo into a soft, semi-realistic anime-style digital illustration with smooth painterly shading. Keep natural, realistic facial proportions with gently stylized anime eyes that have soft catchlights, delicate clean linework, and smooth blended skin tones with a subtle pastel glow. Hair keeps its exact style, with soft strand detail and light highlights. Clothing is simplified into soft illustrated folds in the original colors.

Background: a dreamy abstract blur of pastel geometric shapes and soft bokeh in lavender, pink, baby blue, and peach, with gentle color gradients and a light airy glow. The background is slightly out of focus so the face stands out. Lighting is soft and diffused with a faint pink-lavender rim light. Mood: calm, gentle, aesthetic.

IDENTITY LOCK: Use the uploaded photo as the strict reference. Keep the exact face shape, eyes, eyebrows, nose, lips, skin tone, hairstyle, facial hair, expression, and head angle. The person must be instantly recognizable. Do not beautify, slim, age, or change ethnicity.

FRAMING: Vertical 9:16 portrait, head and shoulders, subject centered, face fully visible, clean edges for a phone wallpaper and small rounded back-display.

QUALITY: High resolution, sharp focus on the face and eyes, soft harmonious pastel colors.

AVOID: heavy black outlines, exaggerated big-eye chibi look, distorted or asymmetrical face, changed hairstyle, text, watermark, logos, frames, borders, photorealistic skin texture, harsh or neon colors.

OUTPUT: One finished illustration only, not a collage or a before/after.`,

  fantasy: `Transform this photo into a breathtaking, richly detailed high-fantasy digital concept-art painting. Render the face with smooth, luminous painterly shading, expressive catchlights in the eyes, and dramatic dual-tone lighting—warm golden-amber glow on one side and cool ethereal cyan-violet rim light along the hair and jawline—so it clearly looks like fine fantasy illustration rather than a raw photograph. Transform the person's clothing into regal enchanted fantasy attire with richly textured velvet, flowing layered fabric, and intricate metallic gold and silver filigree embroidery at the collar and shoulders. Hair keeps its exact style, infused with soft wind-swept strands catching magical golden and cyan light.

Background: a cinematic enchanted twilight realm with volumetric moonlit god-rays, deep indigo and teal atmospheric depth, swirling luminous nebula mist, glowing arcane light particles, and floating golden embers. Keep the area directly behind the head softly diffused so the face stands out with sharp clarity. Mood: magical, majestic, and awe-inspiring.

IDENTITY LOCK: Use the uploaded photo as the strict reference. Keep the exact face shape, eyes, eyebrows, nose, lips, skin tone, hairstyle, facial hair, expression, and head angle. The person must be instantly recognizable. Do not beautify, slim, age, or change ethnicity.

FRAMING: Vertical 9:16 portrait. Head and shoulders, subject centered, face fully visible, with breathing room around the head. Keep the left and right edges free of important detail so it works as a phone wallpaper and a small rounded back-display.

QUALITY: High resolution, sharp focus on the face and eyes, rich jewel-toned contrast, visible fine painterly brushwork, cinematic fantasy lighting.

AVOID: looking like an unedited photo with a dark filter, distorted or asymmetrical face, changed hairstyle, helmets or armor covering the neck or face, text, watermark, logos, frames, borders, photorealistic skin pores, muddy or washed-out colors.

OUTPUT: One finished illustration only, not a collage or a before/after.`,

  popart: `Transform this photo into a vibrant painterly pop-art digital portrait with expressive wet-paint brushwork. The face is rendered with smooth, soft, luminous skin, warm blended shading, and clean fine detail on the eyes, eyebrows, and lips, while the rest of the image looks like bold acrylic and watercolor paint. The person's clothing becomes a colorful abstract patchwork pattern made of chunky brush strokes in coral pink, magenta, electric blue, violet, and golden yellow. Hair keeps its exact style, with gentle purple-blue and pink highlights and soft rim light along the strands.

Background: a large explosion of overlapping paint splashes and brush strokes in warm orange, hot pink, purple, sky blue, and sunny yellow, with a dreamy cosmic glow and scattered tiny confetti-like speckles and sparkles. The background is busiest at the edges and softer behind the head so the face stands out. The overall mood is joyful, energetic, and modern.

IDENTITY LOCK: Use the uploaded photo as the strict reference. Keep the exact face shape, eyes, eyebrows, nose, lips, skin tone, hairstyle, facial hair, expression, and head angle. The person must be instantly recognizable. Do not beautify, slim, age, or change ethnicity.

FRAMING: Vertical 9:16 portrait. Head and shoulders, subject centered, face fully visible, with breathing room around the head. Keep the left and right edges free of important detail so it works as a phone wallpaper and a small rounded back-display.

QUALITY: High resolution, sharp focus on the face and eyes, rich saturated but harmonious colors, visible painterly texture, smooth blending.

AVOID: distorted or asymmetrical face, changed hairstyle, text, watermark, logos, frames, borders, photorealistic skin texture, black-and-white, muddy or dull colors, comic halftone dots.

OUTPUT: One finished illustration only, not a collage or a before/after.`,
};

function getLocalIPs() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ips.push(iface.address);
      }
    }
  }
  return ips;
}

function getOrCreateCert() {
  const keyPath = path.join(CERT_DIR, 'key.pem');
  const certPath = path.join(CERT_DIR, 'cert.pem');
  const ips = getLocalIPs();

  if (fs.existsSync(keyPath) && fs.existsSync(certPath)) {
    try {
      const certPem = fs.readFileSync(certPath, 'utf8');
      const { X509Certificate } = require('crypto');
      const san = new X509Certificate(certPem).subjectAltName || '';
      const hasAllIps = ips.every((ip) => san.includes(`IP Address:${ip}`));
      if (hasAllIps) {
        return {
          key: fs.readFileSync(keyPath, 'utf8'),
          cert: certPem,
        };
      }
    } catch {}
  }

  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
    ...ips.map((ip) => ({ type: 7, ip })),
  ];

  const pems = selfsigned.generate([{ name: 'commonName', value: 'Kiosk-Wallpaper-Demo' }], {
    days: 365,
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [{ name: 'subjectAltName', altNames }],
  });

  try {
    fs.writeFileSync(keyPath, pems.private, 'utf8');
    fs.writeFileSync(certPath, pems.cert, 'utf8');
  } catch {}
  return { key: pems.private, cert: pems.cert };
}

function runArtEngineFallback(args) {
  return new Promise((resolve, reject) => {
    execFile(
      'python',
      [path.join(__dirname, 'art_engine.py'), ...args],
      { maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(stderr || err.message));
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          reject(new Error(`Invalid JSON from art_engine: ${stdout}`));
        }
      }
    );
  });
}

async function generateWithGemini(originalPath, outputPath, style) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    throw new Error('GEMINI_API_KEY not set');
  }

  const prompt = STYLE_PROMPTS[style] || STYLE_PROMPTS.fantasy;
  const imgBase64 = fs.readFileSync(originalPath).toString('base64');

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    contents: [
      {
        parts: [
          { text: prompt },
          {
            inlineData: {
              mimeType: 'image/jpeg',
              data: imgBase64,
            },
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ['IMAGE', 'TEXT'],
    },
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

  let resp;
  try {
    resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }

  const rawText = await resp.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`HTTP ${resp.status} (non-JSON response): ${rawText.slice(0, 300)}`);
  }

  if (!resp.ok) {
    const apiStatus = data?.error?.status || '';
    const apiMsg = data?.error?.message || rawText.slice(0, 300);
    throw new Error(`HTTP ${resp.status}${apiStatus ? ` [${apiStatus}]` : ''}: ${apiMsg}`);
  }

  // Extract generated image from response
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  const imgPart = parts.find((p) => p.inlineData && p.inlineData.data);
  if (!imgPart) {
    const blockReason = data?.promptFeedback?.blockReason;
    const finishReason = candidate?.finishReason;
    const textReply = parts.map((p) => p.text).filter(Boolean).join(' ');
    const details = [
      blockReason ? `blockReason=${blockReason}` : '',
      finishReason ? `finishReason=${finishReason}` : '',
      textReply ? `text="${textReply.slice(0, 200)}"` : '',
    ]
      .filter(Boolean)
      .join(', ');
    throw new Error(`Gemini returned no image data${details ? ` (${details})` : ''}`);
  }

  const outBuffer = Buffer.from(imgPart.inlineData.data, 'base64');
  fs.writeFileSync(outputPath, outBuffer);

  // Token usage & expected cost calculation (gemini-2.5-flash-image: $0.30/1M input, $30/1M output)
  const usage = data.usageMetadata || {};
  const inputTokens = usage.promptTokenCount || 0;
  const outputTokens = usage.candidatesTokenCount || 0;
  const totalTokens = usage.totalTokenCount || inputTokens + outputTokens;

  const inputCostUSD = (inputTokens / 1_000_000) * 0.3;
  const outputCostUSD = (outputTokens / 1_000_000) * 30.0;
  const totalCostUSD = inputCostUSD + outputCostUSD;
  const approxINR = totalCostUSD * 85;

  console.log('\n------------------------------------------------------');
  console.log(`  [Gemini] Style: ${style.toUpperCase()} | Model: ${GEMINI_MODEL}`);
  console.log(`  [Gemini] Input Tokens:  ${inputTokens}`);
  console.log(`  [Gemini] Output Tokens: ${outputTokens} (Total: ${totalTokens})`);
  console.log(`  [Gemini] Expected Cost: $${totalCostUSD.toFixed(5)} USD (~₹${approxINR.toFixed(2)} INR)`);
  console.log('------------------------------------------------------\n');
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

const serverHandler = (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        port: PORT,
        ips: getLocalIPs(),
        geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here'),
      })
    );
    return;
  }

  // Direct download route for QR code scanning
  if (urlPath.startsWith('/download/')) {
    const parts = urlPath.slice('/download/'.length).split('/');
    const sessionId = (parts[0] || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const style = (parts[1] || 'fantasy').replace(/[^a-zA-Z0-9_-]/g, '');
    const fileName = style === 'original' ? 'original.jpg' : `final_${style}.jpg`;
    const filePath = path.join(SESSIONS_DIR, sessionId, fileName);
    if (fs.existsSync(filePath)) {
      const stat = fs.statSync(filePath);
      const fd = fs.openSync(filePath, 'r');
      const head = Buffer.alloc(12);
      fs.readSync(fd, head, 0, 12, 0);
      fs.closeSync(fd);

      let contentType = 'image/jpeg';
      let ext = 'jpg';
      if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) {
        contentType = 'image/png';
        ext = 'png';
      } else if (head.slice(0, 4).toString('ascii') === 'RIFF' && head.slice(8, 12).toString('ascii') === 'WEBP') {
        contentType = 'image/webp';
        ext = 'webp';
      }

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="wallpaper_${style}.${ext}"`,
        'Content-Length': stat.size,
      });
      fs.createReadStream(filePath).pipe(res);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Wallpaper not found');
    return;
  }

  let filePath;
  let baseDir = PUBLIC_DIR;
  if (urlPath === '/' || urlPath === '/display') {
    filePath = path.join(PUBLIC_DIR, 'display.html');
  } else if (urlPath === '/kiosk') {
    filePath = path.join(PUBLIC_DIR, 'kiosk.html');
  } else if (urlPath.startsWith('/sessions/')) {
    baseDir = SESSIONS_DIR;
    const safeRel = path.normalize(urlPath.slice('/sessions/'.length)).replace(/^(\.\.[/\\])+/, '');
    filePath = path.join(SESSIONS_DIR, safeRel);
  } else {
    const safeRel = path.normalize(urlPath).replace(/^(\.\.[/\\])+/, '');
    filePath = path.join(PUBLIC_DIR, safeRel);
  }

  if (!filePath.startsWith(baseDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': fs.statSync(filePath).size,
  });
  fs.createReadStream(filePath).pipe(res);
};

const server = USE_HTTP
  ? http.createServer(serverHandler)
  : https.createServer(getOrCreateCert(), serverHandler);

const wss = new WebSocketServer({ server, maxPayload: 20 * 1024 * 1024 });

// Room-isolated clients: keyed by Wi-Fi public IP (or optional ?room=xyz)
const rooms = new Map();

function isPrivateOrLocalIp(ip) {
  if (!ip) return false;
  if (ip === '::1' || ip === '127.0.0.1' || ip === 'localhost') return true;
  if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('169.254.')) return true;
  const m = /^172\.(\d+)\./.exec(ip);
  if (m) {
    const second = Number(m[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function getClientRoomKey(req) {
  try {
    const parsed = new URL(req.url || '/', 'http://localhost');
    const customRoom = parsed.searchParams.get('room');
    if (customRoom) {
      return `room:${customRoom.replace(/[^a-zA-Z0-9_-]/g, '')}`;
    }
  } catch {}

  const fwd = req.headers['x-forwarded-for'];
  const hasForwarded = typeof fwd === 'string' && fwd.length > 0;
  let ip = hasForwarded
    ? fwd.split(',')[0].trim()
    : (req.socket.remoteAddress || 'unknown');

  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (!hasForwarded && isPrivateOrLocalIp(ip)) {
    return 'local';
  }
  if (ip === '::1' || ip === '127.0.0.1') ip = 'localhost';
  return `ip:${ip}`;
}

function getRoom(roomKey) {
  if (!rooms.has(roomKey)) {
    rooms.set(roomKey, { displays: new Set(), kiosks: new Set() });
  }
  return rooms.get(roomKey);
}

function broadcastRoom(roomKey, obj) {
  const room = rooms.get(roomKey);
  if (!room) return;
  const payload = JSON.stringify(obj);
  for (const ws of [...room.displays, ...room.kiosks]) {
    if (ws.readyState === 1) ws.send(payload);
  }
}

function sendStatus(roomKey) {
  const room = rooms.get(roomKey);
  if (!room) return;
  broadcastRoom(roomKey, {
    type: 'connection-status',
    kioskConnected: room.kiosks.size > 0,
    displayConnected: room.displays.size > 0,
  });
}

wss.on('connection', (ws, req) => {
  ws.role = null;
  ws.roomKey = getClientRoomKey(req);
  ws.reqHost = req.headers.host || null;
  const fwdProto = req.headers['x-forwarded-proto'];
  ws.reqProto = (typeof fwdProto === 'string' && fwdProto.length > 0)
    ? fwdProto.split(',')[0].trim()
    : (USE_HTTP ? 'http' : 'https');
  const room = getRoom(ws.roomKey);

  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === 'register') {
      if (msg.role === 'display') {
        ws.role = 'display';
        room.displays.add(ws);
      } else if (msg.role === 'kiosk') {
        ws.role = 'kiosk';
        room.kiosks.add(ws);
      }
      sendStatus(ws.roomKey);
      return;
    }

    if (msg.type === 'capture' && msg.imageData) {
      const sessionId = `s_${Date.now()}`;
      const sessionDir = path.join(SESSIONS_DIR, sessionId);
      fs.mkdirSync(sessionDir, { recursive: true });

      const base64 = msg.imageData.replace(/^data:image\/\w+;base64,/, '');
      const originalPath = path.join(sessionDir, 'original.jpg');
      fs.writeFileSync(originalPath, Buffer.from(base64, 'base64'));

      // Instant response (no Gemini cost on capture!)
      broadcastRoom(ws.roomKey, {
        type: 'captured',
        sessionId,
        originalUrl: `/sessions/${sessionId}/original.jpg`,
      });
      return;
    }

    if (msg.type === 'generate' && msg.sessionId && msg.style) {
      const sessionId = msg.sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
      const style = msg.style.replace(/[^a-zA-Z0-9_-]/g, '');
      const sessionDir = path.join(SESSIONS_DIR, sessionId);
      const originalPath = path.join(sessionDir, 'original.jpg');
      const isOriginal = style === 'original';
      const finalFileName = isOriginal ? 'original.jpg' : `final_${style}.jpg`;
      const finalPath = path.join(sessionDir, finalFileName);

      if (!fs.existsSync(originalPath)) return;

      const minDurationMs = isOriginal ? 400 : 5500; // 5-7 seconds experience for AI styles
      broadcastRoom(ws.roomKey, { type: 'generating', sessionId, style, durationMs: minDurationMs });

      const startedAt = Date.now();
      let usedFallback = false;

      if (!isOriginal) {
        try {
          await generateWithGemini(originalPath, finalPath, style);
        } catch (err) {
          usedFallback = true;
          console.error('\n==================== [GEMINI API ERROR] ====================');
          console.error(`  Style:  ${style.toUpperCase()} | Model: ${GEMINI_MODEL}`);
          console.error(`  Error:  ${err.message}`);
          console.error(`  Action: Falling back to local art_engine.py`);
          console.error('============================================================\n');
          try {
            await runArtEngineFallback(['generate', originalPath, sessionDir, style]);
          } catch (fbErr) {
            console.error('[Fallback] Local engine failed, using original:', fbErr.message);
            fs.copyFileSync(originalPath, finalPath);
          }
        }
      }

      const ips = getLocalIPs();
      const hostIp = ips.length ? ips[0] : 'localhost';
      const isLocalHostHeader = !ws.reqHost || /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(ws.reqHost);
      const baseOrigin = USE_HTTP && !isLocalHostHeader
        ? `${ws.reqProto}://${ws.reqHost}`
        : `${ws.reqProto}://${hostIp}:${PORT}`;
      const downloadUrl = `${baseOrigin}/download/${sessionId}/${style}`;
      const qrDataUrl = await QRCode.toDataURL(downloadUrl, {
        width: 240,
        margin: 1,
        color: { dark: '#000000', light: '#ffffff' },
      });

      const elapsed = Date.now() - startedAt;
      const remaining = Math.max(0, minDurationMs - elapsed);

      setTimeout(() => {
        broadcastRoom(ws.roomKey, {
          type: 'generated',
          sessionId,
          style,
          usedFallback,
          finalUrl: `/sessions/${sessionId}/${finalFileName}`,
          qrDataUrl,
          downloadUrl,
        });
      }, remaining);
      return;
    }

    if (msg.type === 'reset') {
      broadcastRoom(ws.roomKey, { type: 'reset' });
    }
  });

  ws.on('close', () => {
    room.displays.delete(ws);
    room.kiosks.delete(ws);
    if (room.displays.size === 0 && room.kiosks.size === 0) {
      rooms.delete(ws.roomKey);
    } else {
      sendStatus(ws.roomKey);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const ips = getLocalIPs();
  const proto = USE_HTTP ? 'http' : 'https';
  const hasKey = Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'your_gemini_api_key_here');
  console.log('\n======================================================');
  console.log(`  Artform Wallpaper Kiosk Demo Server Running (${proto.toUpperCase()})`);
  console.log('======================================================');
  console.log(`  Gemini API: ${hasKey ? `ENABLED (${GEMINI_MODEL})` : 'NOT SET (Using Local Fallback)'}`);
  console.log('');
  console.log(`  Bigger LED Screen (Open on Laptop):`);
  console.log(`    ${proto}://localhost:${PORT}`);
  console.log('');
  console.log(`  Mobile Kiosk (Open on Phone over same Wi-Fi):`);
  if (ips.length > 0) {
    ips.forEach((ip) => console.log(`    ${proto}://${ip}:${PORT}/kiosk`));
  } else {
    console.log(`    ${proto}://<YOUR-PC-IP>:${PORT}/kiosk`);
  }
  console.log('======================================================\n');
});
