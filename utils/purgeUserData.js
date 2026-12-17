/**
 * Permanent removal of a user and their MongoDB + Redis footprint.
 * Used by admin DELETE /admin/users/:id (not soft-delete / anonymize).
 */
import User from '../models/userModel.js';
import Result from '../models/resultModel.js';
import UserActivity from '../models/UserActivity.js';
import BankImport from '../models/BankImport.js';
import FeedPost from '../models/FeedPost.js';
import Post from '../models/Post.js';
import SocialNotification from '../models/SocialNotification.js';
import Message from '../models/Message.js';
import StudentProgress from '../models/StudentProgress.js';
import studentProgressModel from '../models/studentProgressModel.js';
import UserKbcProgress from '../models/UserKbcProgress.js';
import PlacementProfile from '../models/PlacementProfile.js';
import PlacementApplication from '../models/PlacementApplication.js';
import PlacementTask from '../models/PlacementTask.js';
import UserBehavior from '../models/UserBehavior.js';
import Story from '../models/Story.js';
import Challenge from '../models/Challenge.js';
import SupportTicket from '../models/SupportTicket.js';
import AiTutorUsageLog from '../models/AiTutorUsageLog.js';
import kbcLadderWinnerModel from '../models/kbcLadderWinnerModel.js';
import QuestionReport from '../models/QuestionReport.js';
import WalletTransaction from '../models/transactionModel.js';
import BankPurchase from '../models/BankPurchase.js';
import MarketplaceBankPurchase from '../models/MarketplaceBankPurchase.js';
import CourseEnrollment from '../models/CourseEnrollment.js';
import UserPsychProfile from '../models/UserPsychProfile.js';
import UserProfileMatrix from '../models/UserProfileMatrix.js';
import Mistake from '../models/Mistake.js';
import RapidFireGame from '../models/RapidFireGame.js';
import PkBattle from '../models/PkBattle.js';
import YoloFollow from '../models/YoloFollow.js';
import QuestionBank from '../models/QuestionBank.js';
import UserReport from '../models/UserReport.js';
import AppErrorLog from '../models/appErrorLog.model.js';
import GooglePlayPurchase from '../models/googlePlayPurchase.model.js';
import Exam from '../models/Exam.js';
import Question from '../models/Question.js';
import StudyGroup from '../models/StudyGroup.js';
import GroupMessage from '../models/GroupMessage.js';
import { detachUserFromSocialGraph } from './socialGraphCleanup.js';
import { invalidateAuthUserCache } from './authUserCache.js';
import { SecurityController } from '../middleware/authMiddleware.js';
import {
    clearActivity,
    invalidateWallet,
    invalidateUserMeta,
} from '../services/activityTracker.js';
import { getRedisClient } from '../config/redis.js';
import { REDIS_CONFIG } from '../config/redis.js';

async function safeDelete(label, fn) {
    try {
        const r = await fn();
        const count = r?.deletedCount ?? r?.modifiedCount ?? r?.n ?? 0;
        return { label, ok: true, count };
    } catch (e) {
        console.warn(`[purgeUserData] ${label} failed:`, e?.message || e);
        return { label, ok: false, error: e?.message || String(e) };
    }
}

async function clearUserRedis(userIdStr) {
    try {
        const redis = getRedisClient('critical');
        await Promise.all([
            clearActivity(userIdStr),
            invalidateWallet(userIdStr),
            invalidateUserMeta(userIdStr),
            redis.del(`session:${userIdStr}`),
            redis.del(`user:${userIdStr}`),
            redis.del(`profile:${userIdStr}`),
            redis.del(`auth:${userIdStr}`),
            redis.del(`${REDIS_CONFIG.PREFIXES.AUTH}user:${userIdStr}`),
            redis.zrem('admin:online', userIdStr),
        ]);
    } catch (e) {
        console.warn('[purgeUserData] Redis cleanup failed:', e?.message || e);
    }
}

/**
 * @param {{ _id: import('mongoose').Types.ObjectId, userId?: string }} user
 * @returns {Promise<{ userId: string, steps: object[], userDeleted: boolean }>}
 */
