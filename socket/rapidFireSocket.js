/**
 * ============================================================
 * 🔥 RAPID FIRE SOCKET ENGINE — Real-Time Multiplayer Brain
 * ============================================================
 * Handles game rooms, question flow, bot AI, live leaderboard
 * Memory-safe for 1GB VPS | Redis game state backup
 * ============================================================
 */

import jwt from "jsonwebtoken";
import RapidFireGame, { BOT_POOL } from "../models/RapidFireGame.js";
import User from "../models/userModel.js";
import HybridCache from "../config/cacheConfig.js";

// ─── Bot AI Config ────────────────────────────────────────────

const BOT_CONFIG = {
  easy:   { accuracy: 0.85, minMs: 2000,  maxMs: 8000  },
  medium: { accuracy: 0.65, minMs: 3000,  maxMs: 11000 },
  hard:   { accuracy: 0.45, minMs: 5000,  maxMs: 14000 },
};

// Active game timers — stored in memory on this process
// Key: gameCode, Value: { questionTimer, botTimers, countdownTimer }
const activeTimers = new Map();

// ─── Helpers ─────────────────────────────────────────────────

const clearGameTimers = (gameCode) => {
  const t = activeTimers.get(gameCode);
  if (!t) return;
  if (t.questionTimer) clearTimeout(t.questionTimer);
  if (t.countdownTimer) clearTimeout(t.countdownTimer);
  (t.botTimers || []).forEach(clearTimeout);
  activeTimers.delete(gameCode);
};

const setGameTimer = (gameCode, key, timerRef) => {
  if (!activeTimers.has(gameCode)) activeTimers.set(gameCode, {});
  const t = activeTimers.get(gameCode);
  if (key === "bot") {
    t.botTimers = t.botTimers || [];
    t.botTimers.push(timerRef);
  } else {
    t[key] = timerRef;
  }
};

/** Compute sorted leaderboard from players array */
const buildLeaderboard = (players) =>
  [...players]
    .sort((a, b) => b.score - a.score || a.joinedAt - b.joinedAt)
    .map((p, i) => ({
      rank: i + 1,
      id: String(p._id),
      userId: p.userId ? String(p.userId) : null,
      displayName: p.displayName,
      avatar: p.avatar,
      score: p.score,
      isBot: p.isBot,
      streak: p.streak,
      correctCount: p.answers.filter((a) => a.isCorrect).length,
    }));

/** Assign a random bot from pool (avoid duplicates in same game) */
const pickBot = (usedNames) => {
  const available = BOT_POOL.filter((b) => !usedNames.has(b.name));
  return available.length
    ? available[Math.floor(Math.random() * available.length)]
    : BOT_POOL[Math.floor(Math.random() * BOT_POOL.length)];
};

/** Bot decides its answer based on difficulty */
const botDecideAnswer = (question, difficulty = "medium") => {
  const cfg = BOT_CONFIG[difficulty] || BOT_CONFIG.medium;
  const willGetCorrect = Math.random() < cfg.accuracy;
  const timeMs = Math.floor(Math.random() * (cfg.maxMs - cfg.minMs) + cfg.minMs);

  let selectedIndex;
  if (willGetCorrect) {
    selectedIndex = question.correctIndex;
  } else {
    const wrong = [0, 1, 2, 3].filter((i) => i !== question.correctIndex);
    selectedIndex = wrong[Math.floor(Math.random() * wrong.length)];
  }

  return { selectedIndex, timeMs, isCorrect: willGetCorrect };
};

/**
 * CRIT-04: Calculate points using server-authoritative elapsed seconds.
 * @param {boolean} isCorrect
 * @param {number}  elapsedSecs  - Server-calculated elapsed time in seconds
 * @param {number}  maxTimeSecs  - Question time limit in seconds (game.timePerQuestion)
 */
