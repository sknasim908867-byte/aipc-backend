/**
 * ======================================================================================
 * 🛡️ TITAN ADMIN MODEL (v2025.ISOLATED)
 * ======================================================================================
 * 🎯 PURPOSE : 100% isolated admin identity — completely separate from student/user DB.
 *              Admin accounts are never mixed with the student Hybrid DB (Oracle sync).
 * ⚠️  NOTICE : Do NOT import or reference userModel here. Keep this schema independent.
 * ======================================================================================
 */

import mongoose from "mongoose";
import bcrypt from "bcryptjs";

const adminSchema = new mongoose.Schema(
    {
        name: {
            type: String,
            required: [true, "Admin name is required"],
            trim: true,
            minlength: [3, "Name must be at least 3 characters"],
            maxlength: [100, "Name cannot exceed 100 characters"]
        },

        email: {
            type: String,
            required: [true, "Email is required"],
            unique: true,
            trim: true,
            lowercase: true,
            match: [
                /^\w+([.-]?\w+)*@\w+([.-]?\w+)*(\.\w{2,3})+$/,
                "Please provide a valid email address"
            ]
        },

        password: {
            type: String,
            required: [true, "Password is required"],
            select: false,
            minlength: [8, "Admin password must be at least 8 characters"]
        },

        role: {
            type: String,
            enum: ["admin", "superadmin"],
            default: "admin"
        },

        // Granular feature-level permissions (e.g. 'manage_users', 'view_reports', 'edit_exams')
        permissions: {
            type: [String],
            default: []
        }
    },
    {
        timestamps: true,
        toJSON: { virtuals: true },
        toObject: { virtuals: true }
    }
);

// ======================================================
// HOOKS
// ======================================================

adminSchema.pre("save", async function (next) {
    if (!this.isModified("password")) return next();
    try {
        const salt = await bcrypt.genSalt(12);
        this.password = await bcrypt.hash(this.password, salt);
        next();
    } catch (err) {
        return next(err);
    }
});

// ======================================================
// INSTANCE METHODS
// ======================================================

adminSchema.methods.matchPassword = async function (enteredPassword) {
    if (!this.password) return false;
    return await bcrypt.compare(enteredPassword, this.password);
};

adminSchema.methods.isSuperAdmin = function () {
    return this.role === "superadmin";
};

adminSchema.methods.hasPermission = function (permission) {
    if (this.role === "superadmin") return true;
    return this.permissions.includes(permission);
};

// ======================================================
// INDEXES
// ======================================================

// NOTE: email index is created automatically via unique:true on the field above.
adminSchema.index({ role: 1 });

const Admin = mongoose.models.Admin || mongoose.model("Admin", adminSchema);

export default Admin;
