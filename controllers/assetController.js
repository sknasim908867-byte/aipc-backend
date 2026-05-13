/**
 * OTA Dynamic Asset Management — zip uploaded as raw buffer to R2 (never extracted server-side).
 */

import multer from 'multer';
import { randomBytes } from 'crypto';
import Asset from '../models/Asset.js';
import {
    uploadOtaAssetZip,
    buildOtaAssetPublicUrl,
    otaKeyFromZipUrl,
    deleteOtaAssetFromR2,
} from '../utils/storageService.js';

const MAX_ZIP_BYTES = Number(process.env.OTA_ASSET_MAX_BYTES) || 200 * 1024 * 1024;

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_ZIP_BYTES },
    fileFilter: (req, file, cb) => {
        const nameOk = /\.zip$/i.test(file.originalname || '');
        const mimeOk =
            file.mimetype === 'application/zip' ||
            file.mimetype === 'application/x-zip-compressed' ||
            file.mimetype === 'multipart/x-zip';
        if (!nameOk && !mimeOk) {
            cb(new Error('Only .zip files are allowed'));
            return;
        }
        cb(null, true);
    },
});

/** Multer middleware with error → JSON responses */
export const uploadZipMiddleware = (req, res, next) => {
    upload.single('file')(req, res, (err) => {
        if (err) {
            if (err.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({
                    success: false,
                    message: `ZIP exceeds maximum size (${Math.round(MAX_ZIP_BYTES / (1024 * 1024))}MB).`,
                });
            }
            return res.status(400).json({
                success: false,
                message: err.message || 'Invalid file upload.',
            });
        }
        next();
    });
};

function sanitizeKeyPart(name) {
    return String(name || 'asset')
        .trim()
        .slice(0, 80)
        .replace(/[^a-zA-Z0-9._-]+/g, '_')
        || 'asset';
}

/**
 * POST /admin/assets/upload
 * multipart: file, name, type (gift | branding)
 */
export const uploadAsset = async (req, res) => {
    try {
        const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
        const type = req.body?.type;
        if (!name) {
            return res.status(400).json({ success: false, message: 'Asset name is required.' });
        }
        if (type !== 'gift' && type !== 'branding') {
            return res.status(400).json({ success: false, message: 'type must be "gift" or "branding".' });
        }
        if (!req.file?.buffer) {
            return res.status(400).json({ success: false, message: 'ZIP file is required (field name: file).' });
        }

        const idPart = `${Date.now()}_${randomBytes(6).toString('hex')}`;
        const key = `ota-assets/${type}/${idPart}_${sanitizeKeyPart(name)}.zip`;

        await uploadOtaAssetZip(key, req.file.buffer);
        const zipUrl = buildOtaAssetPublicUrl(key);

        const doc = await Asset.create({ name, type, zipUrl });

        res.status(201).json({
            success: true,
            asset: {
                _id: doc._id,
                name: doc.name,
                type: doc.type,
                zipUrl: doc.zipUrl,
                createdAt: doc.createdAt,
            },
        });
    } catch (e) {
        console.error('[assetController.uploadAsset]', e);
        res.status(500).json({
            success: false,
            message: e.message || 'Failed to upload asset.',
        });
    }
};

/**
 * GET /admin/assets
 */
export const listAssets = async (req, res) => {
    try {
        const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
        let limit = parseInt(String(req.query.limit), 10);
        if (!Number.isFinite(limit) || limit < 1) limit = 20;
        limit = Math.min(500, limit);
        const skip = (page - 1) * limit;

        const assets = await Asset.find({})
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean()
            .exec();
        res.json({ success: true, assets });
    } catch (e) {
        console.error('[assetController.listAssets]', e);
        res.status(500).json({ success: false, message: 'Failed to list assets.' });
    }
};

/**
 * DELETE /admin/assets/:id
 */
export const deleteAsset = async (req, res) => {
    try {
        const { id } = req.params;
        const doc = await Asset.findById(id);
        if (!doc) {
            return res.status(404).json({ success: false, message: 'Asset not found.' });
        }

        let key;
        try {
            key = otaKeyFromZipUrl(doc.zipUrl);
        } catch (parseErr) {
            console.warn('[assetController.deleteAsset] key parse:', parseErr.message);
            return res.status(500).json({
                success: false,
                message: 'Server misconfiguration: cannot resolve R2 object key from zipUrl.',
            });
        }

        try {
            await deleteOtaAssetFromR2(key);
        } catch (r2Err) {
            console.error('[assetController.deleteAsset] R2 delete:', r2Err.message);
            return res.status(502).json({
                success: false,
                message: 'Failed to delete file from storage. Try again or check R2 configuration.',
            });
        }

        await Asset.deleteOne({ _id: doc._id });
        res.json({ success: true });
    } catch (e) {
        console.error('[assetController.deleteAsset]', e);
        res.status(500).json({ success: false, message: 'Failed to delete asset.' });
    }
};
