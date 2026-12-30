import mongoose from "mongoose";

const taskSnapshotSchema = new mongoose.Schema(
  {
    key: { type: String, default: "latest", unique: true },
    summaryText: { type: String, default: "" },
    updatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

export const TaskSnapshot = mongoose.model("TaskSnapshot", taskSnapshotSchema);
