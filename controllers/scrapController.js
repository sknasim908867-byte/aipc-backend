import axios from "axios";
import * as cheerio from "cheerio";
import Notification from "../models/Notification.js";
import { notifyNewJobPosted } from "../services/retentionEngine.js";

// ✅ কনফিগারেশন
const BATCH_SIZE = 50; // একসাথে ৫০টা লিংক চেক করবে
const REQUEST_DELAY = 2000; // ২ সেকেন্ড বিরতি (IP Ban আটকাতে)
const JOB_TIMEOUT = 1000 * 60 * 10; // ১০ মিনিট ম্যাক্স রান টাইম

// 🔒 গ্লোবাল লক (একসাথে ২টা ক্রন জব রান হওয়া আটকাবে)
let isJobRunning = false;

const PORTALS = [
    {
        name: "WBPSC Official",
        url: "https://psc.wb.gov.in",
        selector: "marquee a",
        baseUrl: "https://psc.wb.gov.in"
    },
    {
        name: "Karmashetra",
        url: "https://www.karmashetra.org",
        selector: ".latest-jobs a",
        baseUrl: ""
    },
    // আরও পোর্টাল যোগ করা যাবে...
];

/**
 * 🛑 HELPER: Sleep Function (Rate Limiting)
 */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 🔄 AUTO SYNC ENGINE (Memory Safe)
 */
export const triggerAutoSync = async (req, res) => {
    // 🛡️ Guard 1: Concurrency Check
    if (isJobRunning) {
        const msg = "⚠️ Job already running. Skipping trigger.";
        console.warn(msg);
        if (res) return res.status(429).json({ message: msg });
        return;
    }

    try {
        isJobRunning = true;
        console.log("🚀 Starting Job Sync Engine...");
        
        let totalNewJobs = 0;
        let totalProcessed = 0;

        // ১. পোর্টাল লুপ (Sequential for safety)
        for (const portal of PORTALS) {
            console.log(`🌐 Scraping: ${portal.name}`);
            
            try {
                // 🛑 Timeout Guard for Request
                const { data } = await axios.get(portal.url, {
                    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
                    timeout: 15000 // 15s Timeout
                });

                const $ = cheerio.load(data);
                const rawJobs = [];

                // ২. ডেটা এক্সট্রাকশন (RAM Safe Limit)
                $(portal.selector).each((i, el) => {
                    if (i >= 20) return false; // প্রতি সাইট থেকে ম্যাক্স ২০টা লেটেস্ট জব নেব (RAM Safe)
                    
                    const title = $(el).text().trim();
                    let link = $(el).attr("href");

                    if (link && !link.startsWith("http")) {
                        link = portal.baseUrl + link;
                    }

                    if (title && link) {
                        rawJobs.push({
                            title,
                            link,
                            source: portal.name,
                            category: "Latest Notification"
                        });
                    }
                });

                // ৩. বাল্ক ডাটাবেস অপারেশন (N+1 Solution)
                if (rawJobs.length > 0) {
                    const links = rawJobs.map(j => j.link);
                    
                    // DB তে যেগুলো আগে থেকেই আছে সেগুলো খুঁজে বের করা
                    const existingDocs = await Notification.find({ link: { $in: links } }).select("link").lean();
                    const existingLinks = new Set(existingDocs.map(d => d.link));

                    // নতুন জব ফিল্টার করা
                    const newJobs = rawJobs.filter(j => !existingLinks.has(j.link));

                    if (newJobs.length > 0) {
                        // 🔥 Bulk Insert (Super Fast)
                        await Notification.insertMany(newJobs, { ordered: false });
                        totalNewJobs += newJobs.length;
                        console.log(`   ✅ Added ${newJobs.length} new jobs from ${portal.name}`);

                        // 🔔 FCM alert for the first new vacancy found per portal (fire-and-forget)
                        const firstNew = newJobs[0];
                        notifyNewJobPosted({
                            title:    firstNew.title?.slice(0, 80) || "New Govt Job",
                            location: portal.name,
                            link:     firstNew.link || "/jobs",
                        }).catch(() => {});
                    }
                }

                totalProcessed++;
                
                // 🛑 Rate Limit Delay
                await sleep(REQUEST_DELAY);

            } catch (err) {
                console.error(`   ❌ Error on ${portal.name}: ${err.message}`);
                // লুপ থামবে না, পরের সাইটে যাবে
            }
        }

        console.log(`🎉 Sync Finished. Total New: ${totalNewJobs}`);

        if (res) {
            res.json({
                success: true,
                message: "Sync Completed",
                stats: { processed: totalProcessed, newJobs: totalNewJobs }
            });
        }

    } catch (error) {
        console.error("🔥 Critical Scraper Error:", error);
        if (res) res.status(500).json({ error: "Internal Server Error" });
    } finally {
        // 🔓 লক রিলিজ (সবসময় রান হবে)
        isJobRunning = false;
    }
};

// --- ম্যানুয়াল স্ক্র্যাপিং (ডেমো) ---
export const startScrape = async (req, res) => {
    res.status(501).json({ message: "Use Auto Sync instead" });
};

export const getScrapeStatus = async (req, res) => {
    res.json({ running: isJobRunning });
};
