import { Request, Response } from 'express';
import { ProfileService } from '../services/ProfileService';
import logger from '../config/logger';
import { BadRequestError } from '../errors/AppError';
import { WHATSAPP_PARTNER_CATEGORY_GROUPS } from '../constants/whatsappPartnerCategories';

interface AuthenticatedRequest extends Request {
  admin?: {
    userId?: string;
  };
}

export class UserController {
  static async listApprovedPartnerAreaData(req: Request, res: Response): Promise<void> {
    try {
      const excludePhones = typeof req.query.excludePhones === 'string'
        ? req.query.excludePhones.split(',').map((phone) => phone.trim()).filter(Boolean)
        : [];
      const data = await ProfileService.listApprovedPartnerAreaData(excludePhones);
      res.json({ success: true, data });
    } catch (error: any) {
      logger.error('Error in listApprovedPartnerAreaData:', {
        error: error.message,
        stack: error.stack,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch approved partner area data',
      });
    }
  }

  /**
   * GET /api/v1/users/whatsapp-categories
   * Return the registration groups shown in the Partner Registrations filters.
   */
  static async listWhatsAppCategories(_req: Request, res: Response): Promise<void> {
    res.json({
      success: true,
      data: WHATSAPP_PARTNER_CATEGORY_GROUPS.map(({ id, name }) => ({ id, name })),
    });
  }

