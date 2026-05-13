/**
 * YoloFollow — same collection as aipc-live-server `YoloFollow` (yolo_follows).
 * Used by the backend push subscriber to resolve followers of a YOLO host.
 */

import mongoose from "mongoose";

const YoloFollowSchema = new mongoose.Schema(
  {
    follower:  { type: String, required: true, index: true },
    following: { type: String, required: true, index: true },
    createdAt: { type: Date, default: Date.now, index: true },
  },
  {
    collection: "yolo_follows",
    versionKey: false,
  }
);

YoloFollowSchema.index({ follower: 1, following: 1 }, { unique: true });

export default mongoose.model("YoloFollow", YoloFollowSchema);
