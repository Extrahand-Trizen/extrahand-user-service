import { Response, Request } from 'express';
import mongoose from 'mongoose';
import { ProfileService } from '../services/ProfileService';
import { PrivacyService } from '../services/PrivacyService';
import Profile, { IProfile } from '../models/Profile';
import { getKycSessionModel } from '../models/KycSession';
import { AuthenticatedRequest } from '../types';
import logger from '../config/logger';
import { validateEnv } from '../config/env';
import EmailVerificationService from '../services/EmailVerificationService';
import { VerificationBadgeService } from '../services/verificationBadgeService';
import { VerificationType } from '../types/badge';
import { MainAdminNotificationClient } from '../clients/MainAdminNotificationClient';
import {
  ensureDemoVerificationProfile,
  mergeReviewBypassProfile,
} from '../utils/reviewBypass';
import { ReferralRecord } from '../models/ReferralRecord';
import { ReferralStatus } from '../types/referral';
import { resolveLocationServiceability } from '../constants/locations/isHardcodedSupportedLocation';
import { normalizePartnerProfileDlNumber } from '../utils/validateDrivingLicense';

type ProfileVisibilityLevel = 'public' | 'registered_users' | 'connections_only' | 'private';

const PLACEHOLDER_PROFILE_NAMES = new Set([
  'anonymous',
  'anonymous applicant',
  'assigned user',
  'helper',
  'performer',
  'partner',
  'tasker',
  'user',
  'user not found',
  'your tasker',
]);

function resolveProfileDisplayName(profile: unknown): string | undefined {
  if (!profile || typeof profile !== 'object') return undefined;

  const record = profile as Record<string, unknown>;
  const firstName = typeof record.firstName === 'string' ? record.firstName.trim() : '';
  const lastName = typeof record.lastName === 'string' ? record.lastName.trim() : '';
  const candidates = [
    record.name,
    record.fullName,
    record.displayName,
    `${firstName} ${lastName}`.trim(),
  ];
  for (const candidate of candidates) {
    const name = typeof candidate === 'string' ? candidate.trim() : '';
    if (name && !PLACEHOLDER_PROFILE_NAMES.has(name.toLowerCase())) return name;
  }

  return undefined;
}

function getPrivateProfileMessage(profile: any): string {
  const visibility = (profile?.profilePrivacy?.profileVisibility || 'registered_users') as ProfileVisibilityLevel;

  if (visibility === 'private') {
    return "This account is private. You can't view this profile.";
  }

  if (visibility === 'connections_only') {
    return 'This profile is private and visible only to connections.';
  }

  return 'This profile is private and visible only to registered users.';
}

function extractTasks(response: any): any[] {
  return response?.data || response?.tasks || response?.items || [];
}

function resolveReviewerDisplayName(review: any): string {
  const direct =
    (typeof review?.reviewerName === 'string' && review.reviewerName.trim()) ||
    (typeof review?.reviewer?.name === 'string' && review.reviewer.name.trim()) ||
    (typeof review?.reviewer?.fullName === 'string' && review.reviewer.fullName.trim()) ||
    (typeof review?.reviewer?.displayName === 'string' && review.reviewer.displayName.trim()) ||
    '';
  if (direct) return direct;

  const first =
    typeof review?.reviewer?.firstName === 'string' ? review.reviewer.firstName.trim() : '';
  const last =
    typeof review?.reviewer?.lastName === 'string' ? review.reviewer.lastName.trim() : '';
  const combined = `${first} ${last}`.trim();
  return combined || '';
}

async function hasWorkedWithTarget(viewerProfile: any, targetProfile: any): Promise<boolean> {
  try {
    const env = validateEnv();

    if (!env.TASK_SERVICE_URL || !env.SERVICE_AUTH_TOKEN) {
      return false;
    }

    if (!viewerProfile?._id || !targetProfile?._id || !viewerProfile?.uid || !targetProfile?.uid) {
      return false;
    }

    const axios = (await import('axios')).default;
    const headers = {
      'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
      'X-Service-Name': 'user-service',
    };

    const [targetAsAssignee, targetAsPoster] = await Promise.allSettled([
      axios.get(`${env.TASK_SERVICE_URL}/api/v1/tasks`, {
        params: {
          assigneeId: targetProfile._id.toString(),
          posterUid: viewerProfile.uid,
          status: 'completed',
          limit: 1,
        },
        headers,
        timeout: 5000,
      }),
      axios.get(`${env.TASK_SERVICE_URL}/api/v1/tasks`, {
        params: {
          assigneeId: viewerProfile._id.toString(),
          posterUid: targetProfile.uid,
          status: 'completed',
          limit: 1,
        },
        headers,
        timeout: 5000,
      }),
    ]);

    if (targetAsAssignee.status === 'fulfilled' && extractTasks(targetAsAssignee.value.data).length > 0) {
      return true;
    }

    if (targetAsPoster.status === 'fulfilled' && extractTasks(targetAsPoster.value.data).length > 0) {
      return true;
    }

    return false;
  } catch (error: any) {
    logger.warn('Failed to evaluate connection-only visibility', {
      error: error.message,
    });
    return false;
  }
}

async function canViewProfile(profile: any, viewerUid?: string): Promise<boolean> {
  const visibility = (profile?.profilePrivacy?.profileVisibility || 'registered_users') as ProfileVisibilityLevel;

  if (visibility === 'private') {
    if (!viewerUid) {
      return false;
    }
    return viewerUid === profile.uid;
  }

  if (visibility === 'public') {
    return true;
  }

  if (!viewerUid) {
    return false;
  }

  if (viewerUid === profile.uid) {
    return true;
  }

  if (visibility === 'registered_users') {
    return true;
  }

  const viewerProfile = await ProfileService.getProfileByUid(viewerUid);
  return hasWorkedWithTarget(viewerProfile, profile);
}

export class ProfileController {
  /** 
   * GET /api/v1/profiles/me
   */
  static async getMyProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      logger.info(`🔍 [ProfileController.getMyProfile] Request received for uid: "${uid}"`);
      logger.info(`🔍 Request Headers: ${JSON.stringify(req.headers)}`);
      
      let profile = await ProfileService.getMyProfile(uid);
      profile = await ensureDemoVerificationProfile(profile);

      // Always fetch real-time stats from task-service (not from stored profile)
      let realTimeStats: {
        totalTasks: number | undefined;
        completedTasks: number | undefined;
        postedTasks: number | undefined;
        totalReviews: number | undefined;
        rating: number | undefined;
        ratingBreakdowns: any;
      } = {
        totalTasks: undefined,
        completedTasks: undefined,
        postedTasks: undefined,
        totalReviews: undefined,
        rating: undefined,
        ratingBreakdowns: undefined
      };
      let workHistory: any[] = [];

      try {
        const env = validateEnv();
        if (env.TASK_SERVICE_URL && env.SERVICE_AUTH_TOKEN && profile._id) {
          const { statsService } = await import('../services/StatsService');
          
          // Fetch all stats real-time
          const stats = await statsService.calculateAllStats(profile._id.toString(), uid);
          
          realTimeStats = {
            totalTasks: stats.totalTasks,
            completedTasks: stats.completedTasks,
            postedTasks: stats.postedTasks,
            totalReviews: stats.totalReviews,
            rating: stats.avgRating > 0 ? Math.round(stats.avgRating * 10) / 10 : undefined,
            ratingBreakdowns: stats.ratingBreakdowns
          };

          logger.info('✅ Fetched real-time stats for my profile', {
            uid,
            stats: realTimeStats
          });

          // Fetch work history only if user has completed tasks
          if (stats.completedTasks && stats.completedTasks > 0) {
            const axios = (await import('axios')).default;
            const tasksResponse = await axios.get(
              `${env.TASK_SERVICE_URL}/api/v1/tasks`,
              {
                params: {
                  assigneeId: profile._id.toString(),
                  status: 'completed',
                  limit: 10,
                  sort: '-completedAt'
                },
                headers: {
                  'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                  'X-Service-Name': 'user-service'
                },
                timeout: 5000
              }
            );

            const tasks = tasksResponse.data?.tasks || tasksResponse.data?.data || [];
            workHistory = tasks
              .filter((task: any) => task.completedAt && task.status === 'completed')
              .map((task: any) => ({
                _id: task._id,
                title: task.title,
                category: task.category,
                completedAt: task.completedAt,
                budget: task.budget?.amount || 0
              }));

            logger.info('✅ Fetched work history for my profile', {
              uid,
              workHistoryCount: workHistory.length
            });
          } else {
            logger.info('⏭️ Skipped fetching work history (no completed tasks)', {
              uid,
              completedTasks: stats.completedTasks || 0
            });
          }
        }
      } catch (error: any) {
        logger.warn('Failed to fetch real-time stats (non-critical)', {
          uid,
          error: error.message
        });
      }

      // Ensure verification badge/tier are always present (recompute if missing so trust level reflects)
      let verificationBadge = profile.verificationBadge ?? 'none';
      let verificationTier = profile.verificationTier ?? 0;
      if (profile.verificationBadge == null || profile.verificationTier == null) {
        try {
          const badgeResult = await VerificationBadgeService.calculateVerificationBadge(uid);
          verificationBadge = badgeResult.badge;
          verificationTier = badgeResult.tier;
          // Persist so future requests have it
          await VerificationBadgeService.updateProfileBadge(uid);
        } catch (badgeErr: any) {
          logger.warn('Could not compute verification badge for profile response', { uid, err: badgeErr?.message });
        }
      }

      // Ensure savedAddresses are properly serialized
      const serializedProfile = {
        id: profile.uid,
        ...profile,
        // Override with real-time stats (fall back to stored profile values when unavailable)
        totalTasks: realTimeStats.totalTasks !== undefined ? realTimeStats.totalTasks : profile.totalTasks,
        completedTasks: realTimeStats.completedTasks !== undefined ? realTimeStats.completedTasks : profile.completedTasks,
        postedTasks: realTimeStats.postedTasks !== undefined ? realTimeStats.postedTasks : profile.postedTasks,
        totalReviews: realTimeStats.totalReviews !== undefined ? realTimeStats.totalReviews : profile.totalReviews,
        rating: realTimeStats.rating !== undefined ? realTimeStats.rating : profile.rating,
        ratingBreakdowns: realTimeStats.ratingBreakdowns,
        isAadhaarVerified: profile.isAadhaarVerified || false,
        aadhaarVerifiedAt: profile.aadhaarVerifiedAt || null,
        isPANVerified: profile.isPANVerified || false,
        panVerifiedAt: profile.panVerifiedAt || null,
        verificationBadge,
        verificationTier,
        savedAddresses: profile.savedAddresses ? profile.savedAddresses.map((addr: any) => ({
          _id: addr._id?.toString() || addr._id,
          label: addr.label,
          address: addr.address,
          coordinates: addr.coordinates,
          city: addr.city,
          state: addr.state,
          country: addr.country,
          addressDetails: addr.addressDetails,
          name: addr.name,
          phone: addr.phone,
          isDefault: addr.isDefault,
          createdAt: addr.createdAt,
        })) : [],
        workHistory: workHistory, // Include work history
      };

      const responseBody =
        mergeReviewBypassProfile(serializedProfile) ?? serializedProfile;

