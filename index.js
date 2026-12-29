const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const Y = require('yjs');
const { setupWSConnection, docs, getYDoc } = require('y-websocket/bin/utils');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

const PORT = process.env.PORT || 3000;
const SIGNAL_SERVER_URL = process.env.SIGNAL_SERVER_URL || 'https://my-eco-signal.onrender.com';
const MY_URL = process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;

// ============================================================================
// EcoBot v2.0 資源與安全上限（專為 Render Free Plan 512MB RAM 調校）
// ============================================================================
const ECOBOT_VERSION = '2.0.0';
const MAX_FILE_BYTES = 4 * 1024 * 1024;          // 單檔上限 4 MB（加密後二進位）
const MAX_TOTAL_MEDIA_BYTES = 150 * 1024 * 1024; // /tmp 總暫存上限 150 MB（LRU 淘汰）
const MEDIA_TTL_MS = 12 * 60 * 60 * 1000;        // 單檔保留 12 小時
const ROOM_IDLE_TTL_MS = 12 * 60 * 60 * 1000;    // 0 連線空房閒置 12 小時自動回收
const CLOSED_ROOM_TTL_MS = 24 * 60 * 60 * 1000;  // 關房封鎖名單保留 24 小時
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;      // 每 15 分鐘巡檢回收一次
const REGISTER_BOT_TIMEOUT_MS = 8000;            // 通知母艦逾時上限

const MEDIA_ID_REGEX = /^[a-zA-Z0-9_-]{8,64}$/;
const MEDIA_ROOT_DIR = path.join(os.tmpdir(), 'ecobot-media');

// 啟動時清空舊 /tmp 殘留，確保記憶體索引與磁碟 100% 一致
try {
    fs.rmSync(MEDIA_ROOT_DIR, { recursive: true, force: true });
    fs.mkdirSync(MEDIA_ROOT_DIR, { recursive: true });
} catch (e) {
    console.error('[EcoBot] 初始化暫存目錄失敗:', e.message);
}

// 狀態追蹤表
const closedRooms = new Map();     // canonicalRoom -> closedAt (ms)
const roomLastActive = new Map();  // rawRoomName -> lastActiveAt (ms)
const mediaIndex = new Map();      // `${roomDirKey}/${mediaId}` -> { filePath, roomDirKey, size, updatedAt }
let totalMediaBytes = 0;

