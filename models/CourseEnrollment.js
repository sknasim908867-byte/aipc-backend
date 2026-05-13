/**
 * Optional course/batch → student mapping for CLASSROOM_LIVE FCM targeting.
 * Populate via your admin/API flows; absent rows simply yield no pushes.
 */

import mongoose from "mongoose";

const CourseEnrollmentSchema = new mongoose.Schema(
  {
    studentUserId: { type: String, required: true, index: true },
    courseId:      { type: String, default: null, index: true },
    batchId:       { type: String, default: null, index: true },
  },
  {
    collection: "course_enrollments",
    timestamps: true,
  },
);

CourseEnrollmentSchema.index({ courseId: 1, studentUserId: 1 });
CourseEnrollmentSchema.index({ batchId: 1, studentUserId: 1 });

export default mongoose.models.CourseEnrollment ||
  mongoose.model("CourseEnrollment", CourseEnrollmentSchema);
