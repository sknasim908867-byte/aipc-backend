import mongoose from "mongoose";

const notificationSchema = new mongoose.Schema({
  title: { type: String, required: true },
  link: { type: String, required: true }, // অফিসিয়াল নোটিশ লিংক
  source: { type: String, required: true }, // কোন ওয়েবসাইট থেকে নেওয়া (Credits)
  category: { type: String, default: "Govt Job" }, // WB Govt, Central, etc.
  
  // 🕒 3 দিনের অটোমেটিক এক্সপায়ারি সেটআপ
  createdAt: { 
    type: Date, 
    default: Date.now, 
    expires: 259200 // 259200 seconds = 3 Days (MongoDB Auto Delete)
  }
});

// ডুপ্লিকেট লিংক আটকানোর জন্য ইনডেক্স
notificationSchema.index({ link: 1 }, { unique: true });

const Notification = mongoose.models.Notification || mongoose.model("Notification", notificationSchema);
export default Notification;
