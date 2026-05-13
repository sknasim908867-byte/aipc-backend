/**
 * ======================================================================================
 * 🛡️ TITAN STUDENT CONTROLLER (v2025.ULTIMATE - SCALE HARDENED)
 * ======================================================================================
 * 👤 Author: AIPC Engineering Team
 * * 📋 FEATURES & SECURITY LAYER:
 * 1. 🧠 Memory Safe: .lean() queries + Field Projection
 * 2. ⚡ Caching: Redis-ready caching strategy implementation
 * 3. 🛡️ Input Guard: Strict payload validation (Size + Type)
 * 4. 🚀 Performance: Pagination + Lite Mode for Profile
 * 5. 🔒 Security: Atomic Updates + Immutable Field Protection
 * ======================================================================================
 */

const User = require("../models/User");
// const redisClient = require("../config/redis"); // Assume Redis is connected
// const Result = require("../models/Result"); 

// ==================================================================================
// 🛠️ HELPER: CACHE MANAGER (Simulated for this file)
// ==================================================================================
// In production, replace `mockCache` with real `redisClient.get/set`
const Cache = {
    get: async (key) => null, // Placeholder: await redisClient.get(key)
    set: async (key, data, ttl) => {}, // Placeholder: await redisClient.setex(key, ttl, JSON.stringify(data))
    del: async (key) => {} // Placeholder: await redisClient.del(key)
};

// ==================================================================================
// 🛠️ HELPER: INPUT VALIDATOR
// ==================================================================================
const validateProfilePayload = (data) => {
    const errors = [];
    const MAX_TEXT_LEN = 100;
    const MAX_LONG_TEXT = 300;

    if (data.fullName && data.fullName.length > MAX_TEXT_LEN) errors.push("Name too long");
    if (data.phone && !/^\+?[\d\s-]{10,15}$/.test(data.phone)) errors.push("Invalid phone format");
    
    if (data.profile) {
        if (data.profile.address && data.profile.address.length > MAX_LONG_TEXT) errors.push("Address limit exceeded");
        if (data.profile.targetExam && data.profile.targetExam.length > 200) errors.push("Too many exams selected");
        
        // Anti-Pollution Check
        const allowedKeys = ['state', 'city', 'qualification', 'institute', 'passingYear', 'targetExam', 'address', 'gender'];
        const keys = Object.keys(data.profile);
        const hasIllegal = keys.some(k => !allowedKeys.includes(k));
        if (hasIllegal) errors.push("Illegal fields detected in profile");
    }

    return errors;
};

/**
 * 🔍 GET PROFILE (Tiered Response + Caching)
 * @route GET /api/v1/student/profile?view=lite
 * @access Private
 */
const getProfile = async (req, res) => {
    const userId = req.user._id.toString();
    const isLite = req.query.view === 'lite';
    const cacheKey = `profile:${userId}:${isLite ? 'lite' : 'full'}`;

    try {
        // ⚡ 1. CACHE CHECK (Redis)
        const cachedData = await Cache.get(cacheKey);
        if (cachedData) {
            // Return cached data immediately (0ms DB Latency)
            return res.status(200).json(JSON.parse(cachedData));
        }

        // 📝 2. DB QUERY CONFIGURATION
        // 'Lite' mode projects only minimal fields to save RAM
        const projection = isLite 
            ? "name email photoUrl role isPremium" 
            : "-password -__v -loginHistory -resetPasswordToken -resetPasswordExpire";

        // 🚀 3. LEAN QUERY
        const user = await User.findById(userId)
            .select(projection)
            .lean();

        if (!user) {
            return res.status(404).json({ success: false, message: "User not found" });
        }

        // 📦 4. RESPONSE BUILDER
        // We construct a strictly typed response object to prevent internal leakage
        const responsePayload = {
            success: true,
            user: {
                _id: user._id,
                name: user.name, // Mapped from 'name'
                fullName: user.name, // Compatibility alias
                email: user.email,
                avatar: user.photoUrl,
                role: user.role,
                isPremium: user.isPremium || false,
                // Only send heavy profile data if NOT lite mode
                ...( !isLite && {
                    phone: user.phone || "",
                    walletBalance: user.walletBalance || 0,
                    profile: {
                        state: user.profile?.state || "",
                        city: user.profile?.city || "",
                        qualification: user.profile?.qualification || "",
                        institute: user.profile?.institute || "",
                        passingYear: user.profile?.passingYear || "",
                        targetExam: user.profile?.targetExam || "",
                        address: user.profile?.address || "",
                        resumeUrl: user.profile?.resumeUrl || "",
                        idProofUrl: user.profile?.idProofUrl || "",
                        gender: user.profile?.gender || ""
                    },
                    stats: {
                        mockCount: 0, // Placeholder
                        avgAccuracy: 0
                    }
                })
            }
        };

        // 💾 5. CACHE SET (TTL: 5 Minutes)
        // Cache the clean response, not the raw DB object
        await Cache.set(cacheKey, responsePayload, 300);

        res.status(200).json(responsePayload);

    } catch (error) {
        console.error(`❌ [Profile Fetch] User: ${userId} | Error: ${error.message}`);
        res.status(500).json({ success: false, message: "Server Error" });
    }
};

/**
 * ✏️ UPDATE PROFILE (Validated & Atomic)
 * @route PUT /api/v1/auth/update-profile
 * @access Private
 */
