import mongoose from "mongoose";

const userSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    mobile: { type: String, required: true },
    password: { type: String, required: true },  
    userType: { type: String, default: "Student" },
    courseName: String,
    instituteName: String,
    state: String,
    district: String,
    pinCode: String,
    country: { type: String, default: "India" },
  },
  { timestamps: true }
);

const User = mongoose.model("User", userSchema);
export default User;
