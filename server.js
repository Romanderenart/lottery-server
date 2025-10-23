/**
 * Multi-User Lottery System Server
 * Real-time WebSocket-based lottery backend
 */

const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');

const app = express();
const server = http.createServer(app);
const io = socketIo(server, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"]
  }
});

const PORT = process.env.PORT || 3001;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// In-memory storage (can upgrade to database later)
const gameRooms = new Map();
const connectedUsers = new Map();

/**
 * Game Room Structure:
 * {
 *   id: string,
 *   gameCode: string,
 *   title: string,
 *   status: 'waiting' | 'active' | 'completed',
 *   createdAt: Date,
 *   createdBy: string,
 *   participants: Array<{
 *     id: string,
 *     name: string,
 *     joinedAt: Date,
 *     socketId: string
 *   }>,
 *   winners: Array<{
 *     id: string,
 *     name: string,
 *     prize: string,
 *     wonAt: Date
 *   }>,
 *   settings: {
 *     maxWinners: number,
 *     autoStart: boolean
 *   },
 *   currentSpin: {
 *     isSpinning: boolean,
 *     currentName: string
 *   }
 * }
 */

// Utility functions
function generateGameCode() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function findRoomByGameCode(gameCode) {
  for (const [roomId, room] of gameRooms) {
    if (room.gameCode === gameCode) {
      return { roomId, room };
    }
  }
  return null;
}

function broadcastToRoom(roomId, event, data) {
  const room = gameRooms.get(roomId);
  if (room) {
    room.participants.forEach(participant => {
      const socket = io.sockets.sockets.get(participant.socketId);
      if (socket) {
        socket.emit(event, data);
      }
    });
  }
}

// REST API Routes
app.get('/api/room/:gameCode', (req, res) => {
  const { gameCode } = req.params;
  const roomData = findRoomByGameCode(gameCode);

  if (!roomData) {
    return res.status(404).json({ error: '房间不存在' });
  }

  const { room } = roomData;
  res.json({
    id: room.id,
    gameCode: room.gameCode,
    title: room.title,
    status: room.status,
    participantCount: room.participants.length,
    canJoin: room.status === 'waiting'
  });
});

app.get('/api/health', (req, res) => {
  res.json({
    status: 'healthy',
    activeRooms: gameRooms.size,
    connectedUsers: connectedUsers.size
  });
});

