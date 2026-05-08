const express = require('express');
const http = require('http');
const socketIo = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
    cors: {
        origin: [
            process.env.CLIENT_ORIGIN || '*',
            'http://localhost:3000',
            'http://localhost:3001',
            /\.vercel\.app$/,  // Allow all Vercel deployments
            /\.replit\.dev$/   // Allow Replit frontend
        ],
        methods: ['GET', 'POST'],
        credentials: true
    }
});

app.get('/', (_req, res) => {
    res.status(200).send('Fruit Box backend is running');
});

app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true });
});

const rooms = {};

function getRandomPlayerId(roomId, excludeId) {
    const playerIds = Object.keys(rooms[roomId].players).filter((playerId) => playerId !== excludeId);
    if (playerIds.length === 0) {
        return null;
    }
    return playerIds[Math.floor(Math.random() * playerIds.length)];
}

function updateRoomPlayers(roomId) {
    io.to(roomId).emit('updatePlayers', Object.values(rooms[roomId].players));
}

function finalizeRoom(roomId, reason) {
    const room = rooms[roomId];
    if (!room) {
        return;
    }

    room.state = 'waiting';
    room.gameEndTime = 0;
    for (let pid in room.players) {
        room.players[pid].finished = false;
    }

    const standings = Object.values(room.players).sort((a, b) => b.score - a.score);
    console.log(`Finalizing room ${roomId} (${reason}) with standings:`, standings.map((p) => `${p.name}:${p.score}`).join(', '));
    io.to(roomId).emit('allFinished', standings);
}

function transferHost(roomId, newHostId) {
    rooms[roomId].host = newHostId;
    io.to(newHostId).emit('hostTransferred');
}

function removeSocketFromRoom(socket, roomId) {
    const room = rooms[roomId];
    if (!room || !room.players[socket.id]) {
        return;
    }

    const wasHost = room.host === socket.id;
    delete room.players[socket.id];
    socket.leave(roomId);

    if (Object.keys(room.players).length === 0) {
        delete rooms[roomId];
        return;
    }

    if (wasHost) {
        const nextHostId = getRandomPlayerId(roomId, socket.id);
        if (nextHostId) {
            transferHost(roomId, nextHostId);
        }
    }

    updateRoomPlayers(roomId);
}

