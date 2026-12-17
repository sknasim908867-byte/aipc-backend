import axios from "axios";

const exam = process.argv[2] || "Railway Group D";
const queries = [
    `${exam} admit card notification India`,
    `${exam} exam date result syllabus 2026`,
    `RRB ${exam.replace(/railway\s*/i, "")} notification 2026`,
];

for (const q of queries) {
    try {
        const res = await axios.get("https://www.bing.com/news/search", {
            params: { q, format: "rss" },
            timeout: 15000,
            headers: { "User-Agent": "AIPC-ExamBrief/1.0" },
        });
        const raw = String(res.data || "");
        const matches = raw.match(/<title>(?:<!\[CDATA\[)?([^<\]]+?)(?:\]\]>)?<\/title>/gi) || [];
        console.log(`\nQ: ${q} -> ${matches.length} titles`);
        for (const m of matches.slice(0, 5)) {
            console.log(" ", m.replace(/<\/?title>/gi, "").slice(0, 100));
        }
    } catch (e) {
        console.log(`Q: ${q} FAIL`, e.message);
    }
}