const calcPoints = (isCorrect, elapsedSecs, maxTimeSecs) => {
  if (!isCorrect) return 0;
  const speedBonus = Math.max(0, Math.floor((1 - elapsedSecs / maxTimeSecs) * 50));
  return 100 + speedBonus;
};

const getTrustedUserId = (user) =>
  user?.id || user?._id || user?.userId || user?.sub || null;

const normalizePlayerPayload = (p) => ({
  id: String(p._id),
  userId: p.userId ? String(p.userId) : null,
  displayName: p.displayName,
  avatar: p.avatar,
  isBot: p.isBot,
  isHost: p.isHost,
  isReady: p.isReady,
  score: p.score || 0,
  streak: p.streak || 0,
  correctCount: (p.answers || []).filter((a) => a.isCorrect).length,
});

const buildHostPayload = async (hostId) => {
  if (!hostId) return null;
  try {
    const u = await User.findById(hostId).select("name displayName photoUrl").lean();
    if (!u) return null;
    return {
      userId: String(hostId),
      displayName: u.name || u.displayName || "Host",
      photoUrl: u.photoUrl || "",
    };
  } catch {
    return null;
  }
};

const emitGameState = async (socket, game, trustedUserId) => {
  const host = await buildHostPayload(game.hostId);
  const leaderboard = buildLeaderboard(game.players);
  socket.emit("rf:game_state", {
    gameCode: game.gameCode,
    status: game.status,
    bankTitle: game.bankTitle,
    totalQuestions: game.totalQuestions,
    timePerQuestion: game.timePerQuestion,
    players: game.players.map(normalizePlayerPayload),
    isHost: trustedUserId ? String(game.hostId) === String(trustedUserId) : false,
    host,
    leaderboard,
    chatMessages: (game.chatMessages || []).slice(-30),
  });
};

// ─── Main Game Flow Functions ─────────────────────────────────

/**
 * Fetch game with questions (correctIndex exposed) from DB
 */
const fetchGameWithQuestions = async (gameCode) => {
  return RapidFireGame.findOne({ gameCode })
    .select("+questions +questions.correctIndex +questions.explanation")
    .lean();
};

/**
 * Advance to next question or end the game
 */
const advanceQuestion = async (io, gameCode) => {
  clearGameTimers(gameCode);

  const game = await fetchGameWithQuestions(gameCode);
  if (!game || game.status === "finished") return;

  const nextIdx = game.currentQuestion + 1;

  if (nextIdx >= game.totalQuestions) {
    // ── GAME END ──
    await endGame(io, gameCode, game);
    return;
  }

  // Update DB
  await RapidFireGame.updateOne(
    { gameCode },
    {
      $set: {
        currentQuestion: nextIdx,
        questionStartedAt: new Date(),
      },
    }
  );

  const q = game.questions[nextIdx];
  const questionPayload = {
    index: nextIdx,
    total: game.totalQuestions,
    text: q.text,
    image: q.image,
    options: q.options,
    subject: q.subject,
    timeLimit: game.timePerQuestion,
  };

  io.to(gameCode).emit("rf:question", questionPayload);

  // Schedule bots to answer this question
  scheduleBotAnswers(io, gameCode, game, nextIdx, q);

  // Schedule auto-advance when time runs out
  const timer = setTimeout(() => {
    advanceQuestion(io, gameCode);
  }, game.timePerQuestion * 1000 + 500); // 500ms grace

  setGameTimer(gameCode, "questionTimer", timer);
};

/**
 * Schedule bot answers for current question
 */