// WebSocket Connection Handling
io.on('connection', (socket) => {
  console.log(`用户连接: ${socket.id}`);

  // Store user info
  connectedUsers.set(socket.id, {
    id: socket.id,
    connectedAt: new Date()
  });

  // Create new game room
  socket.on('createRoom', (data) => {
    const { title = '抽奖活动' } = data;
    const roomId = uuidv4();
    const gameCode = generateGameCode();

    const newRoom = {
      id: roomId,
      gameCode,
      title,
      status: 'waiting',
      createdAt: new Date(),
      createdBy: socket.id,
      participants: [],
      winners: [],
      settings: {
        maxWinners: 3,
        autoStart: false
      },
      currentSpin: {
        isSpinning: false,
        currentName: ''
      }
    };

    gameRooms.set(roomId, newRoom);

    // Join the creator to the room
    socket.join(roomId);

    socket.emit('roomCreated', {
      room: newRoom,
      userRole: 'host'
    });

    console.log(`房间创建成功: ${gameCode} by ${socket.id}`);
  });

  // Join existing room
  socket.on('joinRoom', (data) => {
    const { gameCode, participantName } = data;
    const roomData = findRoomByGameCode(gameCode);

    if (!roomData) {
      socket.emit('error', { message: '房间不存在' });
      return;
    }

    const { roomId, room } = roomData;

    if (room.status !== 'waiting') {
      socket.emit('error', { message: '房间已关闭加入' });
      return;
    }

    if (room.participants.some(p => p.name === participantName)) {
      socket.emit('error', { message: '参与者名称已存在' });
      return;
    }

    // Add participant to room
    const participant = {
      id: uuidv4(),
      name: participantName,
      joinedAt: new Date(),
      socketId: socket.id
    };

    room.participants.push(participant);
    socket.join(roomId);

    // Notify participant
    socket.emit('roomJoined', {
      room: {
        id: room.id,
        gameCode: room.gameCode,
        title: room.title,
        status: room.status,
        participants: room.participants,
        settings: room.settings
      },
      participant,
      userRole: 'participant'
    });

    // Broadcast to all in room
    broadcastToRoom(roomId, 'participantJoined', {
      participant,
      participantCount: room.participants.length
    });

    console.log(`${participantName} 加入房间 ${gameCode}`);
  });

  // Start lottery
  socket.on('startLottery', (data) => {
    const { roomId } = data;
    const room = gameRooms.get(roomId);

    if (!room) {
      socket.emit('error', { message: '房间不存在' });
      return;
    }

    if (room.createdBy !== socket.id) {
      socket.emit('error', { message: '只有房主可以开始抽奖' });
      return;
    }

    if (room.participants.length < 3) {
      socket.emit('error', { message: '参与者人数不足3人' });
      return;
    }

    if (room.status !== 'waiting') {
      socket.emit('error', { message: '抽奖已在进行中或已结束' });
      return;
    }

    // Start lottery
    room.status = 'active';
    room.currentSpin.isSpinning = true;

    broadcastToRoom(roomId, 'lotteryStarted', {
      message: '抽奖开始！',
      participantCount: room.participants.length
    });

    // Start spinning animation
    const spinInterval = setInterval(() => {
      if (room.currentSpin.isSpinning && room.participants.length > 0) {
        const randomIndex = Math.floor(Math.random() * room.participants.length);
        const randomParticipant = room.participants[randomIndex];
        room.currentSpin.currentName = randomParticipant.name;

        broadcastToRoom(roomId, 'spinUpdate', {
          currentName: randomParticipant.name
        });
      } else {
        clearInterval(spinInterval);
      }
    }, 200);

    room.spinInterval = spinInterval;
    console.log(`抽奖开始: 房间 ${room.gameCode}`);
  });

  // Stop lottery
  socket.on('stopLottery', (data) => {
    const { roomId } = data;
    const room = gameRooms.get(roomId);

    if (!room) {
      socket.emit('error', { message: '房间不存在' });
      return;
    }

    if (room.createdBy !== socket.id) {
      socket.emit('error', { message: '只有房主可以停止抽奖' });
      return;
    }

    if (!room.currentSpin.isSpinning) {
      socket.emit('error', { message: '抽奖未在进行中' });
      return;
    }

    // Stop spinning
    room.currentSpin.isSpinning = false;
    if (room.spinInterval) {
      clearInterval(room.spinInterval);
      delete room.spinInterval;
    }

    // Select winners
    const participants = [...room.participants];
    const winnersCount = Math.min(room.settings.maxWinners, participants.length);
    const winners = [];

    for (let i = 0; i < winnersCount; i++) {
      const randomIndex = Math.floor(Math.random() * participants.length);
      const selectedParticipant = participants.splice(randomIndex, 1)[0];

      winners.push({
        id: selectedParticipant.id,
        name: selectedParticipant.name,
        prize: `第${i + 1}等奖`,
        wonAt: new Date()
      });
    }

    room.winners = winners;
    room.status = 'completed';

    broadcastToRoom(roomId, 'lotteryStopped', {
      winners,
      message: `恭喜 ${winners.map(w => w.name).join('、')} 中奖！`
    });

    console.log(`抽奖结束: 房间 ${room.gameCode}, 中奖者: ${winners.map(w => w.name).join(', ')}`);
  });

  // Reset room
  socket.on('resetRoom', (data) => {
    const { roomId } = data;
    const room = gameRooms.get(roomId);

    if (!room) {
      socket.emit('error', { message: '房间不存在' });
      return;
    }

    if (room.createdBy !== socket.id) {
      socket.emit('error', { message: '只有房主可以重置房间' });
      return;
    }

    // Reset room state
    room.status = 'waiting';
    room.winners = [];
    room.currentSpin.isSpinning = false;
    room.currentSpin.currentName = '';

    broadcastToRoom(roomId, 'roomReset', {
      message: '房间已重置，可以开始新一轮抽奖'
    });

    console.log(`房间重置: ${room.gameCode}`);
  });

  // Handle disconnection
  socket.on('disconnect', () => {
    console.log(`用户断开连接: ${socket.id}`);
    connectedUsers.delete(socket.id);

    // Remove participant from rooms
    gameRooms.forEach((room, roomId) => {
      const participantIndex = room.participants.findIndex(p => p.socketId === socket.id);
      if (participantIndex !== -1) {
        const removedParticipant = room.participants.splice(participantIndex, 1)[0];

        broadcastToRoom(roomId, 'participantLeft', {
          participant: removedParticipant,
          participantCount: room.participants.length,
          message: `${removedParticipant.name} 离开了房间`
        });

        console.log(`${removedParticipant.name} 离开房间 ${room.gameCode}`);
      }

      // If host disconnects and room is empty, delete room after 5 minutes
      if (room.createdBy === socket.id && room.participants.length === 0) {
        setTimeout(() => {
          if (gameRooms.has(roomId) && gameRooms.get(roomId).participants.length === 0) {
            gameRooms.delete(roomId);
            console.log(`空房间已删除: ${room.gameCode}`);
          }
        }, 5 * 60 * 1000); // 5 minutes
      }
    });
  });
});

// Start server
server.listen(PORT, () => {
  console.log(`🎉 多用户抽奖系统服务器启动成功！`);
  console.log(`📡 WebSocket 服务器运行在端口 ${PORT}`);
  console.log(`🌐 HTTP API 服务在 http://localhost:${PORT}`);
  console.log(`📊 健康检查: http://localhost:${PORT}/api/health`);
});