io.on('connection', (socket) => {
    console.log('User connected:', socket.id);

    socket.on('createRoom', (data) => {
        const roomId = Math.random().toString(36).substring(2, 8).toUpperCase();
        rooms[roomId] = {
            id: roomId,
            host: socket.id,
            players: {},
            state: 'waiting',
            seed: Math.random().toString(36).substring(2, 8),
            gameEndTime: 0
        };
        rooms[roomId].players[socket.id] = { id: socket.id, name: data.name || 'Host', score: 0, finished: false };
        socket.join(roomId);
        socket.emit('roomCreated', roomId);
        io.to(roomId).emit('updatePlayers', Object.values(rooms[roomId].players));
    });

    socket.on('joinRoom', (data) => {
        const roomId = data.roomId.toUpperCase();
        if (rooms[roomId]) {
            if (Object.keys(rooms[roomId].players).length >= 16) {
                socket.emit('errorMsg', 'Room is full (max 16 players)');
                return;
            }
            if (rooms[roomId].state === 'waiting') {
                const playerName = data.name || 'Player';
                rooms[roomId].players[socket.id] = { id: socket.id, name: playerName, score: 0, finished: false };
                socket.join(roomId);
                socket.emit('roomJoined', roomId);
                io.to(roomId).emit('updatePlayers', Object.values(rooms[roomId].players));
                io.to(roomId).emit('chatMessage', {
                    playerName: 'System',
                    message: `${playerName} entered the room.`
                });
            } else {
                socket.emit('errorMsg', 'Game already started');
            }
        } else {
            socket.emit('errorMsg', 'Room not found');
        }
    });

    socket.on('startGame', (roomId) => {
        console.log(`Start game requested for room ${roomId} by ${socket.id}`);
        if (rooms[roomId]) {
            if (rooms[roomId].host === socket.id) {
                console.log(`Host confirmed. Starting game for room ${roomId}`);
                for (let pid in rooms[roomId].players) {
                    rooms[roomId].players[pid].score = 0;
                    rooms[roomId].players[pid].finished = false;
                }
                rooms[roomId].state = 'playing';
                rooms[roomId].seed = Math.random().toString(36).substring(2, 8);
                rooms[roomId].gameEndTime = Date.now() + 123000; // +3s for client countdown
                console.log(`Broadcasting gameStarted with seed: ${rooms[roomId].seed} to room ${roomId}`);
                io.to(roomId).emit('gameStarted', rooms[roomId].seed);
                updateRoomPlayers(roomId);
            } else {
                console.log(`Start game request denied - ${socket.id} is not the host`);
                socket.emit('errorMsg', 'Only host can start the game');
            }
        } else {
            console.log(`Start game failed - room ${roomId} not found`);
            socket.emit('errorMsg', 'Room not found');
        }
    });

    socket.on('finishGame', (data) => {
        const roomId = data.roomId;
        console.log(`Finish game requested for room ${roomId} by ${socket.id}`);
        if (rooms[roomId]) {
            if (rooms[roomId].host === socket.id) {
                if (rooms[roomId].startingGameTimeout) {
                    clearTimeout(rooms[roomId].startingGameTimeout);
                    rooms[roomId].startingGameTimeout = null;
                }
                rooms[roomId].state = 'waiting';
                rooms[roomId].gameEndTime = 0;
                for (let pid in rooms[roomId].players) {
                    rooms[roomId].players[pid].score = 0;
                    rooms[roomId].players[pid].finished = false;
                }
                io.to(roomId).emit('forceResetGame');
                updateRoomPlayers(roomId);
            } else {
                socket.emit('errorMsg', 'Only host can finish the game');
            }
        } else {
            socket.emit('errorMsg', 'Room not found');
        }
    });

    socket.on('updateScore', (data) => {
        const roomId = data.roomId;
        if (rooms[roomId] && rooms[roomId].state === 'playing' && rooms[roomId].players[socket.id]) {
            rooms[roomId].players[socket.id].score = data.score;
            console.log(`User ${socket.id} updated score to ${data.score}`);
        }
    });

    socket.on('gameFinished', (data) => {
        const roomId = data.roomId;
        if (rooms[roomId] && rooms[roomId].state === 'playing' && rooms[roomId].players[socket.id]) {
            rooms[roomId].players[socket.id].finished = true;

            let allFinished = true;
            for (let pid in rooms[roomId].players) {
                if (!rooms[roomId].players[pid].finished) {
                    allFinished = false;
                    break;
                }
            }

            if (allFinished) {
                finalizeRoom(roomId, 'all players reported finished');
            }
        }
    });

    // Rate window: allow up to RATE_MAX_MESSAGES per RATE_WINDOW_MS
    const RATE_MAX_MESSAGES = 10;
    const RATE_WINDOW_MS = 10000;

    socket.on('sendChat', (data) => {
        const roomId = data.roomId;
        if (rooms[roomId]) {
            const now = Date.now();

            // Maintain a per-socket sliding window of timestamps
            socket.chatTimestamps = socket.chatTimestamps || [];
            // Prune old timestamps outside the window
            socket.chatTimestamps = socket.chatTimestamps.filter(ts => now - ts < RATE_WINDOW_MS);
            if (socket.chatTimestamps.length >= RATE_MAX_MESSAGES) {
                const waitMs = RATE_WINDOW_MS - (now - socket.chatTimestamps[0]);
                socket.emit('chatBlocked', { cooldownMs: waitMs, reason: 'rate_window' });
                return;
            }

            socket.chatTimestamps.push(now);

            const playerName = rooms[roomId].players[socket.id]?.name || 'Unknown';
            let message = data.message;
            if (typeof message !== 'string') return;
            message = message.substring(0, 200); // Enforce length limit
            console.log(`Chat from ${playerName} in room ${roomId}: ${message}`);
            io.to(roomId).emit('chatMessage', {
                playerName: playerName,
                message: message
            });
        }
    });

    socket.on('leaveRoom', (data) => {
        const roomId = data.roomId;
        console.log(`Leave room requested for room ${roomId} by ${socket.id}`);
        if (rooms[roomId] && rooms[roomId].players[socket.id]) {
            removeSocketFromRoom(socket, roomId);
            socket.emit('roomLeft', { roomId });
        }
    });

    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);
        for (const roomId in rooms) {
            if (rooms[roomId].players[socket.id]) {
                const wasHost = rooms[roomId].host === socket.id;
                removeSocketFromRoom(socket, roomId);

                if (rooms[roomId]) {
                    if (wasHost) {
                        const newHostId = rooms[roomId].host;
                        io.to(newHostId).emit('youAreHost');
                    }
                    updateRoomPlayers(roomId);
                }
            }
        }
    });
});

setInterval(() => {
    for (const roomId in rooms) {
        if (rooms[roomId].state === 'playing') {
            const standings = Object.values(rooms[roomId].players).sort((a, b) => b.score - a.score);
            io.to(roomId).emit('standings', standings);

            if (rooms[roomId].gameEndTime && Date.now() >= rooms[roomId].gameEndTime) {
                finalizeRoom(roomId, 'match timer expired');
            }
        }
    }
}, 1000);

const port = process.env.PORT || 3000;
server.listen(port, () => {
    console.log(`listening on *:${port}`);
});