const scheduleBotAnswers = (io, gameCode, game, questionIndex, question) => {
  const bots = game.players.filter((p) => p.isBot);

  bots.forEach((bot) => {
    const difficulty = game.bankTitle?.toLowerCase().includes("hard") ? "hard"
      : game.bankTitle?.toLowerCase().includes("easy") ? "easy" : "medium";

    const { selectedIndex, timeMs, isCorrect } = botDecideAnswer(question, difficulty);
    const points = calcPoints(isCorrect, timeMs / 1000, game.timePerQuestion);

    const t = setTimeout(async () => {
      try {
        // Update bot answer in DB
        const updatedGame = await RapidFireGame.findOneAndUpdate(
          {
            gameCode,
            "players._id": bot._id,
            status: "playing",
            currentQuestion: questionIndex,
          },
          {
            $push: {
              "players.$.answers": {
                questionIndex,
                selectedIndex,
                isCorrect,
                timeMs,
                points,
              },
            },
            $inc: { "players.$.score": points },
            ...(isCorrect
              ? { $inc: { "players.$.streak": 1 } }
              : { $set: { "players.$.streak": 0 } }),
          },
          { new: true }
        ).select("-questions").lean();

        if (!updatedGame) return;

        const leaderboard = buildLeaderboard(updatedGame.players);
        io.to(gameCode).volatile.emit("rf:leaderboard", { leaderboard });
      } catch (_) {}
    }, timeMs);

    setGameTimer(gameCode, "bot", t);
  });
};

/**
 * End the game, assign final ranks, emit results
 */
const endGame = async (io, gameCode, game) => {
  clearGameTimers(gameCode);

  try {
    const latestGame = await RapidFireGame.findOne({ gameCode })
      .select("-questions")
      .lean();
    if (!latestGame || latestGame.status === "finished") return;

    // Sort players by score → assign ranks
    const sorted = [...latestGame.players].sort(
      (a, b) => b.score - a.score || a.joinedAt - b.joinedAt
    );

    const bulkOps = sorted.map((p, i) => ({
      updateOne: {
        filter: { gameCode, "players._id": p._id },
        update: { $set: { "players.$.rank": i + 1 } },
      },
    }));

    await Promise.all([
      RapidFireGame.bulkWrite(bulkOps),
      RapidFireGame.updateOne(
        { gameCode },
        { $set: { status: "finished", endedAt: new Date() } }
      ),
    ]);

    const finalGame = await RapidFireGame.findOne({ gameCode })
      .select("-questions")
      .lean();

    const leaderboard = buildLeaderboard(finalGame.players).map((p) => ({
      ...p,
      correctCount: finalGame.players.find((fp) => String(fp._id) === p.id)
        ?.answers.filter((a) => a.isCorrect).length || 0,
      avgTimeMs: (() => {
        const ans = finalGame.players.find((fp) => String(fp._id) === p.id)?.answers || [];
        return ans.length ? Math.round(ans.reduce((s, a) => s + a.timeMs, 0) / ans.length) : 0;
      })(),
    }));

    io.to(gameCode).emit("rf:game_end", {
      leaderboard,
      gameCode,
      bankTitle: finalGame.bankTitle,
      totalQuestions: finalGame.totalQuestions,
    });

    // Invalidate global leaderboard cache
    await HybridCache.del("rf:global:leaderboard").catch(() => {});
    await HybridCache.del(`rf:game:${gameCode}`).catch(() => {});
  } catch (err) {
    console.error("🔥 [RapidFire] endGame error:", err.message);
  }
};

/**
 * Fill empty slots with bots and start the game
 */
