const express   = require('express');
const http      = require('http');
const { Server } = require('socket.io');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, { cors: { origin: '*' } });

app.use(express.json());
app.use(express.static('public'));   // serves chat.html + nemochat.png

// ── Activity tracking ─────────────────────────────────────────────────────────
let lastActivity = Date.now();
const IDLE_MS    = 15 * 60 * 1000;   // 15 minutes

app.use((req, res, next) => {
    lastActivity = Date.now();
    next();
});

// ── Friends list ──────────────────────────────────────────────────────────────
// In the on-demand model friends are tracked in memory per container session.
// They are ephemeral — cleared when the container stops. Persistent friends
// can be added later via a DynamoDB friends table.
const friendsMap = new Map();   // userId → Set<friendId>
const userNames  = new Map();   // userId → username

app.get('/api/friends/:userId', (req, res) => {
    const uid     = req.params.userId;
    const friends = friendsMap.get(uid) || new Set();
    const result  = [];
    for (const fid of friends) {
        if (userNames.has(fid)) {
            result.push({ id: fid, username: userNames.get(fid) });
        }
    }
    res.json(result);
});

// ── User search ───────────────────────────────────────────────────────────────
// Returns all online users whose username contains the query,
// excluding the requester and existing friends.
app.get('/api/users/search', (req, res) => {
    const { q, currentId } = req.query;
    const myFriends = friendsMap.get(currentId) || new Set();
    const results   = [];
    for (const [uid, uname] of userNames.entries()) {
        if (uid === currentId)         continue;
        if (myFriends.has(uid))        continue;
        if (!uname.toLowerCase().includes(q.toLowerCase())) continue;
        results.push({ id: uid, username: uname });
        if (results.length >= 10)      break;
    }
    res.json(results);
});

// ── Theme preference (localStorage-only in on-demand model) ──────────────────
// These routes return graceful no-ops so chat.html doesn't throw errors.
app.get('/api/users/:userId/theme', (req, res) => {
    res.json({ themeColor: null });
});
app.post('/api/users/:userId/theme', (req, res) => {
    res.json({ success: true });   // client already saves to localStorage
});

// ── Socket.IO relay ───────────────────────────────────────────────────────────
const onlineUsers = new Map();   // userId → socketId

io.on('connection', (socket) => {
    lastActivity = Date.now();

    socket.on('register_online', (userId) => {
        if (!userId) return;
        const uid = userId.toString();
        onlineUsers.set(uid, socket.id);
    });

    socket.on('register_user_meta', (data) => {
        // chat.html emits this right after register_online so search works
        if (data?.userId && data?.username) {
            userNames.set(data.userId.toString(), data.username);
        }
    });

    socket.on('send_request', (data) => {
        const target = onlineUsers.get(data.toId.toString());
        if (target) io.to(target).emit('new_request', data);
    });

    socket.on('accept_chat', (data) => {
        const myId   = data.myId.toString();
        const peerId = data.peerId.toString();

        // persist in-memory friendship both ways
        if (!friendsMap.has(myId))   friendsMap.set(myId,   new Set());
        if (!friendsMap.has(peerId)) friendsMap.set(peerId, new Set());
        friendsMap.get(myId).add(peerId);
        friendsMap.get(peerId).add(myId);

        const target = onlineUsers.get(peerId);
        if (target) io.to(target).emit('request_accepted', { fromId: data.myId, fromName: data.myName });
    });

    socket.on('private_message', (data) => {
        lastActivity = Date.now();
        const target = onlineUsers.get(data.toId.toString());
        if (target) io.to(target).emit('receive_message', data);
    });

    socket.on('disconnect', () => {
        for (const [uid, sid] of onlineUsers.entries()) {
            if (sid === socket.id) {
                onlineUsers.delete(uid);
                userNames.delete(uid);
                break;
            }
        }
        // If nobody is connected any more, count as idle from now
        if (onlineUsers.size === 0) lastActivity = Date.now() - IDLE_MS + 60_000;
    });
});

// ── Idle watchdog ─────────────────────────────────────────────────────────────
setInterval(async () => {
    const idleMs = Date.now() - lastActivity;
    if (idleMs < IDLE_MS) return;

    console.log(`[watchdog] ${Math.round(idleMs / 60000)} min idle — stopping task`);

    try {
        // ECS task metadata endpoint — available inside every Fargate task
        const metaRes = await fetch('http://169.254.170.2/v2/metadata');
        const meta    = await metaRes.json();

        const { ECSClient, StopTaskCommand } = require('@aws-sdk/client-ecs');
        const ecs = new ECSClient({ region: process.env.AWS_REGION || 'ap-south-1' });

        await ecs.send(new StopTaskCommand({
            cluster: meta.Cluster,
            task:    meta.TaskARN,
            reason:  'idle-timeout-15min'
        }));
        console.log('[watchdog] StopTask sent — container shutting down');
    } catch (err) {
        console.error('[watchdog] StopTask failed:', err.message);
    }
}, 60_000);   // check every 1 minute

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () =>
    console.log(`NemoChat container running on :${PORT}`)
);