// ============================================================================
// 共用工具（正規化、日誌遮罩、LRU 磁碟管理）
// ============================================================================
function safeDecodeRoom(raw) {
    if (typeof raw !== 'string') return '';
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

function sha256Hex(str) {
    return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function getRoomDirKey(roomId) {
    // 無論 v6/v7 或是否 URL 編碼，一律雜湊為純 32 碼 hex，杜絕路徑穿越與洩漏明文密碼
    return sha256Hex(safeDecodeRoom(roomId)).slice(0, 32);
}

function maskRoomForLog(roomName) {
    const decoded = safeDecodeRoom(roomName);
    if (decoded.startsWith('ecolog-v7-')) {
        return `${decoded.slice(0, 22)}...`;
    }
    return `room#${sha256Hex(decoded).slice(0, 10)}`;
}

function isRoomClosed(roomName) {
    const key = safeDecodeRoom(roomName);
    const closedAt = closedRooms.get(key);
    if (!closedAt) return false;
    if (Date.now() - closedAt > CLOSED_ROOM_TTL_MS) {
        closedRooms.delete(key);
        return false;
    }
    return true;
}

function markRoomClosed(roomName) {
    closedRooms.set(safeDecodeRoom(roomName), Date.now());
}

function clearRoomClosed(roomName) {
    closedRooms.delete(safeDecodeRoom(roomName));
}

function touchRoom(roomName) {
    if (roomName) roomLastActive.set(roomName, Date.now());
}

function touchMediaIndex(key, entry) {
    // JavaScript Map 保有插入順序，刪除再寫入即為 O(1) LRU 更新
    mediaIndex.delete(key);
    mediaIndex.set(key, entry);
}

async function removeMediaEntry(key) {
    const entry = mediaIndex.get(key);
    if (!entry) return;
    mediaIndex.delete(key);
    totalMediaBytes = Math.max(0, totalMediaBytes - entry.size);
    try {
        await fs.promises.unlink(entry.filePath);
    } catch {}
}

async function enforceMediaQuota(protectedKey) {
    if (totalMediaBytes <= MAX_TOTAL_MEDIA_BYTES) return;
    for (const key of Array.from(mediaIndex.keys())) {
        if (totalMediaBytes <= MAX_TOTAL_MEDIA_BYTES) break;
        if (key === protectedKey) continue;
        await removeMediaEntry(key);
    }
}

async function deleteRoomMedia(roomName) {
    const roomDirKey = getRoomDirKey(roomName);
    for (const [key, entry] of Array.from(mediaIndex.entries())) {
        if (entry.roomDirKey === roomDirKey) {
            mediaIndex.delete(key);
            totalMediaBytes = Math.max(0, totalMediaBytes - entry.size);
        }
    }
    const roomDir = path.join(MEDIA_ROOT_DIR, roomDirKey);
    try {
        await fs.promises.rm(roomDir, { recursive: true, force: true });
    } catch {}
}

// ============================================================================
// CORS 中介層（相容原 v6 並補上 PUT / HEAD）
// ============================================================================
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    res.header('Access-Control-Allow-Methods', 'POST, GET, PUT, HEAD, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

// ============================================================================
// 模組 F（v2.0 新增）：零知識加密多媒體串流中繼（必須掛載於 express.json 之前）
// ============================================================================
function validateMediaParams(req, res) {
    const { roomId, mediaId } = req.params;
    if (!roomId || roomId.length > 256 || !mediaId || !MEDIA_ID_REGEX.test(mediaId)) {
        res.status(400).json({ error: 'Invalid roomId or mediaId' });
        return null;
    }
    if (isRoomClosed(roomId)) {
        res.status(403).json({ error: 'Survey Closed' });
        return null;
    }
    const roomDirKey = getRoomDirKey(roomId);
    const key = `${roomDirKey}/${mediaId}`;
    return { roomId, mediaId, roomDirKey, key };
}

// 1. HEAD /media/:roomId/:mediaId（上傳前內容雜湊去重查詢）
app.head('/media/:roomId/:mediaId', async (req, res) => {
    const parsed = validateMediaParams(req, res);
    if (!parsed) return;

    const entry = mediaIndex.get(parsed.key);
    if (!entry) return res.sendStatus(404);

    if (Date.now() - entry.updatedAt > MEDIA_TTL_MS) {
        await removeMediaEntry(parsed.key);
        return res.sendStatus(404);
    }

    try {
        const stat = await fs.promises.stat(entry.filePath);
        entry.updatedAt = Date.now();
        touchMediaIndex(parsed.key, entry);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Content-Type', 'application/octet-stream');
        return res.sendStatus(200);
    } catch {
        await removeMediaEntry(parsed.key);
        return res.sendStatus(404);
    }
});

// 2. PUT /media/:roomId/:mediaId（接收加密二進位串流寫入 /tmp，不進 RAM）
app.put('/media/:roomId/:mediaId', async (req, res) => {
    // 立刻暫停串流，待目錄與寫入串流建立後再 resume，防止掉包
    req.pause();

    const parsed = validateMediaParams(req, res);
    if (!parsed) {
        req.resume();
        return;
    }

    const declaredLength = Number(req.headers['content-length']);
    if (Number.isFinite(declaredLength) && declaredLength > MAX_FILE_BYTES) {
        req.resume();
        return res.status(413).json({ error: 'File exceeds maxFileBytes limit', maxFileBytes: MAX_FILE_BYTES });
    }

    const roomDir = path.join(MEDIA_ROOT_DIR, parsed.roomDirKey);
    const finalPath = path.join(roomDir, `${parsed.mediaId}.bin`);
    const tmpPath = path.join(roomDir, `${parsed.mediaId}.${crypto.randomBytes(4).toString('hex')}.tmp`);

    try {
        await fs.promises.mkdir(roomDir, { recursive: true });
    } catch (e) {
        req.resume();
        console.error('[EcoBot] 建立媒體目錄失敗:', e.message);
        return res.status(500).json({ error: 'Storage error' });
    }

    const writeStream = fs.createWriteStream(tmpPath, { flags: 'wx' });
    let receivedBytes = 0;
    let settled = false;

    const cleanupTmp = () => {
        fs.promises.unlink(tmpPath).catch(() => {});
    };

    const abortUpload = (statusCode, errorMsg) => {
        if (settled) return;
        settled = true;
        req.removeAllListeners('data');
        req.removeAllListeners('end');
        writeStream.destroy();
        cleanupTmp();
        if (!res.headersSent) {
            res.status(statusCode).json({ error: errorMsg });
        }
    };

    writeStream.on('error', (err) => {
        console.error('[EcoBot] 寫入暫存檔失敗:', err.message);
        abortUpload(500, 'Write error');
    });

    req.on('error', () => abortUpload(400, 'Request stream error'));
    req.on('aborted', () => abortUpload(499, 'Client aborted'));
    req.on('close', () => {
        if (!req.complete && !settled) {
            abortUpload(499, 'Client closed connection');
        }
    });

    req.on('data', (chunk) => {
        if (settled) return;
        receivedBytes += chunk.length;
        if (receivedBytes > MAX_FILE_BYTES) {
            abortUpload(413, 'File exceeds maxFileBytes limit');
            req.resume();
            return;
        }
        if (!writeStream.write(chunk)) {
            req.pause();
            writeStream.once('drain', () => {
                if (!settled) req.resume();
            });
        }
    });

    req.on('end', () => {
        if (settled) return;
        writeStream.end();
    });

    writeStream.on('finish', async () => {
        if (settled) return;
        if (receivedBytes === 0) {
            return abortUpload(400, 'Empty payload');
        }
        settled = true;
        try {
            await fs.promises.rename(tmpPath, finalPath);

            const prev = mediaIndex.get(parsed.key);
            if (prev) {
                totalMediaBytes = Math.max(0, totalMediaBytes - prev.size);
            }
            const entry = {
                filePath: finalPath,
                roomDirKey: parsed.roomDirKey,
                size: receivedBytes,
                updatedAt: Date.now()
            };
            touchMediaIndex(parsed.key, entry);
            totalMediaBytes += receivedBytes;

            await enforceMediaQuota(parsed.key);

            if (!res.headersSent) {
                res.status(200).json({ success: true, mediaId: parsed.mediaId, size: receivedBytes });
            }
        } catch (e) {
            cleanupTmp();
            console.error('[EcoBot] 媒體落盤失敗:', e.message);
            if (!res.headersSent) {
                res.status(500).json({ error: 'Commit error' });
            }
        }
    });

    req.resume();
});

// 3. GET /media/:roomId/:mediaId（串流下載密文，EcoBot 無法解密）
app.get('/media/:roomId/:mediaId', async (req, res) => {
    const parsed = validateMediaParams(req, res);
    if (!parsed) return;

    const entry = mediaIndex.get(parsed.key);
    if (!entry) return res.status(404).json({ error: 'Media not found or expired' });

    if (Date.now() - entry.updatedAt > MEDIA_TTL_MS) {
        await removeMediaEntry(parsed.key);
        return res.status(404).json({ error: 'Media expired' });
    }

    try {
        const stat = await fs.promises.stat(entry.filePath);
        entry.updatedAt = Date.now();
        touchMediaIndex(parsed.key, entry);

        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'private, max-age=3600');
        res.setHeader('X-Content-Type-Options', 'nosniff');

        const readStream = fs.createReadStream(entry.filePath);
        readStream.on('error', () => {
            if (!res.headersSent) res.sendStatus(404);
            else res.end();
        });
        readStream.pipe(res);
    } catch {
        await removeMediaEntry(parsed.key);
        return res.status(404).json({ error: 'Media not found' });
    }
});

// ============================================================================
// JSON Body 解析（僅供下方既有控制與同步端點使用）
// ============================================================================
app.use(express.json({ limit: '50mb' }));

// ============================================================================
// 模組 A：WebSocket 即時連線（100% 相容 v6 與 v7）
// ============================================================================
wss.on('connection', (conn, req) => {
    const roomName = (req.url || '/').slice(1).split('?')[0];
    if (!roomName || isRoomClosed(roomName)) {
        conn.close(4003, 'Survey Closed');
        return;
    }

    touchRoom(roomName);

    // ★ 維持 gc: false，不自動回收有資料的進行中房間（由下方 12 小時閒置巡檢接管）
    setupWSConnection(conn, req, { gc: false });

    const docObj = docs.get(roomName);
    if (docObj && !docObj.botInitialized) {
        docObj.botInitialized = true;
        console.log(`[EcoBot] 房間 ${maskRoomForLog(roomName)} 啟動！`);
        docObj.awareness.setLocalState({
            id: 'ecobot-cloud-server',
            name: '🤖 雲端留守員',
            color: '#10b981',
            ts: Date.now()
        });
        docObj.on('update', () => touchRoom(roomName));
    }

    conn.on('close', () => {
        touchRoom(roomName);
    });
});

// ============================================================================
// 模組 B：接收時空膠囊（盲投遞，100% 相容原格式）
// ============================================================================
app.post('/bg-sync', (req, res) => {
    try {
        const { roomName, updateBase64 } = req.body;
        if (!roomName || !updateBase64) return res.status(400).json({ error: 'Missing data' });
        if (isRoomClosed(roomName)) return res.status(403).json({ error: 'Survey Closed' });

        const docObj = getYDoc(roomName, false);
        const updateBuffer = Buffer.from(updateBase64, 'base64');
        Y.applyUpdate(docObj, updateBuffer);
        touchRoom(roomName);

        console.log(`[EcoBot] 📦 成功縫合膠囊至房間：${maskRoomForLog(roomName)}`);
        res.status(200).json({ success: true });
    } catch (e) {
        console.error('[EcoBot] bg-sync Error:', e.message);
        res.status(500).json({ error: 'Internal error' });
    }
});

// ============================================================================
// 模組 C：接收 Java 加密座標（100% 相容原格式）
// ============================================================================
app.post('/bg-location', (req, res) => {
    try {
        const { roomName, userId, payload } = req.body;
        if (!roomName || !userId || !payload) return res.status(400).json({ error: 'Missing data' });
        if (isRoomClosed(roomName)) return res.status(403).json({ error: 'Closed' });

        const docObj = getYDoc(roomName, false);
        const locMap = docObj.getMap('bg-locations');
        locMap.set(userId, payload);
        touchRoom(roomName);

        res.status(200).json({ success: true });
    } catch (e) {
        console.error('[EcoBot] bg-location Error:', e.message);
        res.status(500).json({ error: 'Error' });
    }
});

// ============================================================================
// 模組 D：萬用開門機制（100% 相容原格式，補上母艦呼叫逾時）
// ============================================================================
app.post('/open-room', async (req, res) => {
    const { roomName } = req.body;
    if (!roomName) return res.status(400).json({ error: 'Missing roomName' });

    clearRoomClosed(roomName);
    touchRoom(roomName);
    console.log(`[EcoBot] 🟢 收到開門訊號：${maskRoomForLog(roomName)}`);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REGISTER_BOT_TIMEOUT_MS);
    try {
        await fetch(`${SIGNAL_SERVER_URL}/register-bot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ roomName, botUrl: MY_URL }),
            signal: controller.signal
        });
    } catch {}
    finally {
        clearTimeout(timer);
    }

    res.status(200).json({ success: true });
});

// ============================================================================
// 模組 E：精準關門、記憶體抹除 ＋ /tmp 媒體物理抹除
// ============================================================================
app.post('/close-room', async (req, res) => {
    const { roomName } = req.body;
    if (!roomName) return res.status(400).json({ error: 'Missing' });

    console.log(`[EcoBot] 🚨 永久封鎖並清空房間：${maskRoomForLog(roomName)}`);
    markRoomClosed(roomName);

    const decoded = safeDecodeRoom(roomName);
    const candidateKeys = new Set([roomName, decoded, encodeURIComponent(decoded)]);

    for (const key of candidateKeys) {
        const docObj = docs.get(key);
        if (docObj) {
            docObj.conns.forEach((_, ws) => {
                try { ws.close(4003, 'Closed'); } catch {}
            });
            try { docObj.destroy(); } catch {}
            docs.delete(key);
            console.log(`[EcoBot] 🧹 記憶體已徹底抹除：${maskRoomForLog(key)}`);
        }
        roomLastActive.delete(key);
    }

    await deleteRoomMedia(roomName);
    res.status(200).json({ success: true });
});

// ============================================================================
// 健康檢查與能力協商端點
// ============================================================================
app.get('/ping', (req, res) => res.status(200).send('EcoBot awake.'));

app.get('/capabilities', (req, res) => {
    res.status(200).json({
        service: 'my-ecobot',
        version: ECOBOT_VERSION,
        protocols: ['v6', 'v7'],
        mediaRelay: true,
        maxFileBytes: MAX_FILE_BYTES,
        maxTotalBytes: MAX_TOTAL_MEDIA_BYTES,
        ttlMs: MEDIA_TTL_MS
    });
});

// ============================================================================
// 背景自動巡檢（防 512MB RAM 洩漏與 /tmp 過期殘留）
// ============================================================================
setInterval(async () => {
    const now = Date.now();

    // 1. 清理逾 24 小時的關房紀錄
    for (const [key, closedAt] of closedRooms.entries()) {
        if (now - closedAt > CLOSED_ROOM_TTL_MS) {
            closedRooms.delete(key);
        }
    }

    // 2. 清理 0 連線且閒置逾 12 小時的孤兒房間（避免未按 /close-room 撐爆 RAM）
    for (const [roomName, docObj] of Array.from(docs.entries())) {
        const activeConns = docObj.conns ? docObj.conns.size : 0;
        const lastActive = roomLastActive.get(roomName) || 0;
        if (activeConns === 0 && lastActive > 0 && now - lastActive > ROOM_IDLE_TTL_MS) {
            try { docObj.destroy(); } catch {}
            docs.delete(roomName);
            roomLastActive.delete(roomName);
            await deleteRoomMedia(roomName);
            console.log(`[EcoBot] ♻️ 自動回收閒置房間：${maskRoomForLog(roomName)}`);
        }
    }

    // 3. 清理逾 12 小時的過期加密媒體
    for (const [key, entry] of Array.from(mediaIndex.entries())) {
        if (now - entry.updatedAt > MEDIA_TTL_MS) {
            await removeMediaEntry(key);
        }
    }
}, CLEANUP_INTERVAL_MS).unref();

server.listen(PORT, () => {
    console.log(`[EcoBot v${ECOBOT_VERSION}] 萬用伺服器待命中... Port ${PORT}`);
});
