import * as bankService from "./bank.service.js";
import { sanitizeForStudent } from "../exam/exam.sanitizer.js"; // Reuse Sanitizer
import redis from "../../config/redis.js";
import { isStaffAdmin } from "../../middleware/authMiddleware.js";

export const getBank = async (req, res) => {
    const isAdmin = isStaffAdmin(req.user);
    try {
        const bank = await bankService.getBankData(req.params.id, isAdmin);
        if (!bank) return res.status(404).json({ error: "Not Found" });

        res.json({ success: true, bank: isAdmin ? bank : sanitizeForStudent(bank) });
    } catch (e) { res.status(500).json({ error: "Server Error" }); }
};

export const updateBank = async (req, res) => {
    try {
        // ... (Smart Update Logic can be placed here or in service)
        const updated = await bankService.updateBankData(req.params.id, req.body);
        
        // Simple Cache Clear
        if (redis) {
            const keys = await redis.keys(`*bank:${req.params.id}*`);
            if (keys.length) await redis.del(keys);
        }
        res.json({ success: true, bank: updated });
    } catch (e) { res.status(500).json({ error: e.message }); }
};

export const getAllBanks = async (req, res) => {
    try {
        const banks = await bankService.listBanks();
        res.json({ success: true, banks });
    } catch (e) { res.status(500).json({ error: "Fetch Failed" }); }
};

export const deleteBank = async (req, res) => {
    try {
        await bankService.deleteBankData(req.params.id);
        res.json({ success: true, message: "Deleted" });
    } catch (e) { res.status(500).json({ error: "Delete Failed" }); }
};