  /**
   * POST /api/v1/users/whatsapp-audience
   * Return a page of distinct profile UIDs for an app and optional partner filters.
   */
  static async listWhatsAppAudience(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { app, categories = [], cities = [], workAreas = [], page = 1, limit = 500 } = req.body || {};
      const apps = ['customer_app', 'helper_app', 'seller_app'];
      const isPartnerApp = app === 'helper_app';
      const isCustomerApp = app === 'customer_app';
      const isValidStringList = (values: unknown, maxItems: number) =>
        Array.isArray(values) &&
        values.length <= maxItems &&
        values.every((value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 120);

      if (
        !apps.includes(app) ||
        !isValidStringList(categories, 50) ||
        !isValidStringList(cities, 100) ||
        !isValidStringList(workAreas, 5000) ||
        !Number.isInteger(page) ||
        page < 1 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500 ||
        (isPartnerApp && (categories.length === 0 || cities.length === 0 || workAreas.length === 0)) ||
        (isCustomerApp && (categories.length > 0 || workAreas.length > 0)) ||
        (!isPartnerApp && !isCustomerApp && (categories.length > 0 || cities.length > 0 || workAreas.length > 0))
      ) {
        throw new BadRequestError('Invalid WhatsApp audience filters');
      }

      const result = await ProfileService.listWhatsAppAudience({
        app,
        categories,
        cities,
        workAreas,
        page,
        limit,
      });

      res.json({
        success: true,
        data: result.uids,
        pagination: {
          page,
          limit,
          total: result.total,
          pages: Math.ceil(result.total / limit),
        },
      });
    } catch (error: any) {
      logger.error('Error in listWhatsAppAudience:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to list WhatsApp audience',
      });
    }
  }

  /**
   * GET /api/v1/users/stats/roles
   * Aggregate role counts from profiles collection (admin/service).
   */
  static async getRoleCountsForAdmin(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const result = await ProfileService.getRoleCountsForAdmin();

      res.json({
        success: true,
        data: result,
      });
    } catch (error: any) {
      logger.error('Error in getRoleCountsForAdmin:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to get role counts',
      });
    }
  }

  /**
   * POST /api/v1/users/cleanup/no-role
   * Preview (dry_run=true, default) or delete users with no saved role.
   * Pass ?dry_run=false in body/query to actually delete.
   */
  static async cleanupUsersWithoutRoles(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      // Support both query param and body to allow GET-style dry-run checks
      const dryRunParam = req.query.dry_run ?? (req.body && req.body.dry_run);
      const dryRun = dryRunParam === undefined ? true : String(dryRunParam) !== 'false';

      // Firebase Auth users are KEPT unless this is explicitly requested — deleting
      // them rotates the UID and orphans downstream records (Seller.userId etc.).
      const fbParam = req.query.delete_firebase_users ?? (req.body && req.body.delete_firebase_users);
      const deleteFirebaseUsers = String(fbParam) === 'true';

      logger.info(`[cleanupUsersWithoutRoles] Called — dryRun=${dryRun} deleteFirebaseUsers=${deleteFirebaseUsers}`, {
        adminId: req.admin?.userId,
      });

      const result = await ProfileService.cleanupUsersWithoutRoles(dryRun, deleteFirebaseUsers);

      res.json({
        success: true,
        data: result,
        message: dryRun
          ? `Dry run: found ${result.count} users with no role. Pass dry_run=false to delete.`
          : `Deleted ${result.deletedCount} of ${result.count} users with no role.`,
      });
    } catch (error: any) {
      logger.error('Error in cleanupUsersWithoutRoles:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to cleanup users without roles',
      });
    }
  }

  /**
   * GET /api/v1/users
   * List users with filters (admin)
   */
  static async listUsersForAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const {
        page = '1',
        limit = '20',
        search,
        status,
        role,
        category,
        isAadhaarVerified,
        hasLocation,
        isCertified,
        registrationCompletion,
        isPaymentTester,
        createdFrom,
        createdTo,
        sortBy = 'createdAt',
        sortOrder = 'desc',
        area,
        excludePhones,
      } = req.query;

      const parsedAadhaarVerified =
        typeof isAadhaarVerified === 'string'
          ? isAadhaarVerified === 'true'
            ? true
            : isAadhaarVerified === 'false'
              ? false
              : undefined
          : undefined;

      const parsedCertified =
        typeof isCertified === 'string'
          ? isCertified === 'true'
            ? true
            : isCertified === 'false'
              ? false
              : undefined
          : undefined;
      const parsedPaymentTester =
        typeof isPaymentTester === 'string'
          ? isPaymentTester === 'true'
            ? true
            : isPaymentTester === 'false'
              ? false
              : undefined
          : undefined;

      const result = await ProfileService.listUsersForAdmin({
        page: parseInt(page as string),
        limit: parseInt(limit as string),
        search: search as string,
        status: status as string,
        role: role as string,
        category: category as string,
        city: req.query.city as string,
        workArea: req.query.workArea as string,
        workAreaIds:
          typeof req.query.workAreaIds === 'string'
            ? req.query.workAreaIds.split(',').map((id) => id.trim()).filter(Boolean)
            : undefined,
        serviceAreaIds:
          typeof req.query.serviceAreaIds === 'string'
            ? req.query.serviceAreaIds.split(',').map((id) => id.trim()).filter(Boolean)
            : undefined,
        nearbyTownIds:
          typeof req.query.nearbyTownIds === 'string'
            ? req.query.nearbyTownIds.split(',').map((id) => id.trim()).filter(Boolean)
            : undefined,
        area: area as string,
        includeSummary:
          typeof req.query.includeSummary === 'string'
            ? req.query.includeSummary === 'true'
            : undefined,
        isAadhaarVerified: parsedAadhaarVerified,
        submittedPartnersOnly:
          typeof req.query.submittedPartnersOnly === 'string'
            ? req.query.submittedPartnersOnly === 'true'
            : undefined,
        hasLocation:
          typeof hasLocation === 'string'
            ? hasLocation === 'true'
            : undefined,
        registrationCompletion:
          registrationCompletion === 'complete' ||
          registrationCompletion === 'incomplete'
            ? registrationCompletion
            : undefined,
        isCertified: parsedCertified,
        isPaymentTester: parsedPaymentTester,
        createdFrom: createdFrom as string,
        createdTo: createdTo as string,
        sortBy: sortBy as string,
        sortOrder: sortOrder as 'asc' | 'desc',
        uids: typeof req.query.uids === 'string' ? req.query.uids : undefined,
        excludePhones:
          typeof excludePhones === 'string'
            ? excludePhones.split(',').map((phone) => phone.trim()).filter(Boolean)
            : [],
      });

      res.json({
        success: true,
        data: result.data,
        pagination: result.pagination,
        summary: result.summary,
      });
    } catch (error: any) {
      logger.error('Error in listUsersForAdmin:', {
        error: error.message,
        stack: error.stack,
        query: req.query,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to list users',
        details: process.env.NODE_ENV === 'development' ? error.stack : undefined,
      });
    }
  }

  /**
   * GET /api/v1/users/areas/hyderabad
   * List distinct Hyderabad sub-areas for admin filters.
   */
  static async getHyderabadSubAreasForAdmin(_req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const areas = await ProfileService.getHyderabadSubAreas();
      res.json({ success: true, data: areas });
    } catch (error: any) {
      logger.error('Error in getHyderabadSubAreasForAdmin:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to list Hyderabad sub-areas',
      });
    }
  }

  /**
   * GET /api/v1/users/:userId
   * Get user by UID (admin) - returns full profile data
   */
  static async getUserForAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;

      if (!userId) {
        throw new BadRequestError('User ID is required');
      }

      const profile = await ProfileService.getUserForAdmin(userId);

      res.json({
        success: true,
        data: profile,
      });
    } catch (error: any) {
      logger.error('Error in getUserForAdmin:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to get user',
      });
    }
  }

  /**
   * PATCH /api/v1/users/:userId
   * Update user (admin)
   */
  static async updateUserForAdmin(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;
      const updates = req.body;
      const adminUserId = req.headers['x-user-id'] as string;

      if (!userId) {
        throw new BadRequestError('User ID is required');
      }

      const updatedProfile = await ProfileService.updateUserForAdmin(
        userId,
        updates,
        adminUserId
      );

      res.json({
        success: true,
        data: updatedProfile,
      });
    } catch (error: any) {
      logger.error('Error in updateUserForAdmin:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to update user',
      });
    }
  }

  /**
   * POST /api/v1/users/:userId/ban
   * Ban user (admin)
   */
  static async banUser(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;
      const { reason } = req.body;
      const adminUserId = req.headers['x-user-id'] as string;

      if (!userId) {
        throw new BadRequestError('User ID is required');
      }

      if (!reason || !reason.trim()) {
        throw new BadRequestError('Ban reason is required');
      }

      const updatedProfile = await ProfileService.banUser(userId, reason, adminUserId);

      res.json({
        success: true,
        data: updatedProfile,
        message: 'User banned successfully',
      });
    } catch (error: any) {
      logger.error('Error in banUser:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to ban user',
      });
    }
  }

  /**
   * POST /api/v1/users/:userId/unban
   * Unban user (admin)
   */
  static async unbanUser(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;
      const adminUserId = req.headers['x-user-id'] as string;

      if (!userId) {
        throw new BadRequestError('User ID is required');
      }

      const updatedProfile = await ProfileService.unbanUser(userId, adminUserId);

      res.json({
        success: true,
        data: updatedProfile,
        message: 'User unbanned successfully',
      });
    } catch (error: any) {
      logger.error('Error in unbanUser:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to unban user',
      });
    }
  }

  /**
   * POST /api/v1/users/:userId/suspend
   * Suspend user (admin)
   */
  static async suspendUser(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;
      const { reason } = req.body;
      const adminUserId = req.headers['x-user-id'] as string;

      if (!userId) {
        throw new BadRequestError('User ID is required');
      }

      if (!reason || !reason.trim()) {
        throw new BadRequestError('Suspend reason is required');
      }

      const updatedProfile = await ProfileService.suspendUser(userId, reason, adminUserId);

      res.json({
        success: true,
        data: updatedProfile,
        message: 'User suspended successfully',
      });
    } catch (error: any) {
      logger.error('Error in suspendUser:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to suspend user',
      });
    }
  }

  /**
   * POST /api/v1/users/:userId/unsuspend
   * Unsuspend user (admin)
   */
  static async unsuspendUser(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;
      const adminUserId = req.headers['x-user-id'] as string;

      if (!userId) {
        throw new BadRequestError('User ID is required');
      }

      const updatedProfile = await ProfileService.unsuspendUser(userId, adminUserId);

      res.json({
        success: true,
        data: updatedProfile,
        message: 'User unsuspended successfully',
      });
    } catch (error: any) {
      logger.error('Error in unsuspendUser:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to unsuspend user',
      });
    }
  }
  /**
   * GET /api/v1/users/helpers/search?q=<query>
   * Search helpers (taskers) by name or phone number (admin use for Assign Helper modal).
   */
  static async searchHelpers(req: AuthenticatedRequest, res: Response): Promise<void> {
    try {
      const q = (req.query.q as string || '').trim();
      if (!q) {
        res.json({ success: true, data: [] });
        return;
      }
      const helpers = await ProfileService.searchHelpers(q);
      res.json({ success: true, data: helpers });
    } catch (error: any) {
      logger.error('Error in searchHelpers:', error);
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to search helpers',
      });
    }
  }

  /**
   * GET /api/v1/users/customers/promotional-audience
   * List active customer users for manual promotional dispatch.
   */
  static async getPromotionalCustomerAudience(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    try {
      const { limit, cursor, type, uids, createdFrom, createdTo } = req.query;
      const result = await ProfileService.getPromotionalCustomerAudience({
        limit: typeof limit === 'string' ? parseInt(limit, 10) : undefined,
        cursor: typeof cursor === 'string' ? cursor : undefined,
        type: typeof type === 'string' ? type : undefined,
        createdFrom: typeof createdFrom === 'string' ? createdFrom : undefined,
        createdTo: typeof createdTo === 'string' ? createdTo : undefined,
        uids:
          typeof uids === 'string'
            ? uids.split(',').map((uid) => uid.trim()).filter(Boolean)
            : undefined,
      });

      res.json({
        success: true,
        data: result.data,
        pagination: result.pagination,
      });
    } catch (error: any) {
      logger.error('Error in getPromotionalCustomerAudience:', {
        error: error.message,
        cursor: req.query.cursor,
        limit: req.query.limit,
        type: req.query.type,
        createdFrom: req.query.createdFrom,
        createdTo: req.query.createdTo,
        uids: req.query.uids,
        stack: error.stack,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to fetch promotional customer audience',
      });
    }
  }

  /**
   * POST /api/v1/users/customers/promotional-campaigns/whatsapp
   * Execute or preview a bulk WhatsApp marketing campaign for customer cohorts.
   */
  static async sendPromotionalWhatsAppCampaign(
    req: AuthenticatedRequest,
    res: Response,
  ): Promise<void> {
    try {
      const {
        templateKey,
        createdFrom,
        createdTo,
        cursor,
        limit,
        dryRun,
        preferenceCategory,
        uids,
      } = req.body || {};

      const result = await ProfileService.executePromotionalWhatsAppCampaign({
        templateKey: String(templateKey || '').trim(),
        createdFrom: typeof createdFrom === 'string' ? createdFrom : undefined,
        createdTo: typeof createdTo === 'string' ? createdTo : undefined,
        cursor: typeof cursor === 'string' ? cursor : undefined,
        limit:
          typeof limit === 'number'
            ? limit
            : typeof limit === 'string'
              ? parseInt(limit, 10)
              : undefined,
        dryRun:
          typeof dryRun === 'boolean'
            ? dryRun
            : typeof dryRun === 'string'
              ? dryRun !== 'false'
              : undefined,
        preferenceCategory:
          preferenceCategory === 'promotions' ? 'promotions' : 'marketing',
        uids: Array.isArray(uids)
          ? uids.map((uid) => String(uid || '').trim()).filter(Boolean)
          : undefined,
      });

      res.json({
        success: true,
        data: result,
        message: result.campaign.dryRun
          ? 'Promotional WhatsApp campaign preview generated'
          : 'Promotional WhatsApp campaign processed',
      });
    } catch (error: any) {
      logger.error('Error in sendPromotionalWhatsAppCampaign:', {
        error: error.message,
        body: req.body,
        stack: error.stack,
      });
      res.status(error.statusCode || 500).json({
        success: false,
        error: error.message || 'Failed to process promotional WhatsApp campaign',
      });
    }
  }
}
