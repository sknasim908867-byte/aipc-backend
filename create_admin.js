/**
 * Admin user bootstrap — reads credentials from environment only (never commit secrets).
 *
 * Requirements:
 *   - MONGO_URI in .env
 *   - ADMIN_EMAIL, ADMIN_PASSWORD (strong password, see validateStrongPassword)
 *   - Optional: ADMIN_NAME (default "Site Admin")
 *
 * Run from repo root:
 *   cd "aipc backend"
 *   node create_admin.js
 *
 * Generate a strong password (example):
 *   node -e "console.log(require('crypto').randomBytes(18).toString('base64url') + 'Aa1!')"
 */
import 'dotenv/config';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import User from './models/userModel.js';

const MONGO_URI = process.env.MONGO_URI;

function validateStrongPassword(p) {
    if (typeof p !== 'string' || p.length < 16) {
        return 'Password must be at least 16 characters.';
    }
    // Long hex digests (e.g. SHA-1/SHA-256 style) — high entropy, acceptable as secrets
    if (p.length >= 40 && /^[a-f0-9]+$/i.test(p)) {
        return null;
    }
    const hasUpper = /[A-Z]/.test(p);
    const hasLower = /[a-z]/.test(p);
    const hasDigit = /\d/.test(p);
    const hasSpecial = /[!@#$%^&*()_+\-=[\]{}|;:,.?/]/.test(p);
    const classes = [hasUpper, hasLower, hasDigit, hasSpecial].filter(Boolean).length;
    if (classes < 3) {
        return 'Use at least 3 of: uppercase, lowercase, digits, special characters (!@#$…).';
    }
    return null;
}

async function createAdmin() {
    const emailRaw = process.env.ADMIN_EMAIL?.trim();
    const password = process.env.ADMIN_PASSWORD;
    const name = (process.env.ADMIN_NAME || 'Site Admin').trim();

    if (!MONGO_URI) {
        console.error('❌ MONGO_URI is not set in .env');
        process.exit(1);
    }
    if (!emailRaw || !password) {
        console.error('❌ Set ADMIN_EMAIL and ADMIN_PASSWORD in .env before running this script.');
        console.error('   Example: ADMIN_EMAIL=you@domain.com  ADMIN_PASSWORD=<strong-secret-16+chars>');
        process.exit(1);
    }

    const email = emailRaw.toLowerCase();
    const pwdErr = validateStrongPassword(password);
    if (pwdErr) {
        console.error('❌ Weak password:', pwdErr);
        process.exit(1);
    }
    if (name.length < 3) {
        console.error('❌ ADMIN_NAME must be at least 3 characters (schema requirement).');
        process.exit(1);
    }

    const emailOk =
        /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\.[a-zA-Z]{2,}$/.test(email);
    if (!emailOk) {
        console.error('❌ ADMIN_EMAIL is not accepted by the User schema.');
        console.error('   Use a full address, e.g. admin@yourdomain.com (not just "admin" or missing domain).');
        console.error(`   Current value (len=${emailRaw.length}): ${JSON.stringify(emailRaw)}`);
        process.exit(1);
    }

    console.log('🔗 Connecting to MongoDB...');
    await mongoose.connect(MONGO_URI);
    console.log('✅ Connected.');

    let user = await User.findOne({ email }).select('+password');

    if (user) {
        user.password = password;
        user.role = 'admin';
        user.name = name;
        user.authSource = 'local';
        user.isProfileComplete = true;
        user.isBanned = false;
        user.isVerified = true;
        await user.save();
        console.log('✅ Existing user updated: admin role + new password hash.');
    } else {
        await User.create({
            userId: `user_${uuidv4().split('-')[0]}`,
            name,
            email,
            password,
            role: 'admin',
            authSource: 'local',
            isProfileComplete: true,
            isBanned: false,
            isVerified: true,
        });
        console.log('✅ New admin user created.');
    }

    console.log(`   Email: ${email}`);
    console.log('   Password: (the value you set in ADMIN_PASSWORD — keep it secret; do not commit .env)');

    await mongoose.disconnect();
    console.log('🔌 Disconnected. You can log in at the admin panel with this email and password.');
    process.exit(0);
}

createAdmin().catch((err) => {
    console.error('❌ Error:', err.message);
    process.exit(1);
});