const updateProfile = async (req, res) => {
    const userId = req.user._id.toString();

    try {
        const { fullName, phone, profile } = req.body;

        // 🛡️ 1. SECURITY: Input Validation
        const validationErrors = validateProfilePayload(req.body);
        if (validationErrors.length > 0) {
            return res.status(400).json({ 
                success: false, 
                message: "Validation Failed", 
                errors: validationErrors 
            });
        }

        // 🏗️ 2. BUILD ATOMIC UPDATE QUERY
        // We construct a specific $set object. This prevents accidental overwrites
        // of fields not in the request.
        const updateOps = {};

        // Root fields
        if (fullName !== undefined) updateOps.name = fullName.trim();
        if (phone !== undefined) updateOps.phone = phone.trim();

        // Nested Profile fields (Dot Notation)
        if (profile) {
            const safeFields = ['state', 'city', 'address', 'qualification', 'institute', 'passingYear', 'targetExam', 'gender'];
            safeFields.forEach(field => {
                if (profile[field] !== undefined) {
                    updateOps[`profile.${field}`] = profile[field].trim();
                }
            });
        }

        // Check if there's anything to update
        if (Object.keys(updateOps).length === 0) {
            return res.status(200).json({ success: true, message: "Nothing to update" });
        }

        // ⚡ 3. ATOMIC WRITE
        const updatedUser = await User.findByIdAndUpdate(
            userId,
            { $set: updateOps },
            { 
                new: true, // Return updated doc
                runValidators: true, // Enforce Schema rules
                lean: true, // No hydration overhead
                select: "-password -__v -loginHistory" // Minimal return
            }
        );

        if (!updatedUser) {
            return res.status(404).json({ message: "User not found" });
        }

        // 🧹 4. CACHE INVALIDATION
        // User changed data, so we must wipe old cache entries
        await Cache.del(`profile:${userId}:lite`);
        await Cache.del(`profile:${userId}:full`);

        res.status(200).json({
            success: true,
            message: "Profile updated successfully",
            user: updatedUser
        });

    } catch (error) {
        console.error(`❌ [Profile Update] User: ${userId} | Error: ${error.message}`);
        res.status(500).json({ 
            success: false, 
            message: "Update failed. Please try again.",
            error: process.env.NODE_ENV === 'development' ? error.message : undefined
        });
    }
};

/**
 * 📊 GET MOCK HISTORY (Paginated & Optimized)
 * @route GET /api/v1/student/mock-history?page=1&limit=10
 * @access Private
 */
const getMockHistory = async (req, res) => {
    try {
        // 🔢 1. SAFE PAGINATION PARAMS
        // Force sane limits to prevent Memory DoS
        let page = Math.abs(parseInt(req.query.page)) || 1;
        let limit = Math.abs(parseInt(req.query.limit)) || 10;
        if (limit > 50) limit = 50; // Cap max limit per request
        const skip = (page - 1) * limit;

        // 🏗️ 2. DB QUERY (Placeholder Logic)
        // When connecting Result model, ensure .lean() and index usage.
        /*
        const query = { student: req.user._id };
        const history = await Result.find(query)
            .select("score accuracy efficiency date examTitle") // Select only needed fields
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean();
        const totalDocs = await Result.countDocuments(query);
        */

        // ⚠️ FAKE DATA GENERATOR (For Frontend Testing)
        const mockData = [
            { id: 101, exam: "AIIMS Mock 1", accuracy: 85, efficiency: 90, date: "2024-02-14", score: 180 },
            { id: 102, exam: "RRB Tech", accuracy: 72, efficiency: 85, date: "2024-02-10", score: 140 },
            { id: 103, exam: "SSC CGL", accuracy: 65, efficiency: 70, date: "2024-02-05", score: 110 },
            { id: 104, exam: "Physics Test", accuracy: 90, efficiency: 95, date: "2024-01-28", score: 195 },
            { id: 105, exam: "Bio Test 2", accuracy: 88, efficiency: 80, date: "2024-01-20", score: 175 }
        ];

        // Simulate pagination on fake data
        const paginatedData = mockData.slice(skip, skip + limit);

        res.status(200).json({
            success: true,
            count: paginatedData.length,
            total: mockData.length,
            pagination: {
                page,
                limit,
                totalPages: Math.ceil(mockData.length / limit)
            },
            history: paginatedData
        });

    } catch (error) {
        console.error("❌ [History Fetch] Error:", error);
        res.status(500).json({ success: false, message: "Could not fetch history" });
    }
};

/**
 * 📤 UPLOAD METADATA (Secure Linker)
 * @route POST /api/v1/student/upload
 * @access Private
 */
const uploadMetadata = async (req, res) => {
    const userId = req.user._id.toString();

    try {
        // 🛡️ 1. VALIDATION
        if (!req.file) {
            return res.status(400).json({ message: "No file uploaded" });
        }

        const { type } = req.body; 
        if (!['resume', 'id'].includes(type)) {
            return res.status(400).json({ message: "Invalid upload type. Use 'resume' or 'id'." });
        }

        // 🔗 2. URL CONSTRUCTION
        // In production, use CDN/S3 URL logic here
        const fileUrl = `${req.protocol}://${req.get("host")}/uploads/${req.file.filename}`;

        // ⚡ 3. ATOMIC UPDATE
        const updateField = {};
        if (type === 'resume') updateField["profile.resumeUrl"] = fileUrl;
        else if (type === 'id') updateField["profile.idProofUrl"] = fileUrl;

        await User.findByIdAndUpdate(
            userId, 
            { $set: updateField },
            { new: true } // Just to confirm write
        );

        // 🧹 4. CACHE INVALIDATION
        await Cache.del(`profile:${userId}:full`);

        res.status(200).json({
            success: true,
            message: "File linked successfully",
            url: fileUrl
        });

    } catch (error) {
        console.error(`❌ [Upload Link] User: ${userId} | Error: ${error.message}`);
        res.status(500).json({ message: "Upload linking failed" });
    }
};

module.exports = { 
    getProfile, 
    updateProfile, 
    getMockHistory, 
    uploadMetadata 
};