const startGameWithBots = async (io, gameCode, minPlayers = 2) => {
  const game = await RapidFireGame.findOne({ gameCode })
    .select("+questions.correctIndex +questions.explanation")
    .lean();

  if (!game || game.status !== "waiting") return;

  const humanCount = game.players.filter((p) => !p.isBot).length;
  const botCount   = game.players.filter((p) => p.isBot).length;
  const totalNeed  = Math.max(minPlayers, 2) - humanCount - botCount;

  const usedNames = new Set(game.players.map((p) => p.displayName));
  const newBots = [];

  for (let i = 0; i < Math.max(0, totalNeed); i++) {
    const botInfo = pickBot(usedNames);
    usedNames.add(botInfo.name);
    newBots.push({
      isBot: true,
      displayName: botInfo.name,
      avatar: botInfo.avatar,
      isReady: true,
    });
  }

  if (newBots.length > 0) {
    await RapidFireGame.updateOne({ gameCode }, { $push: { players: { $each: newBots } } });
  }

  await RapidFireGame.updateOne(
    { gameCode },
    { $set: { status: "playing", startedAt: new Date(), currentQuestion: -1 } }
  );

  const updatedGame = await RapidFireGame.findOne({ gameCode })
    .select("-questions")
    .lean();

  io.to(gameCode).emit("rf:game_start", {
    players: updatedGame.players.map((p) => ({
      id: String(p._id),
      displayName: p.displayName,
      avatar: p.avatar,
      isBot: p.isBot,
      isHost: p.isHost,
    })),
    totalQuestions: updatedGame.totalQuestions,
    timePerQuestion: updatedGame.timePerQuestion,
  });

  // Small delay then first question
  const t = setTimeout(() => advanceQuestion(io, gameCode), 1500);
  setGameTimer(gameCode, "countdownTimer", t);
};

// ─── Socket Event Handlers ────────────────────────────────────

