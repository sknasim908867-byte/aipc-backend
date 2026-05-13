import mongoose from "mongoose";
import User from "../models/userModel.js";
import AdminActionLog from "../models/AdminActionLog.js";
import { ADMIN_PERMISSION_KEYS, isValidPermissionList } from "../config/adminPermissions.js";
import { logAdminAction } from "../services/adminAuditLog.js";

function safeInt(val, def) {
    const n = parseInt(val, 10);
    return isNaN(n) || n < 1 ? def : n;
}

/**
 * GET /admin/staff — list panel accounts (admin, superadmin, subadmin).
 */
export const listStaff = async (req, res) => {
    try {
        const staff = await User.find({
            role: { $in: ["admin", "superadmin", "subadmin"] },
        })
            .select("name email role adminPermissions createdAt lastLogin")
            .sort({ createdAt: -1 })
            .lean();
        res.json({ success: true, staff, permissionKeys: ADMIN_PERMISSION_KEYS });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * POST /admin/staff — create subadmin.
 * Body: { name, email, password, permissions: string[] }
 */
export const createStaff = async (req, res) => {
    try {
        const actorRole = String(req.user?.role || "").toLowerCase();
        if (actorRole === "subadmin") {
            return res.status(403).json({
                success: false,
                message: "Sub-admins cannot create staff accounts. Only main administrators can.",
            });
        }

        const { name, email, password, permissions = [] } = req.body;
        const em = typeof email === "string" ? email.toLowerCase().trim() : "";
        if (!name || !em || !password) {
            return res.status(400).json({ success: false, message: "Name, email, and password are required." });
        }
        if (password.length < 8) {
            return res.status(400).json({ success: false, message: "Password must be at least 8 characters." });
        }
        if (!isValidPermissionList(permissions)) {
            return res.status(400).json({ success: false, message: "Invalid permissions list." });
        }

        const exists = await User.findOne({ email: em }).select("_id").lean();
        if (exists) {
            return res.status(409).json({ success: false, message: "An account with this email already exists." });
        }

        const created = await User.create({
            name: name.trim(),
            email: em,
            password,
            role: "subadmin",
            adminPermissions: permissions,
            isVerified: true,
            authSource: "local",
        });

        logAdminAction(req, "STAFF_CREATE", {
            targetId: created._id.toString(),
            email: em,
            permissions,
        });

        res.status(201).json({
            success: true,
            user: {
                id: created._id,
                name: created.name,
                email: created.email,
                role: created.role,
                adminPermissions: created.adminPermissions || [],
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * PATCH /admin/staff/:id — update subadmin permissions or password; demote via role: "student".
 */
export const updateStaff = async (req, res) => {
    try {
        const id = req.params.id;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid id." });
        }

        const target = await User.findById(id).select("+password");
        if (!target) {
            return res.status(404).json({ success: false, message: "User not found." });
        }

        if (target.role === "superadmin") {
            return res.status(403).json({ success: false, message: "Cannot modify superadmin from here." });
        }

        if (target.role === "admin" && req.user?.role !== "superadmin") {
            return res.status(403).json({ success: false, message: "Only superadmin can modify main admin accounts." });
        }

        const { permissions, password, name, role: nextRole } = req.body;

        if (name !== undefined) target.name = String(name).trim();

        if (permissions !== undefined) {
            if (!isValidPermissionList(permissions)) {
                return res.status(400).json({ success: false, message: "Invalid permissions list." });
            }
            target.adminPermissions = permissions;
        }

        if (password !== undefined && password !== "") {
            if (String(password).length < 8) {
                return res.status(400).json({ success: false, message: "Password must be at least 8 characters." });
            }
            target.password = password;
        }

        if (nextRole !== undefined) {
            const nr = String(nextRole).toLowerCase();
            if (nr === "student") {
                const actorId = req.user?._id?.toString() || req.user?.id?.toString();
                if (actorId && String(target._id) === actorId) {
                    return res.status(403).json({
                        success: false,
                        message: "You cannot remove your own admin panel access.",
                    });
                }
                target.role = "student";
                target.adminPermissions = [];
            } else if (nr === "subadmin") {
                target.role = "subadmin";
            } else {
                return res.status(400).json({
                    success: false,
                    message: "Only role changes to subadmin or student (remove access) are allowed.",
                });
            }
        }

        await target.save();

        logAdminAction(req, "STAFF_UPDATE", {
            targetId: id,
            bodyKeys: Object.keys(req.body || {}),
        });

        const fresh = await User.findById(id).select("name email role adminPermissions").lean();
        res.json({ success: true, user: fresh });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * GET /admin/audit-log — staff action log (main admins).
 */
export const getAdminAuditLog = async (req, res) => {
    try {
        const page = safeInt(req.query.page, 1);
        const limit = Math.min(safeInt(req.query.limit, 50), 200);
        const skip = (page - 1) * limit;

        const [rows, total] = await Promise.all([
            AdminActionLog.find()
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .populate("actorId", "name email")
                .lean(),
            AdminActionLog.countDocuments(),
        ]);

        res.json({
            success: true,
            logs: rows,
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
            },
        });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};

/**
 * DELETE /admin/audit-log/:id — remove one log row (main admins only; sub-admins cannot access this route).
 */
export const deleteAdminAuditLogEntry = async (req, res) => {
    try {
        const id = req.params.id;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, message: "Invalid id." });
        }
        const r = await AdminActionLog.deleteOne({ _id: id });
        if (r.deletedCount === 0) {
            return res.status(404).json({ success: false, message: "Log entry not found." });
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, message: err.message });
    }
};