      res.json(responseBody);
    } catch (error: any) {
      console.error('❌ [ProfileController.getMyProfile] Error:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch profile',
      });
    }
  }

  /**
   * GET /api/v1/profiles/search
   */
  static async searchProfiles(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { q, limit = 10 } = req.query;
    const currentUserId = req.user?.uid;

    const profiles = await ProfileService.searchProfiles(
      q as string,
      parseInt(limit as string),
      currentUserId
    );

    res.json({
      success: true,
      users: profiles.map(profile => ({
        _id: profile._id,
        profileId: profile._id,
        uid: profile.uid,
        name: profile.name,
        email: profile.email,
        phone: profile.phone,
        roles: profile.roles,
        userType: profile.userType,
        skills: profile.skills,
        rating: profile.rating,
        totalReviews: profile.totalReviews,
        isVerified: profile.isVerified,
        isAadhaarVerified: profile.isAadhaarVerified,
        location: profile.location
      }))
    });
  }

  /**
   * GET /api/v1/profiles/internal/certificates/queue
   * Service-to-service certificate review queue for admin-service.
   */
  static async getInternalCertificateQueue(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const {
        uid,
        q,
        status,
        city,
        page = '1',
        limit = '20',
        onlyOwnReviewedDecisions,
        reviewerUserId,
        reviewerIdentities,
      } = req.query;
      const statusTrimmed = (status as string | undefined)?.trim();
      const normalizedStatus =
        statusTrimmed === 'pending' ||
        statusTrimmed === 'verified' ||
        statusTrimmed === 'rejected'
          ? statusTrimmed
          : undefined;
      const onlyOwnReviewed =
        String(onlyOwnReviewedDecisions || '').toLowerCase() === 'true';
      const normalizedReviewerUserId =
        (reviewerUserId as string | undefined)?.trim() || undefined;
      const normalizedReviewerIdentities = ((reviewerIdentities as string | undefined) || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);

      if (statusTrimmed && !normalizedStatus) {
        res.status(400).json({
          success: false,
          error: 'Invalid status. Allowed: pending, verified, rejected',
        });
        return;
      }

      const queue = await ProfileService.getCertificateReviewQueue({
        uid: uid as string | undefined,
        q: q as string | undefined,
        city: city as string | undefined,
        status: normalizedStatus,
        page: parseInt(page as string, 10) || 1,
        limit: parseInt(limit as string, 10) || 20,
        onlyOwnReviewedDecisions: onlyOwnReviewed,
        reviewerUserId: normalizedReviewerUserId,
        reviewerIdentities:
          normalizedReviewerIdentities.length > 0
            ? normalizedReviewerIdentities
            : undefined,
      });

      res.json({
        success: true,
        data: {
          items: queue.items,
          pagination: queue.pagination,
        },
      });
    } catch (error: any) {
      logger.error('Failed to fetch internal certificate queue', {
        error: error.message,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to fetch certificate queue',
        message: error.message,
      });
    }
  }

  /**
   * GET /api/v1/profiles/internal/stats/taskers/aadhaar-verified
   * Service-to-service stats for admin dashboard.
   */
  static async getInternalTaskerAadhaarVerifiedCount(
    _req: AuthenticatedRequest,
    res: Response
  ): Promise<void> {
    try {
      const count = await ProfileService.getTaskerAadhaarVerifiedCount();
      res.json({
        success: true,
        data: {
          taskersAadhaarVerified: count,
        },
      });
    } catch (error: any) {
      logger.error('Failed to fetch tasker Aadhaar verified count', {
        error: error.message,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to fetch tasker Aadhaar verified count',
        message: error.message,
      });
    }
  }

  /**
   * GET /api/v1/profiles/internal/stats/taskers/category-counts
   * Service-to-service helper counts grouped by category from skills.
   */
  static async getInternalTaskerCategoryCounts(
    _req: AuthenticatedRequest,
    res: Response
  ): Promise<void> {
    try {
      const categoryCounts = await ProfileService.getTaskerCategoryCountsForAdmin();
      res.json({
        success: true,
        data: {
          categories: categoryCounts.categories,
          summary: categoryCounts.summary,
        },
      });
    } catch (error: any) {
      logger.error('Failed to fetch tasker category counts', {
        error: error.message,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to fetch tasker category counts',
        message: error.message,
      });
    }
  }

  /**
   * GET /api/v1/profiles/internal/certificates/analytics
   * Aggregated certificate review metrics for admin-service (service auth).
   */
  static async getInternalCertificateAnalytics(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { from, to } = req.query;
      const defaultTo = new Date();
      const defaultFrom = new Date(defaultTo.getTime() - 30 * 24 * 60 * 60 * 1000);

      const fromDate = from ? new Date(String(from)) : defaultFrom;
      const toDate = to ? new Date(String(to)) : defaultTo;

      const analytics = await ProfileService.getCertificateReviewAnalytics({
        from: fromDate,
        to: toDate,
      });

      res.json({
        success: true,
        data: analytics,
      });
    } catch (error: any) {
      logger.error('Failed to fetch certificate analytics', {
        error: error.message,
      });
      const status = error.statusCode || 500;
      res.status(status).json({
        success: false,
        error: 'Failed to fetch certificate analytics',
        message: error.message,
      });
    }
  }

  /**
   * POST /api/v1/profiles/internal/match-users
   * Service-to-service endpoint for finding matching users
   * Called by task-service when a task is created
   * 
   * Request body:
   * {
   *   "type": "skill" | "keywords",
   *   "criteria": {
   *     "category": string (for skill matching)
   *     OR
   *     "keywords": string[] (for keyword matching)
   *   }
   * }
   * 
   * Response:
   * {
   *   "success": true,
   *   "userIds": string[],
   *   "count": number
   * }
   */
  static async matchUsers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { type, criteria } = req.body;

      if (!type || !criteria) {
        res.status(400).json({
          success: false,
          error: 'Missing type or criteria in request body'
        });
        return;
      }

      let userIds: string[] = [];

      if (type === 'skill') {
        if (Array.isArray(criteria.categories) && criteria.categories.length > 0) {
          userIds = await ProfileService.findUsersBySkillCategories(criteria.categories);
        } else if (criteria.category) {
          userIds = await ProfileService.findUsersBySkillCategory(criteria.category);
        } else {
          res.status(400).json({
            success: false,
            error: 'Missing category or categories in criteria for skill matching',
          });
          return;
        }
      } else if (type === 'nearby') {
        const longitude = Number(criteria.longitude);
        const latitude = Number(criteria.latitude);
        if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) {
          res.status(400).json({
            success: false,
            error: 'Missing or invalid longitude/latitude in criteria for nearby matching',
          });
          return;
        }
        userIds = await ProfileService.findNearbyTaskerUids({
          longitude,
          latitude,
          radiusMeters: criteria.radiusMeters,
          excludeUids: Array.isArray(criteria.excludeUids) ? criteria.excludeUids : undefined,
        });
      } else if (type === 'keywords') {
        if (!criteria.keywords || !Array.isArray(criteria.keywords)) {
          res.status(400).json({
            success: false,
            error: 'Missing or invalid keywords array in criteria for keyword matching'
          });
          return;
        }
        userIds = await ProfileService.findUsersByAnyKeyword(criteria.keywords);
      } else if (type === 'categories') {
        if (!criteria.categorySlugs || !Array.isArray(criteria.categorySlugs)) {
          res.status(400).json({
            success: false,
            error: 'Missing or invalid categorySlugs array in criteria for category matching'
          });
          return;
        }
        userIds = await ProfileService.findUsersByAnyCategory(criteria.categorySlugs);
      } else if (type === 'role') {
        if (!['customer', 'helper', 'seller'].includes(criteria.role)) {
          res.status(400).json({
            success: false,
            error: "criteria.role must be one of 'customer', 'helper', or 'seller' for role matching"
          });
          return;
        }
        userIds = await ProfileService.findUidsByAppRole(criteria.role);
      } else {
        res.status(400).json({
          success: false,
          error: `Invalid matching type: ${type}. Must be 'skill', 'nearby', 'keywords', 'categories', or 'role'`
        });
        return;
      }

      logger.info('ProfileController.matchUsers: Request processed', {
        type,
        criteriaKeys: Object.keys(criteria),
        matchedCount: userIds.length
      });

      res.json({
        success: true,
        userIds,
        count: userIds.length
      });
    } catch (error: any) {
      logger.error('ProfileController.matchUsers: Error', error);
      res.status(500).json({
        success: false,
        error: error.message || 'Internal server error'
      });
    }
  }

  /**
   * GET /api/v1/profiles/public/:uid
   */
  static async getPublicProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      const profile = await ProfileService.getProfileByUid(uid);
      const viewerUid = req.user?.uid;

      if (!(await canViewProfile(profile, viewerUid))) {
        res.status(403).json({
          success: false,
          error: 'Profile is private',
          message: getPrivateProfileMessage(profile),
          code: 'PROFILE_PRIVATE'
        });
        return;
      }

      // Always fetch real-time stats from task-service (not from stored profile)
      let realTimeStats: {
        totalTasks: number | undefined;
        completedTasks: number | undefined;
        postedTasks: number | undefined;
        cancelledTasks: number | undefined;
        totalReviews: number | undefined;
        rating: number | undefined;
        ratingBreakdowns: any;
      } = {
        totalTasks: undefined,
        completedTasks: undefined,
        postedTasks: undefined,
        cancelledTasks: undefined,
        totalReviews: undefined,
        rating: undefined,
        ratingBreakdowns: undefined
      };
      let reviews: any[] = [];
      let workHistory: any[] = [];

      try {
        const env = validateEnv();
        if (env.TASK_SERVICE_URL && env.SERVICE_AUTH_TOKEN && profile._id) {
          const { statsService } = await import('../services/StatsService');
          const stats = await statsService.calculateAllStats(profile._id.toString(), profile.uid);
          
          realTimeStats = {
            totalTasks: stats.totalTasks,
            completedTasks: stats.completedTasks,
            postedTasks: stats.postedTasks,
            cancelledTasks: stats.cancelledTasks,
            totalReviews: stats.totalReviews,
            rating: stats.avgRating > 0 ? Math.round(stats.avgRating * 10) / 10 : undefined,
            ratingBreakdowns: stats.ratingBreakdowns
          };
          
          logger.info('✅ Fetched real-time rating/reviews for public profile', {
            uid,
            stats: realTimeStats
          });

          const axios = (await import('axios')).default;

          if (stats.totalReviews && stats.totalReviews > 0) {
            try {
              const reviewsResponse = await axios.get(
                `${env.TASK_SERVICE_URL}/api/v1/reviews/user/${profile._id.toString()}`,
                {
                  headers: {
                    'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                    'X-User-Id': profile.uid,
                    'X-Service-Name': 'user-service'
                  },
                  timeout: 5000
                }
              );

              reviews = reviewsResponse.data?.data || reviewsResponse.data?.reviews || [];
            } catch (error: any) {
              logger.warn('Failed to fetch reviews for public profile', {
                uid,
                error: error.message
              });
            }
          }

          if (stats.completedTasks && stats.completedTasks > 0) {
            try {
              const tasksResponse = await axios.get(
                `${env.TASK_SERVICE_URL}/api/v1/tasks`,
                {
                  params: {
                    assigneeId: profile._id.toString(),
                    status: 'completed',
                    limit: 10,
                    sort: '-completedAt'
                  },
                  headers: {
                    'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                    'X-Service-Name': 'user-service'
                  },
                  timeout: 5000
                }
              );

              const tasks = tasksResponse.data?.tasks || tasksResponse.data?.data || [];
              workHistory = tasks
                .filter((task: any) => task.completedAt && task.status === 'completed')
                .map((task: any) => ({
                  _id: task._id,
                  title: task.title,
                  category: task.category,
                  completedAt: task.completedAt,
                  budget: task.budget?.amount || 0
                }));
            } catch (error: any) {
              logger.warn('Failed to fetch work history for public profile', {
                uid,
                error: error.message
              });
            }
          }
        }
      } catch (error: any) {
        logger.warn('Failed to fetch real-time stats for public profile', {
          uid,
          error: error.message
        });
      }

      const aboutText = (profile as any).bio || (profile.business as any)?.description || null;

      const publicProfile = {
        _id: profile._id,
        uid: profile.uid,
        name: resolveProfileDisplayName(profile),
        profession: profile.profession,
        bio: aboutText,
        roles: profile.roles,
        userType: profile.userType,
        rating: realTimeStats.rating,
        totalReviews: realTimeStats.totalReviews,
        skills: profile.skills,
        portfolio: Array.isArray((profile as any).portfolio) ? (profile as any).portfolio : [],
        photoURL: profile.photoURL || null,
        business: profile.business,
        location: profile.location ? {
          city: profile.location.addressDetails?.city,
          state: profile.location.addressDetails?.state,
          country: profile.location.addressDetails?.country
        } : null,
        isVerified: profile.isVerified,
        isAadhaarVerified: profile.isAadhaarVerified || false,
        aadhaarVerifiedAt: profile.aadhaarVerifiedAt || null,
        isEmailVerified: profile.isEmailVerified || false,
        emailVerifiedAt: profile.emailVerifiedAt || null,
        isPANVerified: profile.isPANVerified || false,
        isPanVerified: profile.isPANVerified || false,
        panVerifiedAt: profile.panVerifiedAt || null,
        maskedPan: profile.maskedPan || null,
        isBankVerified: profile.isBankVerified || false,
        bankVerifiedAt: profile.bankVerifiedAt || null,
        totalTasks: realTimeStats.totalTasks,
        completedTasks: realTimeStats.completedTasks,
        postedTasks: realTimeStats.postedTasks,
        cancelledTasks: realTimeStats.cancelledTasks,
        earnedAmount: profile.earnedAmount,
        isActive: profile.isActive,
        createdAt: profile.createdAt,
        reviews: reviews
          .filter((review: any) => Number(review?.rating) > 0)
          .map((review: any, index: number) => ({
            _id: review._id || review.id || `${review.taskId || review.reviewerId || 'review'}-${index}`,
            taskId: review.taskId,
            taskTitle: review.taskTitle || review.title || 'Task',
            reviewerId: review.reviewerId || review.reviewerUid || review.reviewer?.id || 'unknown',
            reviewerName: resolveReviewerDisplayName(review),
            reviewerPhoto: review.reviewerPhoto || review.reviewer?.photoURL || review.reviewer?.photo,
            rating: Number(review.rating) || 0,
            comment: typeof review.comment === 'string' ? review.comment : '',
            createdAt: review.createdAt || review.updatedAt || new Date().toISOString(),
          }))
          .filter((review: any) => review.rating > 0),
        workHistory: workHistory.filter((item: any) => item.title && item.title.trim() !== '')
      };

      res.json({
        success: true,
        profile: publicProfile
      });
    } catch (error: any) {
      logger.error('Error fetching public profile', {
        error: error.message
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch profile'
      });
    }
  }

  /**
   * GET /api/v1/profiles/:uid
   */
  static async getProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      const profile = await ProfileService.getProfileByUid(uid);
      const viewerUid = req.user?.uid;

      if (!(await canViewProfile(profile, viewerUid))) {
        res.status(403).json({
          success: false,
          error: 'Profile is private',
          message: getPrivateProfileMessage(profile),
          code: 'PROFILE_PRIVATE'
        });
        return;
      }

      // Always fetch real-time stats from task-service (not from stored profile)
      let realTimeStats: {
        totalTasks: number | undefined;
        completedTasks: number | undefined;
        postedTasks: number | undefined;
        totalReviews: number | undefined;
        rating: number | undefined;
        ratingBreakdowns: any;
      } = {
        totalTasks: undefined,
        completedTasks: undefined,
        postedTasks: undefined,
        totalReviews: undefined,
        rating: undefined,
        ratingBreakdowns: undefined
      };
      let reviews: any[] = [];
      let workHistory: any[] = [];

      try {
        const env = validateEnv();
        if (env.TASK_SERVICE_URL && env.SERVICE_AUTH_TOKEN && profile._id) {
          const { statsService } = await import('../services/StatsService');
          
          // Fetch all stats real-time
          const stats = await statsService.calculateAllStats(profile._id.toString(), profile.uid);
          
          realTimeStats = {
            totalTasks: stats.totalTasks,
            completedTasks: stats.completedTasks,
            postedTasks: stats.postedTasks,
            totalReviews: stats.totalReviews,
            rating: stats.avgRating > 0 ? Math.round(stats.avgRating * 10) / 10 : undefined,
            ratingBreakdowns: stats.ratingBreakdowns
          };

          logger.info('✅ Fetched real-time stats for profile', {
            uid,
            stats: realTimeStats
          });

          const axios = (await import('axios')).default;

          // Fetch reviews only if user has reviews
          if (stats.totalReviews && stats.totalReviews > 0) {
            try {
              const reviewsResponse = await axios.get(
                `${env.TASK_SERVICE_URL}/api/v1/reviews/user/${profile._id.toString()}`,
                {
                  headers: {
                    'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                    'X-User-Id': profile.uid,
                    'X-Service-Name': 'user-service'
                  },
                  timeout: 5000
                }
              );

              reviews = reviewsResponse.data?.data || reviewsResponse.data?.reviews || [];
            } catch (error: any) {
              logger.warn('Failed to fetch reviews for profile', {
                uid,
                error: error.message
              });
            }
          }

          // Fetch work history only if user has completed tasks
          if (stats.completedTasks && stats.completedTasks > 0) {
            try {
              const tasksResponse = await axios.get(
                `${env.TASK_SERVICE_URL}/api/v1/tasks`,
                {
                  params: {
                    assigneeId: profile._id.toString(),
                    status: 'completed',
                    limit: 10,
                    sort: '-completedAt'
                  },
                  headers: {
                    'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                    'X-Service-Name': 'user-service'
                  },
                  timeout: 5000
                }
              );

              const tasks = tasksResponse.data?.tasks || tasksResponse.data?.data || [];
              workHistory = tasks
                .filter((task: any) => task.completedAt && task.status === 'completed')
                .map((task: any) => ({
                  _id: task._id,
                  title: task.title,
                  category: task.category,
                  completedAt: task.completedAt,
                  budget: task.budget?.amount || 0
                }));
            } catch (error: any) {
              logger.warn('Failed to fetch work history for profile', {
                uid,
                error: error.message
              });
            }
          }

          logger.info('✅ Fetched reviews and work history for profile', {
            uid,
            reviewsCount: reviews.length,
            workHistoryCount: workHistory.length
          });
        }
      } catch (error: any) {
        logger.warn('Failed to fetch real-time stats for profile (non-critical)', {
          uid,
          error: error.message
        });
      }

      const aboutText = (profile as any).bio || (profile.business as any)?.description || null;

      const publicProfile = {
        _id: profile._id,
        uid: profile.uid,
        name: resolveProfileDisplayName(profile),
        profession: profile.profession,
        email: profile.email,
        phone: profile.phone,
        bio: aboutText,
        roles: profile.roles,
        userType: profile.userType,
        rating: realTimeStats.rating,
        totalReviews: realTimeStats.totalReviews,
        skills: profile.skills,
        portfolio: Array.isArray((profile as any).portfolio) ? (profile as any).portfolio : [],
        photoURL: profile.photoURL || null,
        location: profile.location ? {
          city: profile.location.addressDetails?.city,
          state: profile.location.addressDetails?.state,
          country: profile.location.addressDetails?.country
        } : null,
        isVerified: profile.isVerified,
        isAadhaarVerified: profile.isAadhaarVerified || false,
        aadhaarVerifiedAt: profile.aadhaarVerifiedAt || null,
        isEmailVerified: profile.isEmailVerified || false,
        emailVerifiedAt: profile.emailVerifiedAt || null,
        isPhoneVerified: profile.phoneVerified === true || !!profile.phone,
        phoneVerified: profile.phoneVerified === true || !!profile.phone,
        phoneVerifiedAt: null,
        isPANVerified: profile.isPANVerified || false,
        isPanVerified: profile.isPANVerified || false,
        panVerifiedAt: profile.panVerifiedAt || null,
        maskedPan: profile.maskedPan || null,
        isBankVerified: profile.isBankVerified || false,
        bankVerifiedAt: profile.bankVerifiedAt || null,
        totalTasks: realTimeStats.totalTasks,
        completedTasks: realTimeStats.completedTasks,
        postedTasks: realTimeStats.postedTasks,
        earnedAmount: profile.earnedAmount,
        business: profile.business,
        isActive: profile.isActive,
        createdAt: profile.createdAt,
        // Include reviews in response with safe fallbacks so valid ratings are not dropped.
        reviews: reviews
          .filter((review: any) => Number(review?.rating) > 0)
          .map((review: any, index: number) => ({
            _id: review._id || review.id || `${review.taskId || review.reviewerId || 'review'}-${index}`,
            taskId: review.taskId,
            taskTitle: review.taskTitle || review.title || 'Task',
            reviewerId: review.reviewerId || review.reviewerUid || review.reviewer?.id || 'unknown',
            reviewerName: resolveReviewerDisplayName(review),
            reviewerPhoto: review.reviewerPhoto || review.reviewer?.photoURL || review.reviewer?.photo,
            rating: Number(review.rating) || 0,
            comment: typeof review.comment === 'string' ? review.comment : '',
            createdAt: review.createdAt || review.updatedAt || new Date().toISOString(),
          }))
          .filter((review: any) => review.rating > 0),
        // Include work history in response - filter out invalid entries
        workHistory: workHistory.filter((item: any) => item.title && item.title.trim() !== '')
      };

      res.json({
        success: true,
        profile: publicProfile
      });
    } catch (error: any) {
      logger.error('Error fetching profile', {
        error: error.message
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch profile'
      });
    }
  }

  /**
   * GET /api/v1/profiles/public/id/:profileId
   * Get public profile by MongoDB ObjectId
   * Used when frontend passes MongoDB ID instead of Firebase UID
   */
  static async getPublicProfileById(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { profileId } = req.params;
      const profile = await ProfileService.getPublicProfileById(profileId);
      const viewerUid = req.user?.uid;

      if (!(await canViewProfile(profile, viewerUid))) {
        res.status(403).json({
          success: false,
          error: 'Profile is private',
          message: getPrivateProfileMessage(profile),
          code: 'PROFILE_PRIVATE'
        });
        return;
      }

      // Always fetch real-time stats from task-service (not from stored profile)
      let realTimeStats: {
        totalTasks: number | undefined;
        completedTasks: number | undefined;
        postedTasks: number | undefined;
        cancelledTasks: number | undefined;
        totalReviews: number | undefined;
        rating: number | undefined;
        ratingBreakdowns: any;
      } = {
        totalTasks: undefined,
        completedTasks: undefined,
        postedTasks: undefined,
        cancelledTasks: undefined,
        totalReviews: undefined,
        rating: undefined,
        ratingBreakdowns: undefined
      };
      let reviews: any[] = [];
      let workHistory: any[] = [];

      try {
        const env = validateEnv();
        if (env.TASK_SERVICE_URL && env.SERVICE_AUTH_TOKEN && profile._id) {
          const { statsService } = await import('../services/StatsService');
          
          // Fetch all stats real-time
          const stats = await statsService.calculateAllStats(profile._id.toString(), profile.uid);
          
          realTimeStats = {
            totalTasks: stats.totalTasks,
            completedTasks: stats.completedTasks,
            postedTasks: stats.postedTasks,
            cancelledTasks: stats.cancelledTasks,
            totalReviews: stats.totalReviews,
            rating: stats.avgRating > 0 ? Math.round(stats.avgRating * 10) / 10 : undefined,
            ratingBreakdowns: stats.ratingBreakdowns
          };

          logger.info('✅ Fetched real-time stats for public profile', {
            profileId,
            uid: profile.uid,
            stats: realTimeStats
          });

          const axios = (await import('axios')).default;

          // Fetch reviews only if user has reviews
          if (stats.totalReviews && stats.totalReviews > 0) {
            try {
              const reviewsResponse = await axios.get(
                `${env.TASK_SERVICE_URL}/api/v1/reviews/user/${profile._id.toString()}`,
                {
                  headers: {
                    'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                    'X-User-Id': profile.uid,
                    'X-Service-Name': 'user-service'
                  },
                  timeout: 5000
                }
              );

              reviews = reviewsResponse.data?.data || reviewsResponse.data?.reviews || [];
            } catch (error: any) {
              logger.warn('Failed to fetch reviews for public profile', {
                profileId,
                error: error.message
              });
            }
          }

          // Fetch work history only if user has completed tasks
          if (stats.completedTasks && stats.completedTasks > 0) {
            try {
              const tasksResponse = await axios.get(
                `${env.TASK_SERVICE_URL}/api/v1/tasks`,
                {
                  params: {
                    assigneeId: profile._id.toString(),
                    status: 'completed',
                    limit: 10,
                    sort: '-completedAt'
                  },
                  headers: {
                    'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                    'X-Service-Name': 'user-service'
                  },
                  timeout: 5000
                }
              );

              const tasks = tasksResponse.data?.tasks || tasksResponse.data?.data || [];
              workHistory = tasks
                .filter((task: any) => task.completedAt && task.status === 'completed')
                .map((task: any) => ({
                  _id: task._id,
                  title: task.title,
                  category: task.category,
                  completedAt: task.completedAt,
                  budget: task.budget?.amount || 0
                }));
            } catch (error: any) {
              logger.warn('Failed to fetch work history for public profile', {
                profileId,
                error: error.message
              });
            }
          }

          logger.info('✅ Fetched reviews and work history for public profile', {
            profileId,
            uid: profile.uid,
            reviewsCount: reviews.length,
            workHistoryCount: workHistory.length,
            hadActivity: { completedTasks: stats.completedTasks, totalReviews: stats.totalReviews }
          });
        }
      } catch (error: any) {
        logger.warn('Failed to fetch real-time stats for public profile (non-critical)', {
          profileId,
          uid: profile.uid,
          error: error.message
        });
      }

      // Return the same structure as public profile section
      const publicProfile = {
        _id: profile._id,
        uid: profile.uid,
        name: resolveProfileDisplayName(profile),
        profession: profile.profession,
        email: profile.email,
        phone: profile.phone,
        roles: profile.roles,
        userType: profile.userType,
        rating: realTimeStats.rating,
        totalReviews: realTimeStats.totalReviews,
        skills: profile.skills,
        portfolio: Array.isArray((profile as any).portfolio) ? (profile as any).portfolio : [],
        photoURL: profile.photoURL || null,
        location: profile.location ? {
          city: profile.location.addressDetails?.city,
          state: profile.location.addressDetails?.state,
          country: profile.location.addressDetails?.country
        } : null,
        isVerified: profile.isVerified,
        isAadhaarVerified: profile.isAadhaarVerified || false,
        aadhaarVerifiedAt: profile.aadhaarVerifiedAt || null,
        isEmailVerified: profile.isEmailVerified || false,
        emailVerifiedAt: profile.emailVerifiedAt || null,
        isPhoneVerified: profile.phoneVerified === true || !!profile.phone,
        phoneVerified: profile.phoneVerified === true || !!profile.phone,
        phoneVerifiedAt: null,
        isPANVerified: profile.isPANVerified || false,
        isPanVerified: profile.isPANVerified || false,
        panVerifiedAt: profile.panVerifiedAt || null,
        maskedPan: profile.maskedPan || null,
        isBankVerified: profile.isBankVerified || false,
        bankVerifiedAt: profile.bankVerifiedAt || null,
        totalTasks: realTimeStats.totalTasks,
        completedTasks: realTimeStats.completedTasks,
        postedTasks: realTimeStats.postedTasks,
        cancelledTasks: realTimeStats.cancelledTasks,
        earnedAmount: profile.earnedAmount,
        business: profile.business,
        isActive: profile.isActive,
        createdAt: profile.createdAt,
        // Include reviews in response with safe fallbacks so valid ratings are not dropped.
        reviews: reviews
          .filter((review: any) => Number(review?.rating) > 0)
          .map((review: any, index: number) => ({
            _id: review._id || review.id || `${review.taskId || review.reviewerId || 'review'}-${index}`,
            taskId: review.taskId,
            taskTitle: review.taskTitle || review.title || 'Task',
            reviewerId: review.reviewerId || review.reviewerUid || review.reviewer?.id || 'unknown',
            reviewerName: resolveReviewerDisplayName(review),
            reviewerPhoto: review.reviewerPhoto || review.reviewer?.photoURL || review.reviewer?.photo,
            rating: Number(review.rating) || 0,
            comment: typeof review.comment === 'string' ? review.comment : '',
            createdAt: review.createdAt || review.updatedAt || new Date().toISOString(),
          }))
          .filter((review: any) => review.rating > 0),
        // Include work history in response - filter out invalid entries
        workHistory: workHistory.filter((item: any) => item.title && item.title.trim() !== '')
      };

      res.json({
        success: true,
        profile: publicProfile
      });
    } catch (error: any) {
      logger.error('Error in getPublicProfileById', {
        error: error.message,
        stack: error.stack,
      });
      res.status(error.statusCode || 404).json({
        success: false,
        error: error.message || 'Profile not found',
      });
    }
  }

  /**
   * GET /api/v1/profiles/by-id/:profileId
   * Get profile by ObjectId (for enrichment - minimal fields)
   */
  static async getProfileById(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { profileId } = req.params;

      if (!profileId) {
        res.status(400).json({
          success: false,
          error: 'Profile ID is required',
        });
        return;
      }

      const profile = await ProfileService.getProfileById(profileId);

      if (!profile) {
        res.status(404).json({
          success: false,
          error: 'Profile not found',
        });
        return;
      }

      res.json({
        success: true,
        profile,
      });
    } catch (error: any) {
      logger.error('Error in getProfileById', {
        error: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to fetch profile',
      });
    }
  }

  /**
   * POST /api/v1/profiles/batch
   * Get multiple profiles by ObjectIds (for enrichment - minimal fields)
   * Body: { profileIds: ["ObjectId1", "ObjectId2", ...] }
   */
  static async getProfilesBatch(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { profileIds } = req.body;

      if (!Array.isArray(profileIds) || profileIds.length === 0) {
        res.status(400).json({
          success: false,
          error: 'profileIds array is required',
        });
        return;
      }

      // Limit batch size to prevent abuse
      const limitedIds = profileIds.slice(0, 100);

      const profileMap = await ProfileService.getProfilesBatch(limitedIds);

      // Convert Map to array for JSON response
      const profiles = Array.from(profileMap.values());

      res.json({
        success: true,
        profiles,
        count: profiles.length,
      });
    } catch (error: any) {
      logger.error('Error in getProfilesBatch', {
        error: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to fetch profiles',
      });
    }
  }

  /**
   * POST /api/v1/profiles/batch/uids
   * Get multiple profiles by Firebase UIDs (for enrichment - minimal fields)
   * Body: { uids: ["uid1", "uid2", ...] }
   */
  static async getProfilesBatchByUids(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uids } = req.body;

      if (!Array.isArray(uids) || uids.length === 0) {
        res.status(400).json({
          success: false,
          error: 'uids array is required',
        });
        return;
      }

      // Limit batch size
      const limitedUids = uids.slice(0, 100);

      const profileMap = await ProfileService.getProfilesBatchByUids(limitedUids);

      // Convert Map to array
      const profiles = Array.from(profileMap.values());

      res.json({
        success: true,
        profiles,
        count: profiles.length,
      });
    } catch (error: any) {
      logger.error('Error in getProfilesBatchByUids', {
        error: error.message,
        stack: error.stack,
      });
      res.status(500).json({
        success: false,
        error: 'Failed to fetch profiles',
      });
    }
  }

  /**
   * POST /api/v1/profiles
   */
  static async createProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user || !req.user.uid) {
      res.status(401).json({
        error: 'Authentication required',
        message: 'Please log in to continue'
      });
      return;
    }

    const uid = req.user.uid;
    const profileData: Partial<IProfile> = req.body;

    logger.info('[Partner Registration] Controller Request — POST /api/v1/profiles', {
      uid,
      topLevelFields: Object.keys(profileData),
      roles: profileData.roles || 'MISSING',
      name: profileData.name || 'MISSING',
      gender: (profileData as any).gender || 'not set',
      dateOfBirth: (profileData as any).dateOfBirth || 'not set',
      location: profileData.location ? {
        type: (profileData.location as any).type,
        coordinates: (profileData.location as any).coordinates,
        address: (profileData.location as any).address || 'MISSING',
        addressDetails: (profileData.location as any).addressDetails || 'MISSING',
        isPublic: (profileData.location as any).isPublic,
      } : 'MISSING',
      partnerProfile: (profileData as any).partnerProfile ? {
        categories: (profileData as any).partnerProfile.categories || 'MISSING',
        skills: (profileData as any).partnerProfile.skills || 'MISSING',
        workAreas: (profileData as any).partnerProfile.workAreas || 'MISSING',
        workAreasCount: Array.isArray((profileData as any).partnerProfile.workAreas) ? (profileData as any).partnerProfile.workAreas.length : 0,
        experience: (profileData as any).partnerProfile.experience || 'MISSING',
        vehicle: (profileData as any).partnerProfile.vehicle || 'not set',
        onboardingCompleted: (profileData as any).partnerProfile.onboardingCompleted,
        status: (profileData as any).partnerProfile.status,
      } : 'MISSING',
      registrationStatus: (profileData as any).registrationStatus || 'MISSING',
    });

    let savedProfile: any;
    try {
      savedProfile = await ProfileService.upsertProfile(uid, profileData);
    } catch (err: any) {
      logger.error('[Partner Registration] Controller Error — POST /api/v1/profiles threw', {
        uid,
        errorMessage: err?.message,
        errorName: err?.name,
        stack: err?.stack,
      });
      throw err;
    }

    logger.info('[Partner Registration] Controller Response — POST /api/v1/profiles saved', {
      uid,
      savedLocation: savedProfile.location ? {
        coordinates: (savedProfile.location as any).coordinates,
        address: (savedProfile.location as any).address || 'MISSING',
        addressDetails: (savedProfile.location as any).addressDetails || 'MISSING',
      } : 'MISSING',
      savedPartnerProfile: (savedProfile as any).partnerProfile ? {
        categories: (savedProfile as any).partnerProfile.categories || 'MISSING',
        skills: (savedProfile as any).partnerProfile.skills || 'MISSING',
        workAreas: (savedProfile as any).partnerProfile.workAreas || 'MISSING',
        workAreasCount: Array.isArray((savedProfile as any).partnerProfile.workAreas) ? (savedProfile as any).partnerProfile.workAreas.length : 0,
        experience: (savedProfile as any).partnerProfile.experience || 'MISSING',
        onboardingCompleted: (savedProfile as any).partnerProfile.onboardingCompleted,
        status: (savedProfile as any).partnerProfile.status,
      } : 'MISSING',
      savedRoles: savedProfile.roles,
      savedRegistrationStatus: (savedProfile as any).registrationStatus,
    });

    res.json({
      id: uid,
      ...savedProfile,
      message: 'Profile created successfully'
    });
  }

  /**
   * GET /api/v1/profiles/me/registration/status
   */
  static async getRegistrationStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user || !req.user.uid) {
      res.status(401).json({
        error: 'Authentication required',
        message: 'Please log in to continue'
      });
      return;
    }

    try {
      const uid = req.user.uid;
      const profile = await Profile.findOne({ uid }).lean();

      if (!profile) {
        res.status(404).json({ success: false, error: 'Profile not found' });
        return;
      }

      res.json({
        success: true,
        registrationStatus: profile.registrationStatus || { currentStep: 'MOBILE_NUMBER', completedSteps: [], categoryIndex: 0 },
        data: {
          name: profile.name,
          phone: profile.phone,
          roles: profile.roles,
          location: profile.location,
          skills: profile.skills,
          helperWorkAreas: profile.helperWorkAreas,
          dob: profile.dob,
          gender: profile.gender,
        }
      });
    } catch (error: any) {
      logger.error('[ProfileController.getRegistrationStatus] Error', { error: error.message });
      res.status(500).json({ success: false, error: 'Failed to fetch registration status' });
    }
  }

  /**
   * PUT /api/v1/profiles/me
   */
  static async updateProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    if (!req.user || !req.user.uid) {
      res.status(401).json({
        error: 'Authentication required',
        message: 'Please log in to continue'
      });
      return;
    }

    const uid = req.user.uid;
    const profileData: Partial<IProfile> = req.body;

    const dlError = normalizePartnerProfileDlNumber(
      (profileData as { partnerProfile?: Record<string, unknown> }).partnerProfile,
    );
    if (dlError) {
      res.status(400).json({
        success: false,
        error: 'Validation error',
        message: dlError,
        field: 'partnerProfile.dlNumber',
      });
      return;
    }

    logger.debug('[ProfileController.updateProfile] Request data', {
      uid,
      hasSavedAddresses: !!profileData.savedAddresses,
      savedAddressesCount: Array.isArray(profileData.savedAddresses) ? profileData.savedAddresses.length : 0,
      hasPartnerProfile: !!(profileData as any).partnerProfile,
      partnerProfileWorkAreasCount: Array.isArray((profileData as any).partnerProfile?.workAreas)
        ? (profileData as any).partnerProfile.workAreas.length
        : null,
      partnerProfileWorkAreas: Array.isArray((profileData as any).partnerProfile?.workAreas)
        ? (profileData as any).partnerProfile.workAreas
        : null,
      savedAddressesPreview: Array.isArray(profileData.savedAddresses) && profileData.savedAddresses.length > 0
        ? {
          firstAddress: {
            label: profileData.savedAddresses[0].label,
            address: profileData.savedAddresses[0].address?.substring(0, 50),
            hasCoordinates: Array.isArray(profileData.savedAddresses[0].coordinates),
            coordinates: profileData.savedAddresses[0].coordinates
          }
        }
        : null
    });

    try {
      const updatedProfile = await ProfileService.updateProfile(uid, profileData);

      res.json({
        success: true,
        id: uid,
        ...updatedProfile,
        message: 'Profile updated successfully'
      });
    } catch (error: any) {
      logger.error('[ProfileController.updateProfile] Error', {
        message: error.message,
        name: error.name,
        code: error.code,
        errors: error.errors,
        stack: error.stack?.substring(0, 500)
      });

      // Check for Mongoose validation errors
      if (error.name === 'ValidationError') {
        const validationErrors = Object.keys(error.errors || {}).map(key => ({
          field: key,
          message: error.errors[key].message
        }));

        console.error('\n\n🚨 VALIDATION ERROR DETAILS:', JSON.stringify(validationErrors, null, 2), '\n\n');

        res.status(400).json({
          success: false,
          error: 'Validation error',
          message: 'Profile update failed validation',
          validationErrors
        });
        return;
      }

      // Check for CastError (invalid ObjectId, invalid type, etc.)
      if (error.name === 'CastError') {
        res.status(400).json({
          success: false,
          error: 'Invalid data format',
          message: error.message || 'One or more fields have invalid format',
          field: error.path || 'unknown',
          value: error.value
        });
        return;
      }

      // Re-throw to be handled by error handler middleware
      throw error;
    }
  }

  /**
   * GET /api/v1/profiles/internal/:uid
   * Internal service-to-service profile read (no privacy gate).
   * Used by admin-service certificate verification before review actions.
   */
  static async getProfileInternal(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      if (!uid) {
        res.status(400).json({
          success: false,
          error: 'uid is required',
        });
        return;
      }

      const profile = await ProfileService.getProfileByUid(uid);

      res.json({
        success: true,
        profile,
      });
    } catch (error: any) {
      logger.error('ProfileController.getProfileInternal failed', {
        uid: req.params?.uid,
        error: error.message,
      });

      const statusCode =
        error?.statusCode === 404 ||
        error?.name === 'NotFoundError' ||
        /not found/i.test(error?.message || '')
          ? 404
          : 500;

      res.status(statusCode).json({
        success: false,
        error: error.message || 'Failed to fetch profile',
      });
    }
  }

  static async getPaymentTesterStatusInternal(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const uid = String(req.params.uid || '').trim();
    if (!uid) {
      res.status(400).json({ success: false, error: 'uid is required' });
      return;
    }

    const profile = await Profile.findOne({ uid })
      .select('isPaymentTester')
      .lean();
    if (!profile) {
      res.status(404).json({ success: false, error: 'Profile not found' });
      return;
    }

    res.json({
      success: true,
      profile: { isPaymentTester: profile.isPaymentTester === true },
    });
  }

  /**
   * PUT /api/v1/profiles/internal/:uid
   * Internal service-to-service profile update endpoint.
   * Currently used by admin-service certificate verification flow.
   */
  static async updateProfileInternal(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      if (!uid) {
        res.status(400).json({
          success: false,
          error: 'uid is required',
        });
        return;
      }

      const profileData: Partial<IProfile> = req.body || {};

      const dlError = normalizePartnerProfileDlNumber(
        (profileData as { partnerProfile?: Record<string, unknown> }).partnerProfile,
      );
      if (dlError) {
        res.status(400).json({
          success: false,
          error: 'Validation error',
          message: dlError,
          field: 'partnerProfile.dlNumber',
        });
        return;
      }

      const updatedProfile = await ProfileService.updateProfile(uid, profileData);

      res.json({
        success: true,
        message: 'Profile updated successfully',
        profile: updatedProfile,
      });
    } catch (error: any) {
      logger.error('ProfileController.updateProfileInternal failed', {
        uid: req.params?.uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to update profile',
      });
    }
  }

  /**
   * POST /api/v1/profiles/internal/:uid/link-seller
   * Service-to-service: the QC/seller backend calls this on registration (and a
   * one-time backfill) to add the `seller` role (merged, never replacing other
   * roles) and set `sellerProfile.sellerId`. Body: `{ phone?, sellerId }`.
   * Resolves the profile by `:uid` or, if that misses, by verified `phone`.
   * Never creates a profile.
   */
  static async linkSellerInternal(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      const phone = typeof req.body?.phone === 'string' ? req.body.phone : undefined;
      const sellerId = typeof req.body?.sellerId === 'string' ? req.body.sellerId : undefined;
      const preview = String(req.query.preview ?? req.body?.preview) === 'true';
      if (!sellerId) {
        res.status(400).json({ success: false, error: 'sellerId is required' });
        return;
      }
      const result = await ProfileService.linkSellerToProfile({ uid, phone, sellerId, preview });
      res.json({ success: true, ...result });
    } catch (error: any) {
      logger.error('ProfileController.linkSellerInternal failed', {
        uid: req.params?.uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to link seller',
      });
    }
  }

  /**
   * POST /api/v1/profiles/internal/:uid/unlink-seller
   * Service-to-service: the QC/seller backend calls this after tearing down a
   * seller's store. Strips the `seller` role + clears `sellerProfile`; if seller
   * was the only capability, the whole account is deleted instead. Idempotent.
   */
  static async unlinkSellerInternal(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      if (!uid) {
        res.status(400).json({ success: false, error: 'uid is required' });
        return;
      }
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      const result = await PrivacyService.requestSellerAccountDeletion(uid, reason);
      res.json({ success: true, message: 'Seller role removed', result });
    } catch (error: any) {
      logger.error('ProfileController.unlinkSellerInternal failed', {
        uid: req.params?.uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to unlink seller',
      });
    }
  }

  /**
   * DELETE /api/v1/profiles/internal/:uid/aadhaar-verification
   * Dev/support: remove Aadhaar KYC records and reset profile flags.
   */
  static async resetAadhaarVerificationInternal(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { uid } = req.params;
      if (!uid) {
        res.status(400).json({ success: false, error: 'uid is required' });
        return;
      }

      const db = mongoose.connection.db;
      if (!db) {
        res.status(503).json({ success: false, error: 'Database not connected' });
        return;
      }

      const KycSession = getKycSessionModel();
      const [verDel, kycDel] = await Promise.all([
        db.collection('verifications').deleteMany({ userId: uid, type: 'aadhaar' }),
        KycSession.deleteMany({ userId: uid, sessionType: 'aadhaar_ocr' }),
      ]);

      const updatedProfile = await ProfileService.updateProfile(uid, {
        isAadhaarVerified: false,
        maskedAadhaar: undefined,
        aadhaarVerifiedAt: undefined,
      });

      res.json({
        success: true,
        message: 'Aadhaar verification records removed',
        deletedVerifications: verDel.deletedCount,
        deletedKycSessions: kycDel.deletedCount,
        profile: {
          uid: updatedProfile.uid,
          isAadhaarVerified: updatedProfile.isAadhaarVerified,
          maskedAadhaar: updatedProfile.maskedAadhaar,
          aadhaarVerifiedAt: updatedProfile.aadhaarVerifiedAt,
        },
      });
    } catch (error: any) {
      logger.error('ProfileController.resetAadhaarVerificationInternal failed', {
        uid: req.params?.uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to remove Aadhaar verification records',
      });
    }
  }

  /**
   * DELETE /api/v1/profiles/me
   */
  static async deleteProfile(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;
    const deleteResult = await ProfileService.deleteProfile(uid);

    res.json({
      success: true,
      message: 'Profile and all associated data deleted successfully',
      deletedCount: deleteResult.deletedCount,
      cascadeDeleteResult: deleteResult.cascadeDeleteResult || null
    });
  }

  /**
   * DELETE /api/v1/profiles/bulk - Bulk delete profiles by UIDs (service auth for admin operations)
   */
  static async bulkDeleteProfiles(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { uids } = req.body;

    if (!uids || !Array.isArray(uids) || uids.length === 0) {
      res.status(400).json({
        success: false,
        error: 'UIDs array is required'
      });
      return;
    }

    if (uids.length > 1000) {
      res.status(400).json({
        success: false,
        error: 'Maximum 1000 UIDs per bulk delete operation'
      });
      return;
    }

    try {
      // Use MongoDB bulk delete (optimized)
      // Note: Cascade deletion and Firebase deletion should be handled by the caller
      const deleteResult = await ProfileService.bulkDeleteProfiles(uids);

      res.json({
        success: true,
        message: 'Profiles deleted successfully',
        deletedCount: deleteResult.deletedCount,
        requestedCount: uids.length
      });
    } catch (error: any) {
      logger.error('Bulk profile delete failed:', error);
      res.status(500).json({
        success: false,
        error: 'Bulk delete failed',
        message: error.message
      });
    }
  }

  /**
   * DELETE /api/v1/profiles/:uid - Delete profile by UID (service auth for admin operations)
   */
  static async deleteProfileByUid(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.params.uid;

    // For service auth, uid comes from params (route parameter)
    // For Firebase auth, uid comes from req.user.uid
    const targetUid = uid || req.user?.uid;

    if (!targetUid) {
      res.status(400).json({
        success: false,
        error: 'UID is required'
      });
      return;
    }

    const deleteResult = await ProfileService.deleteProfile(targetUid);

    res.json({
      success: true,
      message: 'Profile and all associated data deleted successfully',
      deletedCount: deleteResult.deletedCount,
      cascadeDeleteResult: deleteResult.cascadeDeleteResult || null
    });
  }

  /**
   * GET /api/v1/profiles/completion
   */
  static async getProfileCompletion(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;
    const completion = await ProfileService.getProfileCompletion(uid);

    res.json({
      success: true,
      ...completion
    });
  }

  /**
   * GET /api/v1/profiles/onboarding-status
   */
  static async getOnboardingStatus(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;
    const status = await ProfileService.getOnboardingStatus(uid);

    res.json(status);
  }

  /**
   * PATCH /api/v1/profiles/:uid/verification/aadhaar
   * Update Aadhaar verification status (service-to-service call)
   */
  static async updateAadhaarVerification(req: Request, res: Response): Promise<void> {
    const { uid } = req.params;
    const {
      isAadhaarVerified,
      aadhaarVerifiedAt,
      maskedAadhaar,
      status,
      internalStatus,
      visibleStatus,
      failureReason,
    } = req.body;

    logger.debug('[USER SERVICE] Received Aadhaar verification update request', {
      uid,
      body: req.body,
      headers: {
        'x-service-auth': req.headers['x-service-auth'] ? 'present' : 'missing',
        'x-service-name': req.headers['x-service-name'],
        'x-user-id': req.headers['x-user-id']
      }
    });

    if (!uid) {
      logger.error('[USER SERVICE] Missing uid in Aadhaar verification request');
      res.status(400).json({
        success: false,
        error: 'User ID (uid) is required'
      });
      return;
    }

    try {
      // Update profile with Aadhaar verification status
      const updateData: Partial<IProfile> = {
        isAadhaarVerified: isAadhaarVerified !== undefined ? isAadhaarVerified : true,
        aadhaarVerifiedAt: aadhaarVerifiedAt ? new Date(aadhaarVerifiedAt) : new Date(),
        isVerified: true, // ✅ Set general verification flag when Aadhaar is verified
        ...(maskedAadhaar && { maskedAadhaar })
      };

      logger.debug('[USER SERVICE] Updating profile in MongoDB for Aadhaar', {
        uid,
        updateData
      });

      const updatedProfile = await ProfileService.updateProfile(uid, updateData);

      logger.debug('[USER SERVICE] Profile updated in MongoDB for Aadhaar', {
        uid,
        isAadhaarVerified: updatedProfile.isAadhaarVerified,
        aadhaarVerifiedAt: updatedProfile.aadhaarVerifiedAt
      });

      // 🎖️ Update verification badge and tier
      try {
        const badgeResult = await VerificationBadgeService.handleVerificationComplete(
          uid,
          updatedProfile._id.toString(),
          VerificationType.AADHAAR,
          { provider: 'digilocker' }
        );
        logger.info('🎖️ Badge updated after Aadhaar verification', {
          uid,
          tier: badgeResult.tier,
          badge: badgeResult.badge
        });
      } catch (badgeError: any) {
        logger.error('Failed to update badge after Aadhaar verification', badgeError);
      }

      const aadhaarStatusText = String(
        visibleStatus || internalStatus || status || '',
      ).toLowerCase();
      const shouldNotifyFailed =
        isAadhaarVerified === false ||
        ['failed', 'failure', 'rejected'].some((item) =>
          aadhaarStatusText.includes(item),
        );
      const shouldNotifyUnderReview =
        !shouldNotifyFailed &&
        ['under_review', 'under review', 'review', 'pending'].some((item) =>
          aadhaarStatusText.includes(item),
        );

      if (shouldNotifyFailed || shouldNotifyUnderReview) {
        await MainAdminNotificationClient.send({
          type: shouldNotifyFailed
            ? 'aadhaar_verification_failed'
            : 'aadhaar_verification_under_review',
          userId: updatedProfile.uid,
          userName: updatedProfile.name || undefined,
          userEmail: updatedProfile.email || undefined,
          userPhone: updatedProfile.phone || undefined,
          status: shouldNotifyFailed ? 'failed' : 'under_review',
          failureReason: failureReason || undefined,
          occurredAt: new Date().toISOString(),
        });
      }

      if (updatedProfile.isAadhaarVerified) {
        try {
          const { createPlatformEvent } = await import('../rewards/events/InProcessEventBus');
          const { QualificationEngine } = await import('../rewards/qualification/QualificationEngine');
          const { logReferralCoins } = await import('../rewards/referral/referralCoinsLogger');

          const pendingEnrollment = await ReferralRecord.findOne({
            $or: [{ refereeUid: updatedProfile.uid }, { referrerUid: updatedProfile.uid }],
            status: ReferralStatus.PENDING,
            referralChannel: 'tasker',
          })
            .select('_id refereeUid referrerUid grantsStatus')
            .lean();

          const enrollmentCorrelationId =
            `aadhaar:${updatedProfile.uid}:${Date.now()}`;
          const event = createPlatformEvent(
            'IDENTITY_VERIFIED',
            {
              uid: updatedProfile.uid,
              refereeUid: pendingEnrollment?.refereeUid || updatedProfile.uid,
              referrerUid: pendingEnrollment?.referrerUid || updatedProfile.uid,
              verificationType: 'aadhaar',
            },
            enrollmentCorrelationId
          );
          const processResult = await QualificationEngine.processDomainEvent(event);

          logReferralCoins('aadhaar_identity_verified_processed', {
            uid: updatedProfile.uid,
            enrollmentId: pendingEnrollment?._id?.toString(),
            grantsIssued: processResult.grantsIssued,
            grantsFailed: processResult.grantsFailed,
            qualified: processResult.qualified,
          });

          if (pendingEnrollment?._id) {
            const refreshed = await ReferralRecord.findById(pendingEnrollment._id)
              .select('grantsStatus')
              .lean();
            const grantsStatus = String(refreshed?.grantsStatus || 'pending');
            const shouldReissue =
              processResult.grantsFailed > 0 ||
              (processResult.grantsIssued === 0 &&
                grantsStatus !== 'completed' &&
                grantsStatus !== 'partial');

            if (shouldReissue) {
              try {
                const { ReferralGrantReissue } = await import(
                  '../rewards/referral/ReferralGrantReissue'
                );
                const reissue = await ReferralGrantReissue.reissue(
                  pendingEnrollment._id.toString()
                );
                logReferralCoins('aadhaar_auto_reissue_grants', {
                  uid: updatedProfile.uid,
                  enrollmentId: pendingEnrollment._id.toString(),
                  priorGrantsStatus: pendingEnrollment.grantsStatus,
                  reissueGrantsStatus: reissue.grantsStatus,
                  reissueGrantsIssued: reissue.grantsIssued,
                  reissueGrantsFailed: reissue.grantsFailed,
                });
              } catch (reissueErr: unknown) {
                const message =
                  reissueErr instanceof Error ? reissueErr.message : String(reissueErr);
                logReferralCoins(
                  'aadhaar_auto_reissue_failed',
                  {
                    uid: updatedProfile.uid,
                    enrollmentId: pendingEnrollment._id.toString(),
                    error: message,
                    hint: 'Check PAYMENT_SERVICE_URL, SERVICE_AUTH_TOKEN, and payment-service [REFERRAL_COINS] logs for issue-grants',
                  },
                  'error'
                );
              }
            }
          }
        } catch (qualificationError: any) {
          logger.warn('[USER SERVICE] Aadhaar qualification event processing failed', {
            uid: updatedProfile.uid,
            error: qualificationError?.message || String(qualificationError),
          });
        }
      }

      res.json({
        success: true,
        message: 'Aadhaar verification status updated',
        profile: {
          uid: updatedProfile.uid,
          isAadhaarVerified: updatedProfile.isAadhaarVerified,
          aadhaarVerifiedAt: updatedProfile.aadhaarVerifiedAt,
          maskedAadhaar: updatedProfile.maskedAadhaar
        }
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to update Aadhaar verification status'
      });
    }
  }

  /**
   * PATCH /api/v1/profiles/:uid/verification/pan
   * Update PAN verification status (service-to-service call)
   */
  static async updatePANVerification(req: Request, res: Response): Promise<void> {
    const { uid } = req.params;
    const { isPANVerified, panVerifiedAt, maskedPAN } = req.body;

    logger.debug('[USER SERVICE] Received PAN verification update request', {
      uid,
      body: req.body,
      headers: {
        'x-service-auth': req.headers['x-service-auth'] ? 'present' : 'missing',
        'x-service-name': req.headers['x-service-name'],
        'x-user-id': req.headers['x-user-id']
      }
    });

    if (!uid) {
      logger.error('[USER SERVICE] Missing uid in PAN verification request');
      res.status(400).json({
        success: false,
        error: 'User ID (uid) is required'
      });
      return;
    }

    try {
      // Update profile with PAN verification status
      const updateData: Partial<IProfile> = {
        isPANVerified: isPANVerified !== undefined ? isPANVerified : true,
        panVerifiedAt: panVerifiedAt ? new Date(panVerifiedAt) : new Date(),
        isVerified: true, // ✅ Set general verification flag when PAN is verified
        ...(maskedPAN && { maskedPan: maskedPAN })
      };

      logger.debug('[USER SERVICE] Updating profile in MongoDB for PAN', {
        uid,
        updateData
      });

      const updatedProfile = await ProfileService.updateProfile(uid, updateData);

      logger.debug('[USER SERVICE] Profile updated in MongoDB for PAN', {
        uid,
        isPANVerified: updatedProfile.isPANVerified,
        panVerifiedAt: updatedProfile.panVerifiedAt
      });

      // 🎖️ Update verification badge and tier
      try {
        const badgeResult = await VerificationBadgeService.handleVerificationComplete(
          uid,
          updatedProfile._id.toString(),
          VerificationType.PAN,
          { provider: 'cashfree' }
        );
        logger.info('🎖️ Badge updated after PAN verification', {
          uid,
          tier: badgeResult.tier,
          badge: badgeResult.badge
        });
      } catch (badgeError: any) {
        logger.error('Failed to update badge after PAN verification', badgeError);
      }

      res.json({
        success: true,
        message: 'PAN verification status updated',
        profile: {
          uid: updatedProfile.uid,
          isPANVerified: updatedProfile.isPANVerified,
          panVerifiedAt: updatedProfile.panVerifiedAt
        }
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to update PAN verification status'
      });
    }
  }

  /**
   * PATCH /api/v1/profiles/:uid/verification/bank
   * Update bank verification status (service-to-service call)
   */
  static async updateBankVerification(req: Request, res: Response): Promise<void> {
    const { uid } = req.params;
    const { isBankVerified, bankVerifiedAt, maskedBankAccount, bankAccount } = req.body;

    logger.debug('[USER SERVICE] Received bank verification update request', {
      uid,
      body: req.body,
      headers: {
        'x-service-auth': req.headers['x-service-auth'] ? 'present' : 'missing',
        'x-service-name': req.headers['x-service-name'],
        'x-user-id': req.headers['x-user-id']
      }
    });

    if (!uid) {
      logger.error('[USER SERVICE] Missing uid in bank verification request');
      res.status(400).json({
        success: false,
        error: 'User ID (uid) is required'
      });
      return;
    }

    try {
      // Update profile with bank verification status
      const updateData: Partial<IProfile> = {
        isBankVerified: isBankVerified !== undefined ? isBankVerified : true,
        bankVerifiedAt: bankVerifiedAt ? new Date(bankVerifiedAt) : new Date(),
        ...(maskedBankAccount && { maskedBankAccount }),
        ...(bankAccount && { bankAccount })
      };

      logger.debug('[USER SERVICE] Updating profile in MongoDB for bank verification', {
        uid,
        updateData
      });

      const updatedProfile = await ProfileService.updateProfile(uid, updateData);

      logger.debug('[USER SERVICE] Profile updated in MongoDB for bank verification', {
        uid,
        isBankVerified: updatedProfile.isBankVerified,
        bankVerifiedAt: updatedProfile.bankVerifiedAt
      });

      // 🎖️ Update verification badge and tier
      try {
        const badgeResult = await VerificationBadgeService.handleVerificationComplete(
          uid,
          updatedProfile._id.toString(),
          VerificationType.BANK,
          { provider: 'cashfree' }
        );
        logger.info('🎖️ Badge updated after Bank verification', {
          uid,
          tier: badgeResult.tier,
          badge: badgeResult.badge
        });
      } catch (badgeError: any) {
        logger.error('Failed to update badge after Bank verification', badgeError);
      }

      res.json({
        success: true,
        message: 'Bank verification status updated',
        profile: {
          uid: updatedProfile.uid,
          isBankVerified: updatedProfile.isBankVerified,
          bankVerifiedAt: updatedProfile.bankVerifiedAt,
          maskedBankAccount: updatedProfile.maskedBankAccount
        }
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to update bank verification status'
      });
    }
  }

  /**
   * PATCH /api/v1/profiles/:uid/verification/email
   * Update email verification status (service-to-service call)
   */
  static async updateEmailVerification(req: Request, res: Response): Promise<void> {
    const { uid } = req.params;
    const { isEmailVerified, emailVerifiedAt, email } = req.body;

    logger.debug('[USER SERVICE] Received email verification update request', {
      uid,
      body: req.body,
      headers: {
        'x-service-auth': req.headers['x-service-auth'] ? 'present' : 'missing',
        'x-service-name': req.headers['x-service-name'],
        'x-user-id': req.headers['x-user-id']
      }
    });

    if (!uid) {
      logger.error('[USER SERVICE] Missing uid in email verification request');
      res.status(400).json({
        success: false,
        error: 'User ID (uid) is required'
      });
      return;
    }

    try {
      // Update profile with email verification status
      const updateData: Partial<IProfile> = {
        isEmailVerified: isEmailVerified !== undefined ? isEmailVerified : true,
        emailVerifiedAt: emailVerifiedAt ? new Date(emailVerifiedAt) : new Date(),
        ...(email && { email })
      };

      logger.debug('[USER SERVICE] Updating profile in MongoDB for email verification', {
        uid,
        updateData
      });

      const updatedProfile = await ProfileService.updateProfile(uid, updateData);

      logger.debug('[USER SERVICE] Profile updated in MongoDB for email verification', {
        uid,
        isEmailVerified: updatedProfile.isEmailVerified,
        emailVerifiedAt: updatedProfile.emailVerifiedAt
      });

      // 🎖️ Update verification badge and tier
      try {
        const badgeResult = await VerificationBadgeService.handleVerificationComplete(
          uid,
          updatedProfile._id.toString(),
          VerificationType.EMAIL
        );
        logger.info('🎖️ Badge updated after Email verification', {
          uid,
          tier: badgeResult.tier,
          badge: badgeResult.badge
        });
      } catch (badgeError: any) {
        logger.error('Failed to update badge after Email verification', badgeError);
      }

      res.json({
        success: true,
        message: 'Email verification status updated',
        profile: {
          uid: updatedProfile.uid,
          isEmailVerified: updatedProfile.isEmailVerified,
          emailVerifiedAt: updatedProfile.emailVerifiedAt,
          email: updatedProfile.email
        }
      });
    } catch (error: any) {
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to update email verification status'
      });
    }
  }

  /**
   * POST /api/v1/verification/email/initiate
   * Initiate email verification by sending OTP
   */
  static async initiateEmailVerificationOTP(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
        return;
      }

      const { email } = req.body;

      if (!email) {
        res.status(400).json({
          success: false,
          error: 'Email is required'
        });
        return;
      }

      // Get user profile for name
      const profile = await ProfileService.getProfileByUid(req.user.uid);

      const result = await EmailVerificationService.initiateEmailVerification(
        req.user.uid,
        email,
        profile.name
      );

      if (result.success) {
        res.json({
          success: true,
          message: result.message,
          data: {
            verificationId: result.verificationId,
            expiresInMinutes: result.expiresInMinutes
          }
        });
      } else {
        const statusCode = result.code === 'email_already_verified' || result.code === 'email_already_verified_elsewhere'
          ? 409
          : result.code === 'email_send_failed'
            ? 502
            : 400;

        res.status(statusCode).json({
          success: false,
          error: result.message
        });
      }
    } catch (error: any) {
      logger.error('Error initiating email verification', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to initiate email verification'
      });
    }
  }

  /**
   * POST /api/v1/verification/email/verify
   * Verify email OTP
   */
  static async verifyEmailOTPCode(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
        return;
      }

      const { otp, verificationId } = req.body;

      if (!otp) {
        res.status(400).json({
          success: false,
          error: 'OTP is required'
        });
        return;
      }

      const result = await EmailVerificationService.verifyEmailOTP(
        req.user.uid,
        otp,
        verificationId
      );

      if (result.success) {
        res.json({
          success: true,
          message: result.message
        });
      } else {
        const statusCode = result.code === 'email_already_verified_elsewhere' ? 409 : 400;

        res.status(statusCode).json({
          success: false,
          error: result.message
        });
      }
    } catch (error: any) {
      logger.error('Error verifying email OTP', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to verify email'
      });
    }
  }

  /**
   * POST /api/v1/verification/email/resend
   * Resend email OTP
   */
  static async resendEmailOTPCode(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
        return;
      }

      const result = await EmailVerificationService.resendEmailOTP(req.user.uid);

      if (result.success) {
        res.json({
          success: true,
          message: result.message,
          data: {
            verificationId: result.verificationId,
            expiresInMinutes: result.expiresInMinutes
          }
        });
      } else {
        const statusCode = result.code === 'email_send_failed' ? 502 : 400;

        res.status(statusCode).json({
          success: false,
          error: result.message
        });
      }
    } catch (error: any) {
      logger.error('Error resending email OTP', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to resend verification code'
      });
    }
  }

  /**
   * GET /api/v1/verification/email/status
   * Get email verification status
   */
  static async getEmailVerificationStatusOTP(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      if (!req.user) {
        res.status(401).json({
          success: false,
          error: 'Authentication required'
        });
        return;
      }

      const result = await EmailVerificationService.getVerificationStatus(req.user.uid);

      if (result.success) {
        res.json({
          success: true,
          data: result.data
        });
      } else {
        res.status(500).json({
          success: false,
          error: result.message
        });
      }
    } catch (error: any) {
      logger.error('Error getting email verification status', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to get verification status'
      });
    }
  }

  /**
   * PUT /api/v1/profiles/me/category-alerts
   * Save user's selected categories for alerts
   */
  static async updateCategoryAlerts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const { categories } = req.body;

      if (!Array.isArray(categories)) {
        res.status(400).json({
          success: false,
          error: 'Categories must be an array'
        });
        return;
      }

      // Validate tha each category has slug and name
      const validCategories = categories.every(
        cat => typeof cat === 'object' && cat.slug && cat.name
      );
      if (!validCategories) {
        res.status(400).json({
          success: false,
          error: 'Each category must have slug and name'
        });
        return;
      }

      // Limit to 10 categories
      const limitedCategories = categories.slice(0, 10);

      const profile = await ProfileService.updateCategoryAlerts(uid, limitedCategories);

      logger.info('ProfileController.updateCategoryAlerts: Categories updated', {
        uid,
        categoryCount: limitedCategories.length
      });

      res.json({
        success: true,
        data: {
          categories: profile.savedCategories?.categories || []
        }
      });
    } catch (error: any) {
      logger.error('Error updating category alerts', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to update category alerts'
      });
    }
  }

  /**
   * GET /api/v1/profiles/me/category-alerts
   * Get user's selected categories for alerts
   */
  static async getCategoryAlerts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      
      const profile = await ProfileService.getMyProfile(uid);

      res.json({
        success: true,
        data: {
          categories: profile.savedCategories?.categories || []
        }
      });
    } catch (error: any) {
      logger.error('Error getting category alerts', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to get category alerts'
      });
    }
  }

  /**
   * GET /api/v1/profiles/me/book-now-cart
   */
  static async getBookNowCart(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const data = await ProfileService.getBookNowCart(uid);

      res.json({
        success: true,
        data,
      });
    } catch (error: any) {
      logger.error('Error getting book now cart', {
        uid: req.user?.uid,
        error: error.message,
      });
      res.status(error.message?.includes('not found') ? 404 : 500).json({
        success: false,
        error: error.message || 'Failed to get book now cart',
      });
    }
  }

  /**
   * POST /api/v1/profiles/me/book-now-cart/items
   */
  static async addBookNowCartItem(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const data = await ProfileService.addBookNowCartItem(uid, req.body);

      res.json({
        success: true,
        data,
      });
    } catch (error: any) {
      logger.error('Error adding book now cart item', {
        uid: req.user?.uid,
        error: error.message,
      });
      res.status(error.message?.includes('Invalid') ? 400 : 500).json({
        success: false,
        error: error.message || 'Failed to add cart item',
      });
    }
  }

  /**
   * PATCH /api/v1/profiles/me/book-now-cart/items
   */
  static async updateBookNowCartItemQuantity(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    try {
      const uid = req.user!.uid;
      const { catalogId, packageId, quantity, memberCount } = req.body || {};
      const data = await ProfileService.updateBookNowCartItemQuantity(
        uid,
        catalogId,
        packageId,
        quantity,
        memberCount,
      );

      res.json({
        success: true,
        data,
      });
    } catch (error: any) {
      logger.error('Error updating book now cart item quantity', {
        uid: req.user?.uid,
        error: error.message,
      });
      const status = error.message?.includes('not found')
        ? 404
        : error.message?.includes('required') ||
            error.message?.includes('quantity') ||
            error.message?.includes('memberCount')
          ? 400
          : 500;
      res.status(status).json({
        success: false,
        error: error.message || 'Failed to update cart item quantity',
      });
    }
  }

  /**
   * DELETE /api/v1/profiles/me/book-now-cart/items/:catalogId/:packageId
   */
  static async removeBookNowCartItem(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const catalogId = String(req.params.catalogId || '');
      const packageId = String(req.params.packageId || '');
      const data = await ProfileService.removeBookNowCartItem(uid, catalogId, packageId);

      res.json({
        success: true,
        data,
      });
    } catch (error: any) {
      logger.error('Error removing book now cart item', {
        uid: req.user?.uid,
        error: error.message,
      });
      res.status(error.message?.includes('required') ? 400 : 500).json({
        success: false,
        error: error.message || 'Failed to remove cart item',
      });
    }
  }

  /**
   * DELETE /api/v1/profiles/me/book-now-cart
   */
  static async clearBookNowCart(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const data = await ProfileService.clearBookNowCart(uid);

      res.json({
        success: true,
        data,
      });
    } catch (error: any) {
      logger.error('Error clearing book now cart', {
        uid: req.user?.uid,
        error: error.message,
      });
      res.status(500).json({
        success: false,
        error: error.message || 'Failed to clear book now cart',
      });
    }
  }

  /**
   * PUT /api/v1/profiles/me/keyword-alerts
   * Save user's selected keywords for alerts
   */
  static async updateKeywordAlerts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const { keywords } = req.body;

      if (!Array.isArray(keywords)) {
        res.status(400).json({
          success: false,
          error: 'Keywords must be an array'
        });
        return;
      }

      const normalizedKeywords = keywords
        .map((k) => (typeof k === 'string' ? k.trim().toLowerCase() : ''))
        .filter((k) => k.length >= 2 && k.length <= 30)
        .slice(0, 10);

      const profile = await ProfileService.updateKeywordAlerts(uid, normalizedKeywords);

      logger.info('ProfileController.updateKeywordAlerts: Keywords updated', {
        uid,
        keywordCount: normalizedKeywords.length
      });

      res.json({
        success: true,
        data: {
          keywords: profile.savedKeywords?.keywords || []
        }
      });
    } catch (error: any) {
      logger.error('Error updating keyword alerts', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to update keyword alerts'
      });
    }
  }

  /**
   * GET /api/v1/profiles/me/keyword-alerts
   * Get user's selected keywords for alerts
   */
  static async getKeywordAlerts(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const uid = req.user!.uid;
      const profile = await ProfileService.getMyProfile(uid);

      res.json({
        success: true,
        data: {
          keywords: profile.savedKeywords?.keywords || []
        }
      });
    } catch (error: any) {
      logger.error('Error getting keyword alerts', {
        uid: req.user?.uid,
        error: error.message
      });
      res.status(500).json({
        success: false,
        error: 'Failed to get keyword alerts'
      });
    }
  }

  /**
   * POST /api/v1/profiles/check-phone
   * Check if a phone number is available (not already used by another profile).
   */
  static async checkPhoneAvailability(req: AuthenticatedRequest, res: Response): Promise<void> {
    const { phone } = req.body;
    const currentUid = req.user!.uid;

    if (!phone || typeof phone !== 'string') {
      res.status(400).json({ success: false, error: 'Phone number is required' });
      return;
    }

    const { normalizePhoneToE164, isPhoneUsedGlobally } = await import('../utils/phoneUtils');
    const normalised = normalizePhoneToE164(phone.trim());

    try {
      const usage = await isPhoneUsedGlobally(normalised, currentUid);

      if (!usage.used) {
        res.json({ success: true, available: true });
        return;
      }

      res.json({
        success: true,
        available: false,
        message: 'This mobile number is already linked to another account. Please use a different number.',
      });
    } catch (error: any) {
      logger.error('checkPhoneAvailability error', { error: error.message });
      res.status(500).json({ success: false, error: 'Failed to check phone availability' });
    }
  }

  /**
   * PUT /api/v1/profiles/change-phone
   * Update the authenticated user's phone number after OTP verification.
   * Identified by Firebase UID — never changes UID.
   */
  static async changePhone(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;
    const { phone } = req.body;

    if (!phone || typeof phone !== 'string') {
      res.status(400).json({ success: false, error: 'Phone number is required' });
      return;
    }

    const { normalizePhoneToE164, isPhoneUsedGlobally } = await import('../utils/phoneUtils');
    const normalised = normalizePhoneToE164(phone.trim());

    try {
      const usage = await isPhoneUsedGlobally(normalised, uid);
      if (usage.used) {
        res.status(409).json({
          success: false,
          error: 'This mobile number is already linked to another account. Please use a different number.',
        });
        return;
      }

      const updated = await Profile.findOneAndUpdate(
        { uid },
        { $set: { phone: normalised, phoneVerified: true } },
        { new: true, runValidators: true }
      ).lean();

      if (!updated) {
        res.status(404).json({ success: false, error: 'Profile not found' });
        return;
      }

      logger.info('Phone number updated', { uid, phone: normalised });
      res.json({ success: true, data: updated });
    } catch (error: any) {
      // Handle MongoDB duplicate key error (race condition)
      if (error.code === 11000) {
        res.status(409).json({
          success: false,
          error: 'This mobile number is already linked to another account. Please use a different number.',
        });
        return;
      }
      logger.error('changePhone error', { uid, error: error.message });
      res.status(500).json({ success: false, error: 'Failed to update phone number' });
    }
  }

  static async sendAlternatePhoneOtp(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;
    const { phone } = req.body;

    if (!phone || typeof phone !== 'string') {
      res.status(400).json({ success: false, error: 'Phone number is required' });
      return;
    }

    try {
      const { AlternatePhoneService } = await import('../services/AlternatePhoneService');
      const result = await AlternatePhoneService.sendAlternateAddOtp(uid, phone);
      if (!result.success) {
        res.status(409).json(result);
        return;
      }
      res.json(result);
    } catch (error: any) {
      const isCooldown = /please wait/i.test(String(error.message || ''));
      if (isCooldown) {
        logger.warn('sendAlternatePhoneOtp cooldown', { uid, error: error.message });
      } else {
        logger.error('sendAlternatePhoneOtp error', { uid, error: error.message });
      }
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to send verification code',
      });
    }
  }

  static async verifyAlternatePhoneOtp(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;
    const { phone, otp } = req.body;

    if (!phone || typeof phone !== 'string' || !otp) {
      res.status(400).json({ success: false, error: 'Phone number and OTP are required' });
      return;
    }

    try {
      const { AlternatePhoneService } = await import('../services/AlternatePhoneService');
      const result = await AlternatePhoneService.verifyAndSaveAlternate(uid, phone, otp);
      if (!result.success) {
        res.status(409).json(result);
        return;
      }
      res.json(result);
    } catch (error: any) {
      logger.error('verifyAlternatePhoneOtp error', { uid, error: error.message });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to verify alternate phone number',
      });
    }
  }

  static async removeAlternatePhone(req: AuthenticatedRequest, res: Response): Promise<void> {
    const uid = req.user!.uid;

    try {
      const { AlternatePhoneService } = await import('../services/AlternatePhoneService');
      const result = await AlternatePhoneService.removeAlternate(uid);
      res.json(result);
    } catch (error: any) {
      logger.error('removeAlternatePhone error', { uid, error: error.message });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to remove alternate phone number',
      });
    }
  }

  static async verifyAlternatePhoneFirebase(req: AuthenticatedRequest, res: Response): Promise<void> {
    const authHeader = req.headers.authorization || '';
    const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const { phone, alternateIdToken, originalIdToken: bodyOriginalToken } = req.body || {};
    const originalIdToken =
      (typeof bodyOriginalToken === 'string' && bodyOriginalToken.trim()) || headerToken;

    if (!phone || typeof phone !== 'string' || !alternateIdToken || !originalIdToken) {
      res.status(400).json({
        success: false,
        error: 'Phone number and verification tokens are required',
      });
      return;
    }

    try {
      const { AlternatePhoneService } = await import('../services/AlternatePhoneService');
      const result = await AlternatePhoneService.verifyAndSaveAlternateFirebase(
        originalIdToken,
        phone,
        alternateIdToken
      );
      if (!result.success) {
        res.status(409).json(result);
        return;
      }
      res.json(result);
    } catch (error: any) {
      logger.error('verifyAlternatePhoneFirebase error', { error: error.message });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to verify alternate phone number',
      });
    }
  }

  /**
   * GET /api/v1/profiles/internal/helper-availability-by-city
   * Service-to-service: Book Now / catalog area checks use live tasker counts by city.
   */
  static async checkHelperAvailabilityByCity(req: Request, res: Response): Promise<void> {
    try {
      const city = typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const pinCode = typeof req.query.pinCode === 'string' ? req.query.pinCode.trim() : '';
      const firebaseUid =
        typeof req.query.firebaseUid === 'string' ? req.query.firebaseUid.trim() : '';
      const lat =
        req.query.lat !== undefined ? parseFloat(String(req.query.lat)) : undefined;
      const lng =
        req.query.lng !== undefined ? parseFloat(String(req.query.lng)) : undefined;
      const limit =
        req.query.limit !== undefined ? parseInt(String(req.query.limit), 10) : 1;

      const result = await ProfileService.resolveBookNowHelperAvailability({
        firebaseUid: firebaseUid || undefined,
        city: city || undefined,
        pinCode: pinCode || undefined,
        lat: Number.isFinite(lat) ? lat : undefined,
        lng: Number.isFinite(lng) ? lng : undefined,
        limit,
      });

      const profileLocation = firebaseUid
        ? await Profile.findOne({ uid: firebaseUid }).select('location').lean()
        : null;
      const loc = profileLocation?.location as {
        address?: string;
        city?: string;
        state?: string;
        addressDetails?: { city?: string; area?: string; state?: string };
      } | undefined;

      const serviceability = resolveLocationServiceability({
        checkPerformed: result.checkPerformed,
        hasHelpers: result.hasHelpers,
        location: {
          city: result.resolvedCity ?? city,
          area: loc?.addressDetails?.area,
          state: loc?.addressDetails?.state ?? loc?.state,
          address: loc?.address,
        },
      });

      res.json({
        success: true,
        data: {
          city: result.resolvedCity ?? city,
          resolvedCity: result.resolvedCity,
          serviceable: serviceability.isServiceable,
          canPostTask: serviceability.canPostTask,
          canBookService: serviceability.canBookService,
          isHardcodedSupported: serviceability.isHardcodedSupported,
          hasHelpers: result.hasHelpers,
          count: result.count,
          checkPerformed: result.checkPerformed,
        },
      });
    } catch (error: any) {
      logger.error('ProfileController.checkHelperAvailabilityByCity error', {
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to check helper availability',
      });
    }
  }

  /**
   * GET /api/v1/profiles/nearby-helpers
   * Returns helpers (taskers) near the caller's location.
   *
   * Query params:
   *   lat, lng      – coordinates (float)
   *   radiusKm      – search radius in km (default 50, max 200)
   *   city          – city name
   *   area          – locality / area name (e.g. "Banjara Hills")
   *   state         – state name
   *   pinCode       – postal / pin code
   *   fullAddress   – full geocoded address string (token source)
   *   limit         – max results (default 20, max 50)
   */
  static async getNearbyHelpers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const limit = req.query.limit !== undefined ? parseInt(String(req.query.limit), 10) : 20;
      const callerUid = req.user?.uid?.trim();

      if (!callerUid) {
        res.status(401).json({
          success: false,
          error: 'Authentication required',
        });
        return;
      }

      // Same as check-taskers-from-my-profile.js — city from Mongo profile by Firebase uid.
      // Optional ?city= only when profile has no resolvable city (mobile cache fallback).
      const queryCity =
        typeof req.query.city === 'string' ? req.query.city.trim() : '';
      const lat = req.query.lat !== undefined ? parseFloat(String(req.query.lat)) : undefined;
      const lng = req.query.lng !== undefined ? parseFloat(String(req.query.lng)) : undefined;
      const requiredCategory =
        typeof req.query.requiredCategory === 'string'
          ? req.query.requiredCategory.trim()
          : undefined;
      const result = await ProfileService.resolvePosterHelperAvailability({
        firebaseUid: callerUid,
        city: queryCity || undefined,
        lat: Number.isFinite(lat) ? lat : undefined,
        lng: Number.isFinite(lng) ? lng : undefined,
        requiredCategory,
        limit,
      });

      res.json({
        success: true,
        helpers: result.helpers,
        count: result.count,
        hasHelpers: result.hasHelpers,
        checkPerformed: result.checkPerformed,
        resolvedCity: result.resolvedCity,
        callerUid,
      });
    } catch (error: any) {
      logger.error('ProfileController.getNearbyHelpers error', { error: error.message });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch nearby helpers',
      });
    }
  }

  /**
   * POST /api/v1/profiles/location-notify
   * Save an active notify-me request for the caller's profile location.
   */
  static async createLocationNotifyRequest(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const uid = req.user?.uid?.trim();
    if (!uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    try {
      const { LocationNotifyService } = await import('../services/LocationNotifyService');
      const result = await LocationNotifyService.createNotifyRequest(uid);
      res.status(result.created ? 201 : 200).json({
        success: true,
        created: result.created,
        data: {
          userId: result.request.userId,
          city: result.request.city,
          locality: result.request.locality,
          coordinates: result.request.coordinates,
          status: result.request.status,
          createdAt: result.request.createdAt,
          notifiedAt: result.request.notifiedAt,
        },
        message: result.created
          ? 'We will notify you when helpers become available in your area.'
          : 'You are already on the notify list for this location.',
      });
    } catch (error: any) {
      logger.error('ProfileController.createLocationNotifyRequest error', {
        uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to save notify request',
      });
    }
  }

  /**
   * GET /api/v1/profiles/location-notify/me
   * Check whether the caller already has an active notify request for their location.
   */
  static async getLocationNotifyRequestStatus(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const uid = req.user?.uid?.trim();
    if (!uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    try {
      const { LocationNotifyService } = await import('../services/LocationNotifyService');
      const status = await LocationNotifyService.getNotifyRequestStatus(uid);
      res.json({ success: true, data: status });
    } catch (error: any) {
      logger.error('ProfileController.getLocationNotifyRequestStatus error', {
        uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch notify request status',
      });
    }
  }

  /**
   * POST /api/v1/profiles/instant-services-notify
   * Save a notify-me request for instant services launch.
   */
  static async createInstantServicesNotifyRequest(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const uid = req.user?.uid?.trim();
    if (!uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    try {
      const { InstantServicesNotifyService } = await import('../services/InstantServicesNotifyService');
      const result = await InstantServicesNotifyService.createNotifyRequest(uid);
      res.status(result.created ? 201 : 200).json({
        success: true,
        created: result.created,
        data: {
          userId: result.request.userId,
          status: result.request.status,
          createdAt: result.request.createdAt,
          notifiedAt: result.request.notifiedAt,
        },
        message: result.created
          ? 'We will notify you when instant services launch.'
          : 'You are already on the instant services notify list.',
      });
    } catch (error: any) {
      logger.error('ProfileController.createInstantServicesNotifyRequest error', {
        uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to save instant services notify request',
      });
    }
  }

  /**
   * GET /api/v1/profiles/instant-services-notify/me
   * Check whether the caller already has an active instant services notify request.
   */
  static async getInstantServicesNotifyRequestStatus(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    const uid = req.user?.uid?.trim();
    if (!uid) {
      res.status(401).json({ success: false, error: 'Authentication required' });
      return;
    }

    try {
      const { InstantServicesNotifyService } = await import('../services/InstantServicesNotifyService');
      const status = await InstantServicesNotifyService.getNotifyRequestStatus(uid);
      res.json({ success: true, data: status });
    } catch (error: any) {
      logger.error('ProfileController.getInstantServicesNotifyRequestStatus error', {
        uid,
        error: error.message,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch instant services notify request status',
      });
    }
  }
}
