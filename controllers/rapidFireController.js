/**
 * ============================================================
 * 🔥 RAPID FIRE CONTROLLER — REST API Layer
 * ============================================================
 * Handles game creation, joining, feed publishing, leaderboard
 * Optimized for 50k+ users, Redis-backed for low latency
 * ============================================================
 */

import mongoose from "mongoose";
import crypto from "crypto";
import { promisify } from "util";
import { gzip, gunzip } from "zlib";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import RapidFireGame, { BOT_POOL } from "../models/RapidFireGame.js";
import QuestionBank from "../models/QuestionBank.js";
import User from "../models/userModel.js";
import HybridCache from "../config/cacheConfig.js";

// ─── R2 Cloud Storage (same setup as bankController) ─────────
const isCloudEnabled = process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY;
const r2 = isCloudEnabled ? new S3Client({
  region: "auto",
  endpoint: process.env.R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
  },
}) : null;

const gunzipAsync = promisify(gunzip);

const decompressFromR2 = async (buffer) => {
  try {
    const decompressed = await gunzipAsync(buffer);
    return JSON.parse(decompressed.toString("utf-8"));
  } catch {
    return JSON.parse(buffer.toString("utf-8"));
  }
};

const fetchQuestionsFromR2 = async (fileUrl) => {
  if (!r2) throw new Error("R2 not configured.");
  const keyMatch = fileUrl.match(/banks\/[^/?#]+\.json(\.gz)?/);
  if (!keyMatch) throw new Error(`Cannot extract R2 key from fileUrl: ${fileUrl}`);
  const fileKey = keyMatch[0];

  const response = await r2.send(new GetObjectCommand({
    Bucket: process.env.R2_BUCKET_NAME,
    Key: fileKey,
  }));

  const chunks = [];
  for await (const chunk of response.Body) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const rawBuffer = Buffer.concat(chunks);
  return decompressFromR2(rawBuffer);
};

// ─── Helpers ─────────────────────────────────────────────────

const generateGameCode = () =>
  crypto.randomBytes(3).toString("hex").toUpperCase(); // e.g. "A3F9C2"

/**
 * Pick N random questions from bank, shuffle options, record correct index
 */
const prepareQuestions = (rawQuestions, count = 10) => {
  const shuffled = [...rawQuestions].sort(() => Math.random() - 0.5).slice(0, count);

  return shuffled.map((q) => {
    const opts = (q.options || []).slice(0, 4);
    const correctText = opts.find((o) => o.isCorrect)?.text || "";
    // Shuffle options so correct isn't always at same index
    const shuffledOpts = [...opts].sort(() => Math.random() - 0.5);
    const correctIndex = shuffledOpts.findIndex((o) => o.text === correctText);

    return {
      originalId: q._id,
      text: q.text || "",
      image: q.image || "",
      options: shuffledOpts.map((o) => ({ text: o.text || "", image: o.image || "" })),
      correctIndex: correctIndex >= 0 ? correctIndex : 0,
      explanation: q.options?.find((o) => o.isCorrect)?.explanation || q.explanation || "",
      subject: q.subject || "",
    };
  });
};

// ─── Controller Functions ─────────────────────────────────────

/**
 * POST /api/v1/rapid-fire/create
 * Create a new game room from a question bank
 */
export const createGame = async (req, res) => {
  try {
    const { bankId, maxPlayers = 10, timePerQuestion = 15, totalQuestions = 10 } = req.body;
    const hostUser = req.user;

    if (!bankId) return res.status(400).json({ success: false, message: "bankId required" });

    // Fetch bank with questions (including isCorrect which is select:false)
    const bank = await QuestionBank.findById(bankId)
      .select("+questions.options.isCorrect +questions.options.explanation +sections.questions.options.isCorrect +sections.questions.options.explanation")
      .lean();

    if (!bank) return res.status(404).json({ success: false, message: "Bank not found" });

    // Hydrate questions from R2 if stored in cloud (fileUrl set, MongoDB questions empty)
    let allQuestions = bank.questions || [];
    if (bank.fileUrl && allQuestions.length === 0) {
      try {
        const r2Data = await fetchQuestionsFromR2(bank.fileUrl);
        allQuestions = r2Data.questions || [];
        // Also collect questions from sections if any
        if (r2Data.sections?.length) {
          r2Data.sections.forEach((sec) => {
            if (sec.questions?.length) allQuestions = allQuestions.concat(sec.questions);
          });
        }
      } catch (r2Err) {
        console.error("🔥 [RapidFire] R2 fetch failed:", r2Err.message);
        return res.status(500).json({ success: false, message: "Failed to load bank questions from cloud" });
      }
    }

    // Also collect from embedded sections (MongoDB storage)
    if (!bank.fileUrl && bank.sections?.length) {
      bank.sections.forEach((sec) => {
        if (sec.questions?.length) allQuestions = allQuestions.concat(sec.questions);
      });
    }

    if (!allQuestions.length || allQuestions.length < 4)
      return res.status(400).json({ success: false, message: "Bank needs at least 4 questions" });

    // Generate unique code
    let gameCode;
    let attempts = 0;
    do {
      gameCode = generateGameCode();
      attempts++;
      if (attempts > 10) throw new Error("Cannot generate unique game code");
    } while (await RapidFireGame.exists({ gameCode }));

    const questionsCount = Math.min(totalQuestions, allQuestions.length, 15);
    const preparedQuestions = prepareQuestions(allQuestions, questionsCount);

    const game = await RapidFireGame.create({
      gameCode,
      bankId: bank._id,
      bankTitle: bank.title,
      hostId: hostUser._id,
      maxPlayers: Math.min(Math.max(maxPlayers, 2), 30),
      timePerQuestion: Math.min(Math.max(timePerQuestion, 5), 30),
      totalQuestions: questionsCount,
      questions: preparedQuestions,
      adminControl: [hostUser._id],
      players: [{
        userId: hostUser._id,
        displayName: hostUser.name || hostUser.displayName || "Host",
        avatar: hostUser.avatar || "🎓",
        isHost: true,
        isReady: true,
      }],
    });

    // Cache game state in Redis (TTL 4h = 14400s)
    const cacheKey = `rf:game:${gameCode}`;
    await HybridCache.set(cacheKey, { status: "waiting", players: 1 }, 14400).catch(() => {});

    return res.status(201).json({
      success: true,
      gameCode,
      gameId: game._id,
      bankTitle: bank.title,
      totalQuestions: questionsCount,
      timePerQuestion,
      shareUrl: `${process.env.FRONTEND_URL || "https://aipcportal.in"}/rapid-fire/join/${gameCode}`,
    });
  } catch (err) {
    console.error("🔥 [RapidFire] createGame:", err.message);
    return res.status(500).json({ success: false, message: "Failed to create game" });
  }
};

/**
 * GET /api/v1/rapid-fire/join/:gameCode
 * Get game info before joining
 */
export const getGameInfo = async (req, res) => {
  try {
    const { gameCode } = req.params;
    const code = gameCode?.toUpperCase();

    const game = await RapidFireGame.findOne({ gameCode: code })
      .select("-questions")
      .populate("hostId", "name displayName photoUrl userId")
      .populate("players.userId", "name displayName photoUrl userId")
      .lean();

    if (!game) return res.status(404).json({ success: false, message: "Game not found or expired" });

    if (game.status === "finished")
      return res.status(410).json({ success: false, message: "Game has already ended" });

    const humanPlayers = game.players.filter((p) => !p.isBot).length;
    const hostUser = game.hostId && typeof game.hostId === "object" ? game.hostId : null;

    const mapPlayer = (p) => {
      const u = p.userId && typeof p.userId === "object" ? p.userId : null;
      return {
        id: p._id,
        displayName: p.displayName,
        avatar: p.avatar,
        photoUrl: u?.photoUrl || "",
        isHost: p.isHost,
        isBot: p.isBot,
        isReady: p.isReady,
        score: p.score || 0,
        streak: p.streak || 0,
        correctCount: (p.answers || []).filter((a) => a.isCorrect).length,
      };
    };

    return res.json({
      success: true,
      game: {
        gameCode: game.gameCode,
        gameId: game._id,
        bankTitle: game.bankTitle,
        status: game.status,
        totalQuestions: game.totalQuestions,
        timePerQuestion: game.timePerQuestion,
        maxPlayers: game.maxPlayers,
        playerCount: humanPlayers,
        host: hostUser ? {
          userId: hostUser._id,
          displayName: hostUser.name || hostUser.displayName || "Host",
          photoUrl: hostUser.photoUrl || "",
        } : null,
        players: game.players.map(mapPlayer),
        shareUrl: `${process.env.FRONTEND_URL || "https://aipcportal.in"}/rapid-fire/join/${game.gameCode}`,
      },
    });
  } catch (err) {
    console.error("🔥 [RapidFire] getGameInfo:", err.message);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * GET /api/v1/rapid-fire/result/:gameCode
 * Get final results after game ends
 */
export const getGameResult = async (req, res) => {
  try {
    const { gameCode } = req.params;
    const game = await RapidFireGame.findOne({ gameCode: gameCode.toUpperCase() })
      .select("-questions")
      .populate("players.userId", "name displayName avatar _id")
      .lean();

    if (!game) return res.status(404).json({ success: false, message: "Game not found" });

    const leaderboard = [...game.players]
      .sort((a, b) => b.score - a.score || a.rank - b.rank)
      .map((p, i) => ({
        rank: i + 1,
        displayName: p.displayName,
        avatar: p.avatar,
        score: p.score,
        userId: p.userId?._id || null,
        isBot: p.isBot,
        answers: p.answers.length,
        correctCount: p.answers.filter((a) => a.isCorrect).length,
        avgTimeMs: p.answers.length
          ? Math.round(p.answers.reduce((acc, a) => acc + a.timeMs, 0) / p.answers.length)
          : 0,
      }));

    return res.json({
      success: true,
      gameCode: game.gameCode,
      bankTitle: game.bankTitle,
      status: game.status,
      leaderboard,
      totalQuestions: game.totalQuestions,
      feedPublished: game.feedPublished,
      startedAt: game.startedAt,
      endedAt: game.endedAt,
    });
  } catch (err) {
    console.error("🔥 [RapidFire] getGameResult:", err.message);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * POST /api/v1/rapid-fire/publish/:gameCode
 * Publish game results to the social feed
 */
export const publishToFeed = async (req, res) => {
  try {
    const { gameCode } = req.params;
    const { message } = req.body;
    const userId = req.user._id;

    const game = await RapidFireGame.findOne({ gameCode: gameCode.toUpperCase() })
      .select("-questions")
      .lean();

    if (!game) return res.status(404).json({ success: false, message: "Game not found" });
    if (game.status !== "finished") return res.status(400).json({ success: false, message: "Game not finished yet" });
    if (game.feedPublished) return res.status(409).json({ success: false, message: "Already published" });

    // Mark as published
    await RapidFireGame.updateOne(
      { gameCode: gameCode.toUpperCase() },
      { $set: { feedPublished: true } }
    );

    // Invalidate feed cache
    await HybridCache.del(`feed:page:1`).catch(() => {});

    return res.json({ success: true, message: "Published to feed!" });
  } catch (err) {
    console.error("🔥 [RapidFire] publishToFeed:", err.message);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * GET /api/v1/rapid-fire/leaderboard
 * All-time rapid fire leaderboard
 */
export const getGlobalLeaderboard = async (req, res) => {
  const cacheKey = "rf:global:leaderboard";
  try {
    const cached = await HybridCache.get(cacheKey).catch(() => null);
    if (cached) return res.json({ success: true, leaderboard: cached, cached: true });

    // Player names from finished games only — no User $lookup (avoids ObjectId/type mismatches).
    const pipeline = [
      { $match: { status: "finished" } },
      { $unwind: "$players" },
      {
        $match: {
          "players.isBot": false,
          "players.userId": { $exists: true, $nin: [null, ""] },
        },
      },
      {
        $group: {
          _id: "$players.userId",
          displayName: { $first: "$players.displayName" },
          avatar: { $first: "$players.avatar" },
          totalScore: { $sum: { $ifNull: ["$players.score", 0] } },
          gamesPlayed: { $sum: 1 },
          wins: { $sum: { $cond: [{ $eq: ["$players.rank", 1] }, 1, 0] } },
        },
      },
      { $sort: { totalScore: -1 } },
      { $limit: 50 },
      {
        $project: {
          _id: 0,
          userId: "$_id",
          displayName: { $ifNull: ["$displayName", "Player"] },
          avatar: { $ifNull: ["$avatar", "🎓"] },
          totalScore: 1,
          gamesPlayed: 1,
          wins: 1,
        },
      },
    ];

    const leaderboard = await RapidFireGame.aggregate(pipeline).exec();

    await HybridCache.set(cacheKey, leaderboard, 300).catch(() => {}); // 5 min cache

    return res.json({ success: true, leaderboard: Array.isArray(leaderboard) ? leaderboard : [] });
  } catch (err) {
    console.error("🔥 [RapidFire] getGlobalLeaderboard:", err?.message, err?.stack);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * POST /api/v1/rapid-fire/follow/:targetUserId
 * Follow a player from the results screen
 */
export const followPlayer = async (req, res) => {
  try {
    const { targetUserId } = req.params;
    const me = req.user._id;

    if (String(me) === String(targetUserId))
      return res.status(400).json({ success: false, message: "Cannot follow yourself" });

    const [myUser, target] = await Promise.all([
      User.findById(me).select("following"),
      User.exists({ _id: targetUserId }),
    ]);

    if (!myUser || !target) return res.status(404).json({ success: false, message: "User not found" });

    const alreadyFollowing = myUser.following?.some((id) => String(id) === String(targetUserId));

    if (alreadyFollowing) {
      // Unfollow
      await Promise.all([
        User.updateOne({ _id: me }, { $pull: { following: targetUserId } }),
        User.updateOne({ _id: targetUserId }, { $pull: { followers: me } }),
      ]);
      return res.json({ success: true, action: "unfollowed" });
    } else {
      // Follow
      await Promise.all([
        User.updateOne({ _id: me }, { $addToSet: { following: targetUserId } }),
        User.updateOne({ _id: targetUserId }, { $addToSet: { followers: me } }),
      ]);
      return res.json({ success: true, action: "followed" });
    }
  } catch (err) {
    console.error("🔥 [RapidFire] followPlayer:", err.message);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * GET /api/v1/rapid-fire/my-games
 * Get recent games for the logged-in user
 */
export const getMyGames = async (req, res) => {
  try {
    const userId = req.user._id;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = 10;

    const games = await RapidFireGame.find({
      "players.userId": userId,
      status: "finished",
    })
      .sort({ endedAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .select("gameCode bankTitle endedAt players totalQuestions")
      .lean();

    const result = games.map((g) => {
      const me = g.players.find((p) => String(p.userId) === String(userId));
      return {
        gameCode: g.gameCode,
        bankTitle: g.bankTitle,
        endedAt: g.endedAt,
        totalQuestions: g.totalQuestions,
        myScore: me?.score || 0,
        myRank: me?.rank || "-",
        totalPlayers: g.players.length,
      };
    });

    return res.json({ success: true, games: result, page });
  } catch (err) {
    console.error("🔥 [RapidFire] getMyGames:", err.message);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};