export async function purgeUserData(user) {
    const oid = user._id;
    const idStr = oid.toString();
    const slug = String(user.userId || '').trim();
    const idOr = [{ studentId: idStr }];
    if (slug) idOr.push({ studentId: slug });
    const slugOr = [idStr];
    if (slug) slugOr.push(slug);

    await detachUserFromSocialGraph(idStr);

    const steps = await Promise.all([
        safeDelete('results', () => Result.deleteMany({ $or: idOr })),
        safeDelete('userActivity', () => UserActivity.deleteMany({ userId: oid })),
        safeDelete('bankImports', () => BankImport.deleteMany({ importedBy: oid })),
        safeDelete('feedPosts', () => FeedPost.deleteMany({ userId: oid })),
        safeDelete('posts', () => Post.deleteMany({ author: oid })),
        safeDelete('socialNotifications', () =>
            SocialNotification.deleteMany({ $or: [{ recipient: oid }, { sender: oid }] })
        ),
        safeDelete('messages', () =>
            Message.deleteMany({ $or: [{ sender: oid }, { receiver: oid }] })
        ),
        safeDelete('studentProgress', () => StudentProgress.deleteMany({ $or: idOr })),
        safeDelete('studentProgressLegacy', () =>
            studentProgressModel.deleteMany({ $or: idOr })
        ),
        safeDelete('kbcProgress', () => UserKbcProgress.deleteMany({ userId: oid })),
        safeDelete('placementProfile', () => PlacementProfile.deleteMany({ userId: oid })),
        safeDelete('placementApplications', () =>
            PlacementApplication.deleteMany({ studentId: oid })
        ),
        safeDelete('placementTasks', () =>
            PlacementTask.deleteMany({ $or: [{ studentId: oid }, { createdBy: oid }] })
        ),
        safeDelete('userBehavior', () => UserBehavior.deleteMany({ userId: oid })),
        safeDelete('stories', () => Story.deleteMany({ userId: oid })),
        safeDelete('challengeParticipants', () =>
            Challenge.updateMany(
                { 'participants.userId': oid },
                { $pull: { participants: { userId: oid } } }
            )
        ),
        safeDelete('supportTickets', () => SupportTicket.deleteMany({ userId: oid })),
        safeDelete('aiTutorUsage', () => AiTutorUsageLog.deleteMany({ userId: oid })),
        safeDelete('kbcWinners', () => kbcLadderWinnerModel.deleteMany({ userId: oid })),
        safeDelete('questionReports', () => QuestionReport.deleteMany({ userId: oid })),
        safeDelete('walletTransactions', () => WalletTransaction.deleteMany({ userId: oid })),
        safeDelete('bankPurchases', () => BankPurchase.deleteMany({ userId: oid })),
        safeDelete('marketplacePurchases', () =>
            MarketplaceBankPurchase.deleteMany({
                $or: [{ buyerId: oid }, { sellerId: oid }],
            })
        ),
        safeDelete('courseEnrollments', () =>
            CourseEnrollment.deleteMany({ studentUserId: { $in: slugOr } })
        ),
        safeDelete('psychProfile', () => UserPsychProfile.deleteMany({ userId: oid })),
        safeDelete('profileMatrix', () => UserProfileMatrix.deleteMany({ userId: oid })),
        safeDelete('mistakes', () => Mistake.deleteMany({ userId: oid })),
        safeDelete('rapidFire', () =>
            RapidFireGame.deleteMany({
                $or: [
                    { hostId: oid },
                    { 'players.userId': oid },
                    { adminControl: oid },
                ],
            })
        ),
        safeDelete('pkBattles', () =>
            PkBattle.deleteMany({ $or: [{ challenger: oid }, { opponent: oid }] })
        ),
        safeDelete('yoloFollows', () =>
            YoloFollow.deleteMany({
                $or: [{ follower: { $in: slugOr } }, { following: { $in: slugOr } }],
            })
        ),
        safeDelete('questionBanks', () =>
            QuestionBank.deleteMany({ $or: [{ createdBy: oid }, { user: oid }] })
        ),
        safeDelete('userReports', () =>
            UserReport.deleteMany({
                $or: [{ reporterId: oid }, { reportedUserId: oid }],
            })
        ),
        safeDelete('appErrorLogs', () => AppErrorLog.deleteMany({ userId: { $in: slugOr } })),
        safeDelete('googlePlayPurchases', () => GooglePlayPurchase.deleteMany({ userId: oid })),
        safeDelete('exams', () => Exam.deleteMany({ createdBy: oid })),
        safeDelete('questions', () => Question.deleteMany({ createdBy: oid })),
        safeDelete('studyGroupsOwned', () =>
            StudyGroup.deleteMany({ 'createdBy._id': oid })
        ),
        safeDelete('studyGroupMembership', () =>
            StudyGroup.updateMany(
                { memberIds: oid },
                { $pull: { memberIds: oid, memberSnapshots: { _id: oid } } }
            )
        ),
        safeDelete('groupMessages', () =>
            GroupMessage.deleteMany({ 'sender._id': oid })
        ),
    ]);

    SecurityController.banUser(idStr);
    SecurityController.clearTokenRevocation(idStr);
    invalidateAuthUserCache(idStr);

    await clearUserRedis(idStr);

    const del = await User.deleteOne({ _id: oid });
    const userDeleted = del.deletedCount === 1;

    return { userId: idStr, steps, userDeleted };
}
