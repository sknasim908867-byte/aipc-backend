/**
 * ============================================================
 * 🔥 RAPID FIRE GAME MODEL — Real-Time Multiplayer Engine
 * ============================================================
 * Optimized for 50k+ users on 1GB VPS with Redis game state
 * ============================================================
 */

import mongoose from "mongoose";

// Bot player pool — realistic Indian student names
export const BOT_POOL = [
  { name: "Rohan⚡", avatar: "🦁" },
  { name: "Priya🌟", avatar: "🌸" },
  { name: "Arjun🔥", avatar: "🦅" },
  { name: "Neha💡", avatar: "🌺" },
  { name: "Vikram🏆", avatar: "🦊" },
  { name: "Anjali✨", avatar: "🌙" },
  { name: "Rahul🎯", avatar: "🐯" },
  { name: "Divya💎", avatar: "🦋" },
  { name: "Karan⚔️", avatar: "🐉" },
  { name: "Sneha🌈", avatar: "🦄" },
  { name: "Aman🚀", avatar: "🦸" },
  { name: "Meera🎵", avatar: "🌟" },
];

// Answer subdoc
const PlayerAnswerSchema = new mongoose.Schema({
  questionIndex: { type: Number, required: true },
  selectedIndex:  { type: Number, default: -1 },
  isCorrect:      { type: Boolean, default: false },
  timeMs:         { type: Number, default: 0 },
  points:         { type: Number, default: 0 },
}, { _id: false });

// Player subdoc
const PlayerSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  isBot:       { type: Boolean, default: false },
  displayName: { type: String, required: true, maxlength: 40 },
  avatar:      { type: String, default: "🎓" },
  socketId:    { type: String, default: null },
  isConnected: { type: Boolean, default: true },
  isHost:      { type: Boolean, default: false },
  isReady:     { type: Boolean, default: false },
  answers:     { type: [PlayerAnswerSchema], default: [] },
  score:       { type: Number, default: 0 },
  rank:        { type: Number, default: 0 },
  streak:      { type: Number, default: 0 },
  joinedAt:    { type: Date, default: Date.now },
}, { _id: true });

// Serialized question for the game (pre-shuffled, no correct answer exposed)
const GameQuestionSchema = new mongoose.Schema({
  originalId:   { type: mongoose.Schema.Types.ObjectId },
  text:         { type: String, required: true },
  image:        { type: String, default: "" },
  options:      [{ text: String, image: String }],
  correctIndex: { type: Number, required: true, select: false },
  explanation:  { type: String, default: "", select: false },
  subject:      { type: String, default: "" },
}, { _id: false });

// Chat message subdoc
const ChatMessageSchema = new mongoose.Schema({
  senderId:    { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  senderName:  { type: String, required: true },
  text:        { type: String, required: true, maxlength: 300 },
  role:        { type: String, enum: ["host", "admin", "player"], default: "player" },
  timestamp:   { type: Date, default: Date.now },
}, { _id: false });

// Main Game Schema
const RapidFireGameSchema = new mongoose.Schema({
  gameCode:    { type: String, required: true, uppercase: true, maxlength: 8 },
  bankId:      { type: mongoose.Schema.Types.ObjectId, ref: "QuestionBank", required: true },
  bankTitle:   { type: String, default: "" },
  hostId:      { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },

  status: {
    type: String,
    enum: ["waiting", "countdown", "playing", "finished"],
    default: "waiting",
  },

  // Questions (correctIndex hidden by select:false on sub-field but we pull manually when needed)
  questions:       { type: [GameQuestionSchema], default: [], select: false },
  currentQuestion: { type: Number, default: -1 },
  totalQuestions:  { type: Number, default: 10 },
  timePerQuestion: { type: Number, default: 15 },

  players: { type: [PlayerSchema], default: [] },
  maxPlayers: { type: Number, default: 10 },

  chatMessages: { type: [ChatMessageSchema], default: [] },

  // Feed publishing
  feedPublished: { type: Boolean, default: false },
  feedPostId:    { type: mongoose.Schema.Types.ObjectId, default: null },

  // Timing
  startedAt:  { type: Date, default: null },
  endedAt:    { type: Date, default: null },
  questionStartedAt: { type: Date, default: null },

  // Admin override flags
  adminPaused:  { type: Boolean, default: false },
  adminControl: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],
}, {
  timestamps: true,
  toJSON: { virtuals: true },
  toObject: { virtuals: true },
});

// TTL index: auto-delete games after 4 hours to keep DB clean
RapidFireGameSchema.index({ createdAt: 1 }, { expireAfterSeconds: 14400 });
RapidFireGameSchema.index({ gameCode: 1 }, { unique: true });
RapidFireGameSchema.index({ status: 1 });
RapidFireGameSchema.index({ hostId: 1 });

// Virtual: Human players only
RapidFireGameSchema.virtual("humanPlayers").get(function () {
  return this.players.filter((p) => !p.isBot);
});

// Virtual: Is game full
RapidFireGameSchema.virtual("isFull").get(function () {
  return this.players.length >= this.maxPlayers;
});

const RapidFireGame = mongoose.model("RapidFireGame", RapidFireGameSchema);
export default RapidFireGame;
