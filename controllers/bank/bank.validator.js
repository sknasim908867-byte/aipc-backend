export const validateBankPayload = (req, res, next) => {
    const { title, questions, sections } = req.body;
    if (!title && !questions && !sections) {
        return res.status(400).json({ error: "Invalid Payload: Missing core data" });
    }
    next();
};
