/**
 * 🔐 CBT SANITIZER MODULE
 * Ensures no answer leakage to frontend.
 */
export const sanitizeForStudent = (data) => {
    if (!data) return null;

    const cleanQuestion = (q) => {
        if (!q || !q._id) return null;
        return {
            _id: q._id.toString(), // Fix: Type consistency
            text: q.text || "Text Missing",
            textHindi: q.textHindi || "",
            image: q.image || "",
            type: q.type || "MCQ",
            topic: q.topic || "General",
            difficulty: q.difficulty || "Medium",
            options: (q.options || []).map(o => ({
                id: o.id,
                text: o.text || "",
                textHindi: o.textHindi || "",
                image: o.image || ""
            }))
        };
    };

    // Case: Array (Practice Batch)
    if (Array.isArray(data)) return data.map(cleanQuestion).filter(Boolean);

    // Case: Single Bank Object
    return {
        _id: data._id ? data._id.toString() : "",
        title: data.title,
        slug: data.slug,
        config: data.config,
        sections: (data.sections || []).map(s => ({
            name: s.name,
            instructions: s.instructions,
            questions: (s.questions || []).map(cleanQuestion).filter(Boolean)
        }))
    };
};