export const initRapidFireSocket = (io) => {
  // Namespace: /rapid-fire
  const rfNs = io.of("/rapid-fire");

  // Auth middleware on namespace
  rfNs.use((socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;
    if (!token) {
      // Allow guests — they'll have limited access (join but must be logged in)
      socket.userData = null;
      return next();
    }
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.userData = decoded;
      next();
    } catch {
      socket.userData = null;
      next();
    }
  });

  rfNs.on("connection", (socket) => {
    const user = socket.userData;
    const trustedUserId = getTrustedUserId(user);
    console.log(`⚡ [RapidFire] Connected: ${socket.id} | User: ${trustedUserId || "guest"}`);

    // ── JOIN ROOM ──
    socket.on("rf:join", async ({ gameCode, displayName }) => {
      try {
        const code = gameCode?.toUpperCase();
        if (!code) return socket.emit("rf:error", { message: "Invalid game code" });

        const game = await RapidFireGame.findOne({ gameCode: code })
          .select("-questions")
          .lean();

        if (!game) return socket.emit("rf:error", { message: "Game not found or expired" });
        if (game.status === "finished") return socket.emit("rf:error", { message: "Game already ended" });

        // Check if already in game
        const existingPlayer = trustedUserId
          ? game.players.find((p) => String(p.userId) === String(trustedUserId))
          : null;

        // ── RECONNECT to in-progress game (arena page re-join after navigation) ──
        if (game.status === "playing") {
          if (!existingPlayer) {
            return socket.emit("rf:error", { message: "Game already started" });
          }

          // Existing player reconnecting — update socket ID and re-join room
          await RapidFireGame.updateOne(
            { gameCode: code, "players.userId": trustedUserId },
            { $set: { "players.$.socketId": socket.id, "players.$.isConnected": true } }
          );
          socket.join(code);
          socket.gameCode = code;
          socket.playerId = trustedUserId;

          await emitGameState(socket, game, trustedUserId);

          // Fetch and send the current question so the player doesn't miss it
          const gameWithQ = await fetchGameWithQuestions(code);
          const currentIdx = gameWithQ?.currentQuestion ?? -1;
          if (currentIdx >= 0 && gameWithQ?.questions?.[currentIdx]) {
            const q = gameWithQ.questions[currentIdx];
            socket.emit("rf:question", {
              index: currentIdx,
              total: gameWithQ.totalQuestions,
              text: q.text,
              image: q.image || "",
              options: q.options,
              subject: q.subject || "",
              timeLimit: gameWithQ.timePerQuestion,
            });
          }
          return;
        }

        if (game.players.filter((p) => !p.isBot).length >= game.maxPlayers)
          return socket.emit("rf:error", { message: "Room is full" });

        if (!existingPlayer) {
          if (!trustedUserId) return socket.emit("rf:error", { message: "Login required to play" });

          const name = displayName || user.name || user.displayName || "Student";
          const avatarEmoji = user.avatar || "🎓";

          await RapidFireGame.updateOne(
            { gameCode: code },
            {
              $push: {
                players: {
                  userId: trustedUserId,
                  displayName: name.slice(0, 40),
                  avatar: avatarEmoji,
                  socketId: socket.id,
                  isConnected: true,
                  isReady: false,
                  isHost: false,
                },
              },
            }
          );
        } else {
          // Reconnect — update socket id
          await RapidFireGame.updateOne(
            { gameCode: code, "players.userId": trustedUserId },
            { $set: { "players.$.socketId": socket.id, "players.$.isConnected": true } }
          );
        }

        socket.join(code);
        socket.gameCode = code;
        socket.playerId = trustedUserId;

        const updatedGame = await RapidFireGame.findOne({ gameCode: code })
          .select("-questions")
          .lean();

        await emitGameState(socket, updatedGame, trustedUserId);

        // Notify room
        rfNs.to(code).emit("rf:player_joined", {
          displayName: updatedGame.players.find((p) =>
            p.userId && String(p.userId) === String(trustedUserId)
          )?.displayName || "A student",
          playerCount: updatedGame.players.filter((p) => !p.isBot).length,
        });
      } catch (err) {
        console.error("🔥 [RapidFire] join error:", err.message);
        socket.emit("rf:error", { message: "Failed to join game" });
      }
    });

    // ── READY ──
    socket.on("rf:ready", async () => {
      try {
        const code = socket.gameCode;
        if (!code || !trustedUserId) return;

        await RapidFireGame.updateOne(
          { gameCode: code, "players.userId": trustedUserId },
          { $set: { "players.$.isReady": true } }
        );

        const game = await RapidFireGame.findOne({ gameCode: code })
          .select("-questions")
          .lean();

        const humanPlayers = game.players.filter((p) => !p.isBot);
        const allReady = humanPlayers.every((p) => p.isReady);

        rfNs.to(code).emit("rf:ready_update", {
          players: game.players.map(normalizePlayerPayload),
          allReady,
        });
      } catch (err) {
        console.error("🔥 [RapidFire] ready error:", err.message);
      }
    });

    // ── START (host only) ──
    socket.on("rf:start", async () => {
      try {
        const code = socket.gameCode;
        if (!code || !trustedUserId) return;

        const game = await RapidFireGame.findOne({ gameCode: code })
          .select("hostId status")
          .lean();

        if (!game || game.status !== "waiting") return;
        if (String(game.hostId) !== String(trustedUserId))
          return socket.emit("rf:error", { message: "Only host can start" });

        const fullGame = await RapidFireGame.findOne({ gameCode: code })
          .select("-questions")
          .lean();
        const humanPlayers = (fullGame?.players || []).filter((p) => !p.isBot);
        const allReady =
          humanPlayers.length > 0 && humanPlayers.every((p) => p.isReady);
        if (!allReady) {
          return socket.emit("rf:error", {
            message: "Wait for every player to tap Ready",
          });
        }

        rfNs.to(code).emit("rf:countdown", { seconds: 3 });

        const t = setTimeout(() => {
          startGameWithBots(rfNs, code, 2);
        }, 3000);
        setGameTimer(code, "countdownTimer", t);
      } catch (err) {
        console.error("🔥 [RapidFire] start error:", err.message);
      }
    });

    // ── ANSWER ──
    // CRIT-04: `timeMs` from the client is intentionally ignored.
    // Elapsed time is calculated server-side using `game.questionStartedAt`.
    socket.on("rf:answer", async ({ questionIndex, selectedIndex }) => {
      try {
        const code = socket.gameCode;
        if (!code || !trustedUserId) return socket.emit("rf:error", { message: "Not in a game" });

        const game = await fetchGameWithQuestions(code);
        if (!game || game.status !== "playing") return;
        if (game.currentQuestion !== questionIndex) return;

        const q = game.questions[questionIndex];
        if (!q) return;

        const player = game.players.find(
          (p) => p.userId && String(p.userId) === String(trustedUserId)
        );
        if (!player) return;

        // Prevent double-answering
        const alreadyAnswered = player.answers.some((a) => a.questionIndex === questionIndex);
        if (alreadyAnswered) return socket.emit("rf:answer_ack", { alreadyAnswered: true });

        // CRIT-04: Server-authoritative time calculation — client timeMs is discarded.
        const elapsedMs   = Date.now() - new Date(game.questionStartedAt).getTime();
        const elapsedSecs = Math.min(elapsedMs, game.timePerQuestion * 1000) / 1000;

        const isCorrect = selectedIndex === q.correctIndex;
        const points = calcPoints(isCorrect, elapsedSecs, game.timePerQuestion);

        await RapidFireGame.updateOne(
          { gameCode: code, "players.userId": trustedUserId },
          {
            $push: {
              "players.$.answers": {
                questionIndex,
                selectedIndex,
                isCorrect,
                timeMs: Math.round(elapsedMs),
                points,
              },
            },
            $inc: { "players.$.score": points },
            ...(isCorrect
              ? { $inc: { "players.$.streak": 1 } }
              : { $set: { "players.$.streak": 0 } }),
          }
        );

        // Send answer result to this player
        socket.emit("rf:answer_result", {
          questionIndex,
          isCorrect,
          correctIndex: q.correctIndex,
          explanation: q.explanation || "",
          points,
          selectedIndex,
          elapsedMs: Math.round(elapsedMs),
        });

        // Broadcast updated leaderboard
        const updatedGame = await RapidFireGame.findOne({ gameCode: code })
          .select("-questions")
          .lean();
        const leaderboard = buildLeaderboard(updatedGame.players);
        rfNs.to(code).volatile.emit("rf:leaderboard", { leaderboard });
      } catch (err) {
        console.error("🔥 [RapidFire] answer error:", err.message);
      }
    });

    // ── CHAT ──
    socket.on("rf:chat", async ({ text }) => {
      try {
        const code = socket.gameCode;
        if (!code || !trustedUserId) return;
        if (!text || typeof text !== "string" || text.trim().length === 0) return;

        const game = await RapidFireGame.findOne({ gameCode: code })
          .select("hostId adminControl players")
          .lean();
        if (!game) return;

        const player = game.players.find(
          (p) => p.userId && String(p.userId) === String(trustedUserId)
        );
        if (!player) return;

        const isHost = String(game.hostId) === String(trustedUserId);
        const isAdmin = (game.adminControl || []).some((id) => String(id) === String(trustedUserId));
        const role = isAdmin ? "admin" : isHost ? "host" : "player";

        // Only host + admins can chat (or change this to allow all)
        if (role === "player") return;

        const msg = {
          senderId: trustedUserId,
          senderName: player.displayName,
          text: text.trim().slice(0, 300),
          role,
          timestamp: new Date(),
        };

        await RapidFireGame.updateOne(
          { gameCode: code },
          { $push: { chatMessages: msg }, $slice: { chatMessages: -50 } }
        );

        rfNs.to(code).emit("rf:chat_message", msg);
      } catch (err) {
        console.error("🔥 [RapidFire] chat error:", err.message);
      }
    });

    // ── DISCONNECT ──
    socket.on("disconnect", async () => {
      try {
        const code = socket.gameCode;
        if (!code || !trustedUserId) return;

        await RapidFireGame.updateOne(
          { gameCode: code, "players.userId": trustedUserId },
          { $set: { "players.$.isConnected": false } }
        );

        rfNs.to(code).emit("rf:player_left", {
          userId: String(trustedUserId),
          displayName: "A player",
        });
      } catch (_) {}
    });
  });

  console.log("⚡ [RapidFire] Socket namespace /rapid-fire initialized");
};
