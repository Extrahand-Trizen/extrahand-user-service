import Profile, { IProfile, IProfileDocument } from '../models/Profile';
import { getKycSessionModel, IKycSession } from '../models/KycSession';
import { ILocation, RegisteredAddress } from '../types';
import { NotFoundError, BadRequestError, InternalServerError } from '../errors/AppError';
import logger from '../config/logger';
import mongoose from 'mongoose';
import { getConnectionStatus } from '../config/database';
import axios from 'axios';
import { validateEnv } from '../config/env';
import { auth } from '../config/firebase';
import { statsService } from './StatsService';
import { ALL_PRIMARY_CATEGORIES } from '../constants/categories';
import { normalizeProfileLocationParts } from '../utils/normalizeProfileLocation';
import { MainAdminNotificationClient } from '../clients/MainAdminNotificationClient';
import NotificationPreferences from '../models/NotificationPreferences';
import { DialogWhatsAppClient } from '../clients/DialogWhatsAppClient';
import { findActiveProfileByUidOrPhone } from '../utils/identityReconciliation';
import { TELANGANA_SERVICE_AREAS } from '../constants/locations/telanganaServiceAreas';
import { WHATSAPP_PARTNER_CATEGORY_GROUPS } from '../constants/whatsappPartnerCategories';
type CanonicalRole = 'helper' | 'customer' | 'partner' | 'seller';

const PROMOTIONAL_WHATSAPP_DATE_PRESETS: Record<
  string,
  { createdFrom: string; createdTo: string }
> = {
  independence_day_home_cleaning_100_off: {
    createdFrom: '2026-08-15',
    createdTo: '2026-08-15',
  },
  teej_home_cleaning_100_off: {
    createdFrom: '2026-08-16',
    createdTo: '2026-08-16',
  },
};

const CLEANING_PARTNER_CATEGORY_VALUES = [
  'cleaning',
  'home_cleaning',
  'house_cleaning',
  'regular_home_cleaning',
  'deep_cleaning',
  'kitchen_bathroom_cleaning',
  'bathroom_cleaning',
  'kitchen_cleaning',
  'sofa_carpet_cleaning',
  'carpet_cleaning',
  'sofa_cleaning',
  'office_cleaning',
  'commercial_cleaning',
  'laundry',
  'laundry_ironing',
  'wash_by_weight',
  'ironing_services',
  'shoe_cleaning',
  'car_wash',
  'car_washing',
  'basic_car_wash',
  'premium_car_wash',
  'car_interior_deep_cleaning',
  'car_sanitization',
];

const PARTNER_CATEGORY_FILTER_ALIASES: Record<string, string[]> = {
  'ac-repair': ['ac_service', 'heating_cooling'],
  'ac-repair-service': ['ac_service', 'heating_cooling'],
  'appliance-repair': ['appliance_repair', 'appliances'],
  beauty: ['beauty_services'],
  'beauty-services': ['beauty_services'],
  'car-washing': ['car_wash'],
  electrical: ['electrician'],
  electrician: ['electrical'],
  carpenter: ['carpentry'],
  carpentry: ['carpenter'],
  'delivery-pickup-services': ['delivery_logistics'],
  'driver-chauffeur': ['driving'],
  'home-cleaning': ['cleaning', 'home_cleaning'],
  'laundry-ironing': ['laundry'],
  moving: ['delivery_logistics'],
  'packers-movers': ['delivery_logistics'],
};

function normalizePhoneForCampaign(raw: unknown): string | null {
  const digits = String(raw ?? '').replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) return null;
  if (digits.length === 10) return `91${digits}`;
  return digits;
}

function toIsoString(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function collectKycDocuments(source: unknown): Array<{ label: string; url: string }> {
  const documents = new Map<string, { label: string; url: string }>();
  const urlPattern = /^(https?:\/\/|data:image\/|\/uploads\/|uploads\/)/i;
  const fieldPattern = /(aadhaar|aadhar|front|back|image|photo|document|file|url|s3|path)/i;

  const visit = (value: unknown, path: string[], depth: number) => {
    if (!value || depth > 5) return;

    if (typeof value === 'string') {
      const lastKey = path[path.length - 1] || '';
      const pathText = path.join('.');
      if (urlPattern.test(value) && fieldPattern.test(pathText)) {
        documents.set(value, {
          label: lastKey
            .replace(/([a-z])([A-Z])/g, '$1 $2')
            .replace(/[_-]+/g, ' ')
            .replace(/\b\w/g, (char) => char.toUpperCase()) || 'Aadhaar image',
          url: value,
        });
      }
      return;
    }

    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, String(index + 1)], depth + 1));
      return;
    }

    if (typeof value === 'object') {
      for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
        if (key.startsWith('$')) continue;
        visit(nestedValue, [...path, key], depth + 1);
      }
    }
  };

  visit(source, [], 0);
  return Array.from(documents.values());
}

function serializeKycSession(session: IKycSession | null): Record<string, unknown> | null {
  if (!session) return null;
  const documents = collectKycDocuments(session);

  return {
    id: session._id?.toString(),
    verificationId: session.verification_id || null,
    sessionType: session.sessionType || null,
    status: session.status ?? null,
    internalStatus: session.internalStatus || null,
    visibleStatus: session.visibleStatus || null,
    failureReason: session.failureReason || null,
    visibleFailureAt: toIsoString(session.visibleFailureAt),
    createdAt: toIsoString(session.createdAt),
    updatedAt: toIsoString(session.updatedAt),
    documents,
    imageUrls: documents.map((document) => document.url),
  };
}

function aadhaarOpsNotificationTypeFromSession(
  session: Record<string, unknown> | null,
): 'aadhaar_verification_failed' | 'aadhaar_verification_under_review' | null {
  if (!session) return null;
  const text = [
    session.visibleStatus,
    session.internalStatus,
    session.status,
  ]
    .filter((value) => value !== null && value !== undefined)
    .join(' ')
    .toLowerCase();

  if (/(failed|failure|rejected|not verified|not_verified)/.test(text)) {
    return 'aadhaar_verification_failed';
  }
  if (/(under[_\s-]?review|review|pending)/.test(text)) {
    return 'aadhaar_verification_under_review';
  }
  return null;
}

async function notifyOpsForAadhaarKycState(
  profile: any,
  session: Record<string, unknown> | null,
): Promise<void> {
  const type = aadhaarOpsNotificationTypeFromSession(session);
  if (!type) return;

  try {
    await MainAdminNotificationClient.send({
      type,
      userId: profile.uid,
      userName: profile.name || undefined,
      userEmail: profile.email || undefined,
      userPhone: profile.phone || undefined,
      status: type === 'aadhaar_verification_failed' ? 'failed' : 'under_review',
      failureReason:
        typeof session?.failureReason === 'string'
          ? session.failureReason
          : undefined,
      verificationId:
        typeof session?.verificationId === 'string' ? session.verificationId : undefined,
      sessionId:
        typeof session?.verificationId === 'string' ? session.verificationId : undefined,
      occurredAt: new Date().toISOString(),
    });
    logger.info('Sent Aadhaar KYC operations notification', {
      uid: profile.uid,
      type,
      status: session?.visibleStatus || session?.internalStatus || session?.status,
    });
  } catch (error: any) {
    logger.error('Failed to send Aadhaar KYC operations notification', {
      uid: profile.uid,
      type,
      error: error.message,
    });
  }
}

function normalizeRoles(roles: unknown): CanonicalRole[] {
  if (!Array.isArray(roles)) return [];
  const normalized = new Set<CanonicalRole>();
  for (const rawRole of roles) {
    const role = String(rawRole || '').trim().toLowerCase();
    // Map all legacy "helper/tasker" variants
    if (role === 'tasker' || role === 'helper') normalized.add('helper');
    // Map all legacy "customer/poster/requester" variants
    if (role === 'poster' || role === 'requester' || role === 'customer') normalized.add('customer');
    if (role === 'partner') normalized.add('partner');
    if (role === 'seller') normalized.add('seller');
    if (role === 'both') {
      normalized.add('helper');
      normalized.add('customer');
    }
  }
  return Array.from(normalized);
}

function derivePrimaryRole(roles: CanonicalRole[]): 'helper' | 'customer' | 'partner' | 'seller' | 'unknown' {
  if (roles.includes('seller')) return 'seller';
  if (roles.includes('helper')) return 'helper';
  if (roles.includes('customer')) return 'customer';
  if (roles.includes('partner')) return 'partner';
  return 'unknown';
}

function shouldReconcilePartnerServiceArea(
  existingProfile: Record<string, any>,
  profileData: Partial<IProfile>,
): boolean {
  const isPartner =
    Boolean(existingProfile.partnerProfile) ||
    (Array.isArray(existingProfile.roles) && existingProfile.roles.includes('partner')) ||
    (Array.isArray(profileData.roles) && profileData.roles.includes('partner'));
  const areaWasSubmitted =
    (profileData.partnerProfile as any)?.workAreas !== undefined ||
    (profileData as any).helperWorkAreas !== undefined ||
    profileData.location !== undefined ||
    (profileData as any).homeLocation !== undefined;
  return isPartner && areaWasSubmitted;
}

/** Values allowed on the Profile schema (no legacy `requester` or `both` tokens in storage). */
type PersistedRole = 'tasker' | 'poster' | 'partner' | 'seller';

/**
 * Normalizes client/legacy role labels into stored roles: poster, tasker, partner, or seller.
 * Maps legacy `requester` → poster, `performer` → tasker, legacy `both` → poster+tasker.
 * Dual capability is represented as `['poster', 'tasker']`, never a `both` string.
 */
function persistRoles(roles: unknown): PersistedRole[] {
  if (!Array.isArray(roles)) return [];
  const norm = new Set<PersistedRole>();
  for (const raw of roles) {
    const role = String(raw || '').trim().toLowerCase();
    // Customer / poster variants
    if (role === 'requester' || role === 'poster' || role === 'customer') {
      norm.add('poster');
    }
    // Helper / tasker variants
    if (role === 'tasker' || role === 'performer' || role === 'helper') {
      norm.add('tasker');
    }
    if (role === 'partner') {
      norm.add('partner');
    }
    if (role === 'seller') {
      norm.add('seller');
    }
    if (role === 'both') {
      norm.add('tasker');
      norm.add('poster');
    }
  }
  return Array.from(norm).sort() as PersistedRole[];
}

function isPartnerProfile(
  existingProfile: Pick<IProfile, 'roles' | 'partnerProfile'> | null | undefined,
  profileData: Partial<IProfile>,
): boolean {
  const roles = profileData.roles !== undefined
    ? persistRoles(profileData.roles)
    : persistRoles(existingProfile?.roles);
  return roles.includes('partner') ||
    Boolean(profileData.partnerProfile) ||
    Boolean(existingProfile?.partnerProfile);
}

function toPartnerRegisteredAddress(location: ILocation): RegisteredAddress {
  const details = location.addressDetails || {};
  return {
    type: location.type,
    coordinates: location.coordinates,
    address: location.address ?? null,
    city: details.city ?? null,
    state: details.state ?? null,
    country: details.country ?? null,
    addressDetails: {
      doorNo: details.doorNo,
      area: details.area,
      city: details.city,
      state: details.state,
      pinCode: details.pinCode,
      country: details.country,
    },
  };
}

function hasLocationData(location?: ILocation | null): boolean {
  if (!location) {
    return false;
  }
  const hasAddress = typeof location.address === 'string' && location.address.trim().length > 0;
  const hasAddressDetails = Object.values(location.addressDetails || {}).some(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
  const coordinates = location.coordinates;
  const hasCoordinates =
    Array.isArray(coordinates) &&
    coordinates.length === 2 &&
    coordinates.every(Number.isFinite) &&
    (coordinates[0] !== 0 || coordinates[1] !== 0);
  return hasAddress || hasAddressDetails || hasCoordinates;
}

const FIRST_BOOKING_PROMOTIONAL_TYPE = 'FIRST_BOOKING_100_OFF';

async function resolveFirstBookingEligibleCustomerUids(uids: string[]): Promise<Set<string>> {
  const normalizedUids = Array.from(
    new Set(
      (uids || [])
        .map((uid) => String(uid || '').trim())
        .filter(Boolean),
    ),
  );

  if (normalizedUids.length === 0) {
    return new Set<string>();
  }

  const env = validateEnv();
  if (!env.TASK_SERVICE_URL || !env.SERVICE_AUTH_TOKEN) {
    throw new Error('TASK_SERVICE_URL and SERVICE_AUTH_TOKEN are required for first-booking eligibility');
  }

  let response;
  try {
    response = await axios.post(
      `${env.TASK_SERVICE_URL.replace(/\/$/, '')}/api/v1/bookings/internal/first-booking-eligible`,
      { uids: normalizedUids },
      {
        headers: {
          'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
          'X-Service-Name': 'user-service',
        },
        timeout: 10000,
      },
    );
  } catch (error: any) {
    logger.error('Failed to resolve first-booking promotional audience from task-service', {
      requestedCount: normalizedUids.length,
      code: error?.code || null,
      status: error?.response?.status || null,
      responseData: error?.response?.data || null,
      message: error?.message || 'Unknown error',
    });
    throw new InternalServerError('Failed to resolve first-booking eligibility from task-service');
  }

  const eligibleUids = Array.isArray(response.data?.data?.eligibleUids)
    ? response.data.data.eligibleUids
    : null;

  if (!eligibleUids) {
    throw new Error('Invalid first-booking eligibility response from task-service');
  }

  return new Set(
    eligibleUids
      .map((uid: unknown) => String(uid || '').trim())
      .filter(Boolean),
  );
}

export class ProfileService {
  static async getTaskerAadhaarVerifiedCount(): Promise<number> {
    this.checkConnection();

    return Profile.countDocuments({
      'dataPrivacy.accountDeleted': { $ne: true },
      isAadhaarVerified: true,
      roles: { $in: ['tasker', 'both', 'helper'] },
    });
  }

  static async getTaskerCategoryCountsForAdmin(): Promise<{
    categories: Array<{ category: string; helperCount: number }>;
    summary: {
      totalHelpers: number;
      categorizedHelpers: number;
      uncategorizedHelpers: number;
    };
  }> {
    this.checkConnection();

    const baseMatch = {
      'dataPrivacy.accountDeleted': { $ne: true },
      roles: { $in: ['tasker', 'both', 'helper'] },
    };

    const [totalHelpers, categorizedHelpersAgg, rows] = await Promise.all([
      Profile.countDocuments(baseMatch),
      Profile.aggregate([
        { $match: baseMatch },
        {
          $project: {
            categories: {
              $setUnion: [
                [
                  {
                    $trim: {
                      input: {
                        $toLower: { $ifNull: ['$skills.primaryCategory', ''] },
                      },
                    },
                  },
                ],
                {
                  $map: {
                    input: { $ifNull: ['$skills.list', []] },
                    as: 'skill',
                    in: {
                      $trim: {
                        input: {
                          $toLower: { $ifNull: ['$$skill.category', ''] },
                        },
                      },
                    },
                  },
                },
              ],
            },
          },
        },
        {
          $project: {
            hasCategory: {
              $gt: [
                {
                  $size: {
                    $filter: {
                      input: '$categories',
                      as: 'c',
                      cond: { $gt: [{ $strLenCP: '$$c' }, 0] },
                    },
                  },
                },
                0,
              ],
            },
          },
        },
        { $match: { hasCategory: true } },
        { $count: 'count' },
      ]),
      Profile.aggregate([
      {
        $match: baseMatch,
      },
      {
        $project: {
          categories: {
            $setUnion: [
              [
                {
                  $trim: {
                    input: {
                      $toLower: { $ifNull: ['$skills.primaryCategory', ''] },
                    },
                  },
                },
              ],
              {
                $map: {
                  input: { $ifNull: ['$skills.list', []] },
                  as: 'skill',
                  in: {
                    $trim: {
                      input: {
                        $toLower: { $ifNull: ['$$skill.category', ''] },
                      },
                    },
                  },
                },
              },
            ],
          },
        },
      },
      {
        $project: {
          categories: {
            $filter: {
              input: '$categories',
              as: 'c',
              cond: { $gt: [{ $strLenCP: '$$c' }, 0] },
            },
          },
        },
      },
      { $unwind: '$categories' },
      { $group: { _id: '$categories', helperCount: { $sum: 1 } } },
      { $match: { helperCount: { $gt: 0 } } },
      { $sort: { helperCount: -1, _id: 1 } },
      { $project: { _id: 0, category: '$_id', helperCount: 1 } },
    ]),
    ]);

    const categorizedHelpers = Number(categorizedHelpersAgg?.[0]?.count || 0);
    return {
      categories: rows,
      summary: {
        totalHelpers,
        categorizedHelpers,
        uncategorizedHelpers: Math.max(0, totalHelpers - categorizedHelpers),
      },
    };
  }

  static async getCertificateReviewQueue(params: {
    page: number;
    limit: number;
    uid?: string;
    q?: string;
    city?: string;
    status?: 'pending' | 'verified' | 'rejected';
    onlyOwnReviewedDecisions?: boolean;
    reviewerUserId?: string;
    reviewerIdentities?: string[];
  }): Promise<{
    items: any[];
    pagination: { page: number; limit: number; total: number; totalPages: number };
  }> {
    this.checkConnection();

    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 20));
    const skip = (page - 1) * limit;
    const rawStatus = params.status?.trim();
    const status: 'pending' | 'verified' | 'rejected' | undefined =
      rawStatus === 'pending' || rawStatus === 'verified' || rawStatus === 'rejected'
        ? rawStatus
        : undefined;

    const uid = params.uid?.trim();
    const q = params.q?.trim();
    const city = params.city?.trim();
    const reviewerUserId = params.reviewerUserId?.trim();
    const reviewerIdentities = (params.reviewerIdentities || [])
      .map((value) => value.trim())
      .filter(Boolean);

    // Only filter by certificate status when explicitly pending | verified | rejected.
    // Empty string, unknown values, or omitted status must mean "all statuses" (do not add a bogus { status: '' } match).
    const certificateStatusMatch =
      status === 'pending'
        ? { $in: ['pending', null] }
        : status === 'verified' || status === 'rejected'
          ? status
          : undefined;
    const ownReviewedClauses: Record<string, unknown>[] = [];
    if (reviewerUserId) {
      ownReviewedClauses.push({
        'skills.list.certificates.reviewedByUserId': reviewerUserId,
      });
    }
    if (reviewerIdentities.length > 0) {
      ownReviewedClauses.push({
        'skills.list.certificates.reviewedBy': { $in: reviewerIdentities },
      });
    }
    const ownReviewedFilter =
      ownReviewedClauses.length === 0
        ? undefined
        : ownReviewedClauses.length === 1
          ? ownReviewedClauses[0]
          : { $or: ownReviewedClauses };
    let reviewedAccessMatch: Record<string, unknown> | undefined;
    if (params.onlyOwnReviewedDecisions && ownReviewedFilter) {
      if (status === 'verified' || status === 'rejected') {
        reviewedAccessMatch = ownReviewedFilter;
      } else if (!status) {
        reviewedAccessMatch = {
          $or: [
            { 'skills.list.certificates.status': { $in: ['pending', null] } },
            {
              $and: [
                { 'skills.list.certificates.status': { $in: ['verified', 'rejected'] } },
                ownReviewedFilter,
              ],
            },
          ],
        };
      }
    }

    const profileMatch: any = {
      isActive: true,
      'dataPrivacy.accountDeleted': { $ne: true },
    };
    const andFilters: any[] = [];

    if (uid) {
      andFilters.push({ uid });
    } else if (q && q.length >= 2) {
      const searchRegex = new RegExp(q, 'i');
      andFilters.push({
        $or: [
        { uid: searchRegex },
        { name: searchRegex },
        { email: searchRegex },
        { phone: searchRegex },
        ],
      });
    }

    if (city) {
      const cityRegex = new RegExp(city, 'i');
      andFilters.push({
        $or: [{ 'location.addressDetails.city': cityRegex }, { city: cityRegex }],
      });
    }

    if (andFilters.length > 0) {
      profileMatch.$and = andFilters;
    }

    const pipeline: any[] = [
      { $match: profileMatch },
      { $unwind: { path: '$skills.list', includeArrayIndex: 'skillIndex' } },
      { $unwind: { path: '$skills.list.certificates', includeArrayIndex: 'certificateIndex' } },
      {
        $match: {
          'skills.list.certificates.documentUrl': { $exists: true, $nin: [null, ''] },
          ...(certificateStatusMatch
            ? { 'skills.list.certificates.status': certificateStatusMatch }
            : {}),
          ...(reviewedAccessMatch || {}),
        },
      },
      {
        $project: {
          _id: 0,
          uid: '$uid',
          name: '$name',
          email: '$email',
          phone: '$phone',
          city: { $ifNull: ['$location.addressDetails.city', '$city'] },
          skillIndex: '$skillIndex',
          skillName: '$skills.list.name',
          certificateIndex: '$certificateIndex',
          certificate: {
            title: '$skills.list.certificates.title',
            issuedBy: '$skills.list.certificates.issuedBy',
            issuedDate: '$skills.list.certificates.issuedDate',
            uploadedAt: '$skills.list.certificates.uploadedAt',
            documentUrl: '$skills.list.certificates.documentUrl',
            verificationType: '$skills.list.certificates.verificationType',
            certificateType: '$skills.list.certificates.certificateType',
            issuingAuthority: '$skills.list.certificates.issuingAuthority',
            certificateNumber: '$skills.list.certificates.certificateNumber',
            issueDate: '$skills.list.certificates.issueDate',
            expiryDate: '$skills.list.certificates.expiryDate',
            status: '$skills.list.certificates.status',
            reviewedBy: '$skills.list.certificates.reviewedBy',
            reviewedByUserId: '$skills.list.certificates.reviewedByUserId',
            reviewedAt: '$skills.list.certificates.reviewedAt',
            rejectionReason: '$skills.list.certificates.rejectionReason',
            reviewNotes: '$skills.list.certificates.reviewNotes',
          },
          sortDate: {
            $ifNull: [
              '$skills.list.certificates.uploadedAt',
              {
                $ifNull: [
                  '$skills.list.certificates.issueDate',
                  {
                    $ifNull: ['$skills.list.certificates.issuedDate', '$updatedAt'],
                  },
                ],
              },
            ],
          },
        },
      },
      { $sort: { sortDate: -1 } },
      {
        $facet: {
          items: [{ $skip: skip }, { $limit: limit }],
          totalCount: [{ $count: 'count' }],
        },
      },
    ];

    const [result] = await Profile.aggregate(pipeline);
    const items = result?.items || [];
    const total = result?.totalCount?.[0]?.count || 0;

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Certificate review analytics (admin / operations).
   * Uses nested skills.list.certificates with documentUrl (same scope as review queue).
   */
  static async getCertificateReviewAnalytics(params: {
    from: Date;
    to: Date;
  }): Promise<{
    period: { from: string; to: string };
    snapshot: { pendingCount: number };
    decisionsInPeriod: {
      verified: number;
      rejected: number;
      total: number;
      rejectRate: number | null;
    };
    queueTimeHours: { median: number | null; average: number | null; sampleSize: number };
    byReviewer: Array<{
      reviewerKey: string;
      reviewerDisplayName: string | null;
      verified: number;
      rejected: number;
      total: number;
    }>;
    daily: Array<{ date: string; verified: number; rejected: number }>;
    topRejectionReasons: Array<{ reason: string; count: number }>;
  }> {
    this.checkConnection();

    const from = new Date(params.from);
    const to = new Date(params.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestError('Invalid from/to dates');
    }
    if (to < from) {
      throw new BadRequestError('Date range invalid: to must be >= from');
    }

    const baseProfileMatch: Record<string, unknown> = {
      isActive: true,
      'dataPrivacy.accountDeleted': { $ne: true },
    };

    const hasDoc = {
      'skills.list.certificates.documentUrl': { $exists: true, $nin: [null, ''] },
    };

    const unwindStages: any[] = [
      { $match: baseProfileMatch },
      { $unwind: { path: '$skills.list' } },
      { $unwind: { path: '$skills.list.certificates' } },
      { $match: hasDoc },
    ];

    const [pendingAgg] = await Profile.aggregate([
      ...unwindStages,
      {
        $match: {
          $or: [
            { 'skills.list.certificates.status': 'pending' },
            { 'skills.list.certificates.status': null },
            { 'skills.list.certificates.status': { $exists: false } },
          ],
        },
      },
      { $count: 'n' },
    ]);

    const pendingCount = pendingAgg?.n ?? 0;

    const withReviewDateStages: any[] = [
      ...unwindStages,
      {
        $addFields: {
          rd: {
            $convert: {
              input: '$skills.list.certificates.reviewedAt',
              to: 'date',
              onError: null,
              onNull: null,
            },
          },
          st: '$skills.list.certificates.status',
        },
      },
      {
        $match: {
          rd: { $ne: null, $gte: from, $lte: to },
          st: { $in: ['verified', 'rejected'] },
        },
      },
    ];

    const statusCounts = await Profile.aggregate([
      ...withReviewDateStages,
      { $group: { _id: '$st', c: { $sum: 1 } } },
    ]);

    let verified = 0;
    let rejected = 0;
    for (const row of statusCounts) {
      if (row._id === 'verified') verified = row.c;
      if (row._id === 'rejected') rejected = row.c;
    }
    const totalDecisions = verified + rejected;
    const rejectRate =
      totalDecisions > 0 ? Math.round((rejected / totalDecisions) * 10000) / 100 : null;

    const byReviewerRaw = await Profile.aggregate([
      ...withReviewDateStages,
      {
        $group: {
          _id: {
            key: {
              $ifNull: [
                '$skills.list.certificates.reviewedByUserId',
                '$skills.list.certificates.reviewedBy',
              ],
            },
            display: '$skills.list.certificates.reviewedBy',
          },
          verified: {
            $sum: { $cond: [{ $eq: ['$st', 'verified'] }, 1, 0] },
          },
          rejected: {
            $sum: { $cond: [{ $eq: ['$st', 'rejected'] }, 1, 0] },
          },
        },
      },
      {
        $project: {
          _id: 0,
          reviewerKey: { $toString: '$_id.key' },
          reviewerDisplayName: {
            $cond: [{ $eq: ['$_id.display', null] }, '', { $toString: '$_id.display' }],
          },
          verified: 1,
          rejected: 1,
          total: { $add: ['$verified', '$rejected'] },
        },
      },
      { $sort: { total: -1 } },
      { $limit: 200 },
    ]);

    const byReviewer = (byReviewerRaw as any[]).map((r) => ({
      reviewerKey: String(r.reviewerKey || 'unknown'),
      reviewerDisplayName: r.reviewerDisplayName ? String(r.reviewerDisplayName) : null,
      verified: r.verified || 0,
      rejected: r.rejected || 0,
      total: r.total || 0,
    }));

    const dailyRaw = await Profile.aggregate([
      ...withReviewDateStages,
      {
        $group: {
          _id: {
            day: {
              $dateToString: {
                format: '%Y-%m-%d',
                date: '$rd',
                timezone: 'Asia/Kolkata',
              },
            },
            st: '$st',
          },
          c: { $sum: 1 },
        },
      },
    ]);

    const dailyMap = new Map<string, { verified: number; rejected: number }>();
    for (const row of dailyRaw as any[]) {
      const day = row._id?.day;
      const st = row._id?.st;
      if (!day || !st) continue;
      if (!dailyMap.has(day)) {
        dailyMap.set(day, { verified: 0, rejected: 0 });
      }
      const cur = dailyMap.get(day)!;
      if (st === 'verified') cur.verified += row.c;
      if (st === 'rejected') cur.rejected += row.c;
    }
    const daily = Array.from(dailyMap.entries())
      .map(([date, v]) => ({ date, verified: v.verified, rejected: v.rejected }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const topRejectionRaw = await Profile.aggregate([
      ...withReviewDateStages,
      { $match: { st: 'rejected' } },
      {
        $group: {
          _id: {
            $trim: {
              input: {
                $ifNull: ['$skills.list.certificates.rejectionReason', ''],
              },
            },
          },
          count: { $sum: 1 },
        },
      },
      { $match: { _id: { $ne: '' } } },
      { $sort: { count: -1 } },
      { $limit: 15 },
    ]);

    const topRejectionReasons = (topRejectionRaw as any[]).map((r) => ({
      reason: String(r._id),
      count: r.count,
    }));

    const avgAgg = await Profile.aggregate([
      ...withReviewDateStages,
      {
        $addFields: {
          uploaded: {
            $convert: {
              input: '$skills.list.certificates.uploadedAt',
              to: 'date',
              onError: null,
              onNull: null,
            },
          },
        },
      },
      {
        $match: {
          uploaded: { $ne: null },
        },
      },
      {
        $addFields: {
          durMs: { $subtract: ['$rd', '$uploaded'] },
        },
      },
      {
        $match: {
          durMs: { $gte: 0, $lte: 1000 * 3600 * 24 * 90 },
        },
      },
      {
        $group: {
          _id: null,
          avgMs: { $avg: '$durMs' },
          n: { $sum: 1 },
        },
      },
    ]);

    const avgRow = avgAgg[0] as { avgMs?: number; n?: number } | undefined;
    const queueSample = await Profile.aggregate([
      ...withReviewDateStages,
      {
        $addFields: {
          uploaded: {
            $convert: {
              input: '$skills.list.certificates.uploadedAt',
              to: 'date',
              onError: null,
              onNull: null,
            },
          },
        },
      },
      {
        $match: {
          uploaded: { $ne: null },
        },
      },
      {
        $addFields: {
          durMs: { $subtract: ['$rd', '$uploaded'] },
        },
      },
      {
        $match: {
          durMs: { $gte: 0, $lte: 1000 * 3600 * 24 * 90 },
        },
      },
      { $project: { _id: 0, durMs: 1 } },
      { $sample: { size: 12000 } },
    ]);

    const durations = (queueSample as { durMs: number }[]).map((x) => x.durMs).filter((n) => Number.isFinite(n));
    durations.sort((a, b) => a - b);
    let medianMs: number | null = null;
    if (durations.length > 0) {
      const mid = Math.floor(durations.length / 2);
      medianMs =
        durations.length % 2 === 1
          ? durations[mid]
          : (durations[mid - 1] + durations[mid]) / 2;
    }

    const avgMs = avgRow?.avgMs;
    const msPerHour = 1000 * 3600;

    return {
      period: { from: from.toISOString(), to: to.toISOString() },
      snapshot: { pendingCount },
      decisionsInPeriod: {
        verified,
        rejected,
        total: totalDecisions,
        rejectRate,
      },
      queueTimeHours: {
        median: medianMs != null ? Math.round((medianMs / msPerHour) * 100) / 100 : null,
        average:
          avgMs != null && Number.isFinite(avgMs)
            ? Math.round((avgMs / msPerHour) * 100) / 100
            : null,
        sampleSize: avgRow?.n ?? 0,
      },
      byReviewer,
      daily,
      topRejectionReasons,
    };
  }

  private static normalizePortfolio(portfolio: any): any[] {
    if (!Array.isArray(portfolio)) {
      return [];
    }

    const now = new Date();

    return portfolio
      .map((item: any) => {
        const title = typeof item?.title === 'string' ? item.title.trim() : '';
        const description = typeof item?.description === 'string' ? item.description.trim() : '';
        const url = typeof item?.url === 'string' ? item.url.trim() : '';
        const images = Array.isArray(item?.images)
          ? item.images
              .map((img: any) => (typeof img === 'string' ? img.trim() : ''))
              .filter(Boolean)
              .slice(0, 8)
          : [];

        if (!title) {
          return null;
        }

        const hasUrl = !!url;
        const hasImages = images.length > 0;
        if (!hasUrl && !hasImages) {
          return null;
        }

        let normalizedUrl: string | undefined;
        if (hasUrl) {
          try {
            const parsed = new URL(url);
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
              normalizedUrl = parsed.toString();
            }
          } catch {
            normalizedUrl = undefined;
          }
        }

        if (!normalizedUrl && !hasImages) {
          return null;
        }

        return {
          title,
          description: description || undefined,
          url: normalizedUrl,
          images,
          createdAt: item?.createdAt ? new Date(item.createdAt) : now,
          updatedAt: now,
        };
      })
      .filter(Boolean)
      .slice(0, 10);
  }

  private static normalizeProfilePrivacy(profilePrivacy: any) {
    if (!profilePrivacy || typeof profilePrivacy !== 'object') {
      return null;
    }

    const visibility =
      profilePrivacy.profileVisibility === 'public' ||
      profilePrivacy.profileVisibility === 'registered_users' ||
      profilePrivacy.profileVisibility === 'connections_only' ||
      profilePrivacy.profileVisibility === 'private'
        ? profilePrivacy.profileVisibility
        : 'registered_users';

    return {
      profileVisibility: visibility,
      showEarnings: Boolean(profilePrivacy.showEarnings),
      showTaskHistory: profilePrivacy.showTaskHistory !== undefined ? Boolean(profilePrivacy.showTaskHistory) : true,
      showReviews: profilePrivacy.showReviews !== undefined ? Boolean(profilePrivacy.showReviews) : true,
      locationSharing: profilePrivacy.locationSharing !== undefined ? Boolean(profilePrivacy.locationSharing) : true,
      analyticsTracking: profilePrivacy.analyticsTracking !== undefined ? Boolean(profilePrivacy.analyticsTracking) : true,
    };
  }

  /**
   * Check MongoDB connection before operations
   */
  private static checkConnection(): void {
    if (!getConnectionStatus() && mongoose.connection.readyState !== 1) {
      logger.error('❌ MongoDB not connected. ReadyState:', mongoose.connection.readyState);
      throw new InternalServerError('Database connection unavailable. Please try again later.');
    }
  }

  /**
   * Get current user's profile
   */
  static async getMyProfile(uid: string): Promise<IProfileDocument> {
    this.checkConnection();
    const profile = await Profile.findOne({ uid })
      .select([
        // Core identity
        'uid', 'name', 'profession', 'email', 'phone',
        'alternatePhone', 'alternatePhoneVerified', 'alternatePhoneVerifiedAt',
        'client_type', 'roles', 'userType', 'isActive', 'status',
        'photoURL', 'bio', 'portfolio',
        // Verification
        'isEmailVerified', 'emailVerifiedAt',
        'isAadhaarVerified', 'aadhaarVerifiedAt', 'maskedAadhaar',
        'isPANVerified', 'panVerifiedAt', 'maskedPan',
        'isBankVerified', 'bankVerifiedAt', 'maskedBankAccount', 'bankAccount',
        'isFaceVerified', 'isAdminVerified', 'phoneVerified',
        'verificationTier', 'verificationBadge', 'lastVerifiedAt', 'roleVerifications',
        // Skills & tasks
        'skills', 'rating', 'totalReviews', 'totalTasks', 'completedTasks',
        'postedTasks', 'earnedAmount',
        // Location & addresses
        'location', 'homeLocation', 'savedAddresses',
        'partnerCurrentAddress', 'partnerRegisteredAddress',
        // Onboarding & business
        'onboardingStatus', 'business',
        // ─── PARTNER ──────────────────────────────────────────────────────────
        // partnerProfile MUST be included so the frontend can detect approved
        // partners and show the partner shell (was missing → caused cold-start bug)
        'partnerProfile', 'supplyPrograms', 'helperWorkAreas',
        // ──────────────────────────────────────────────────────────────────────
        // Registration funnel resume — MUST be present so cold-start routing
        // can read currentStep and navigate back to the correct screen.
        'registrationStatus',
        // Privacy & preferences
        'profilePrivacy', 'dataPrivacy',
        'savedKeywords', 'savedCategories', 'bookNowCart',
        'agreeTerms', 'agreeUpdates',
        'myOperatorContactId', 'myOperatorContactCreatedAt',
        // Timestamps
        'createdAt', 'updatedAt', 'lastActive',
      ].join(' '))
      .lean();

    if (!profile) {
      logger.error(`❌ [ProfileService.getMyProfile] Profile not found in DB for uid: "${uid}". This means either the profile wasn't created, or the uid doesn't match.`);
      throw new NotFoundError('Profile not found. Please complete the onboarding process.');
    }

    if ((profile as any).dataPrivacy?.accountDeleted) {
      throw new BadRequestError('This profile is no longer available');
    }

    return profile as unknown as IProfileDocument;
  }

  /**
   * Get profile by UID (public profile)
   */
  static async getProfileByUid(uid: string): Promise<IProfileDocument> {
    const profile = await Profile.findOne({ uid }).lean();

    if (!profile) {
      throw new NotFoundError('Profile not found');
    }

    if ((profile as any).dataPrivacy?.accountDeleted || profile.isActive === false) {
      throw new NotFoundError('This profile is no longer available');
    }

    return profile as unknown as IProfileDocument;
  }

  /**
   * Get profile by ObjectId (for enrichment - minimal fields only)
   */
  static async getProfileById(profileId: string): Promise<{
    _id: mongoose.Types.ObjectId;
    name: string;
    photoURL?: string | null;
    rating?: number;
    totalReviews?: number;
  } | null> {
    this.checkConnection();

    try {
      const objectId = new mongoose.Types.ObjectId(profileId);
      const profile = await Profile.findById(objectId)
        .select('_id name photoURL rating totalReviews')
        .lean();

      if (!profile) {
        return null;
      }

      return {
        _id: profile._id,
        name: profile.name || 'Anonymous',
        photoURL: profile.photoURL || null,
        rating: profile.rating || 0,
        totalReviews: profile.totalReviews || 0,
      };
    } catch (error: any) {
      logger.error('Error fetching profile by ObjectId', {
        profileId,
        error: error.message,
      });
      return null;
    }
  }

  /**
   * Get public profile by MongoDB ObjectId (full public profile)
   * Returns the same fields as the user's public profile section
   * Used when accessing profiles by MongoDB ID from the frontend
   */
  static async getPublicProfileById(profileId: string): Promise<IProfileDocument> {
    this.checkConnection();

    try {
      const objectId = new mongoose.Types.ObjectId(profileId);
      const profile = await Profile.findById(objectId)
        .select('_id uid name fullName displayName firstName lastName profession email phone roles userType skills rating totalReviews isVerified isAadhaarVerified aadhaarVerifiedAt isEmailVerified emailVerifiedAt isPANVerified panVerifiedAt maskedPan isBankVerified bankVerifiedAt photoURL bio portfolio location totalTasks completedTasks postedTasks earnedAmount business profilePrivacy dataPrivacy createdAt isActive')
        .lean();

      if (!profile) {
        throw new NotFoundError('Profile not found');
      }

      if ((profile as any).dataPrivacy?.accountDeleted || !profile.isActive) {
        throw new NotFoundError('This profile is no longer available');
      }

      return profile as unknown as IProfileDocument;
    } catch (error: any) {
      if (error instanceof NotFoundError) {
        throw error;
      }
      if (error.name === 'CastError' || error.message.includes('ObjectId')) {
        throw new NotFoundError('Invalid profile ID');
      }
      logger.error('Error fetching public profile by ObjectId', {
        profileId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get multiple profiles by ObjectIds (batch - for enrichment)
   * Returns minimal fields: _id, name, photoURL, rating, totalReviews
   */
  static async getProfilesBatch(profileIds: string[]): Promise<Map<string, {
    _id: mongoose.Types.ObjectId;
    uid?: string;
    name: string;
    phone?: string;
    alternatePhone?: string;
    photoURL?: string | null;
    rating?: number;
    totalReviews?: number;
    isVerified?: boolean;
    isAadhaarVerified?: boolean;
    isPANVerified?: boolean;
    isBankVerified?: boolean;
  }>> {
    this.checkConnection();

    const profileMap = new Map();

    if (!profileIds || profileIds.length === 0) {
      return profileMap;
    }

    try {
      const objectIds = profileIds
        .filter(id => id && mongoose.Types.ObjectId.isValid(id))
        .map(id => new mongoose.Types.ObjectId(id));

      if (objectIds.length === 0) {
        return profileMap;
      }

      const profiles = await Profile.find({ _id: { $in: objectIds } })
        .select('_id uid name phone alternatePhone photoURL rating totalReviews isVerified isAadhaarVerified isPANVerified isBankVerified')
        .lean();

      profiles.forEach(profile => {
        profileMap.set(profile._id.toString(), {
          _id: profile._id,
          uid: profile.uid,
          name: profile.name || 'Anonymous',
          phone: profile.phone,
          alternatePhone: profile.alternatePhone,
          photoURL: profile.photoURL || null,
          rating: profile.rating || 0,
          totalReviews: profile.totalReviews || 0,
          isVerified: profile.isVerified || false,
          isAadhaarVerified: profile.isAadhaarVerified || false,
          isPANVerified: profile.isPANVerified || false,
          isBankVerified: profile.isBankVerified || false,
        });
      });

      return profileMap;
    } catch (error: any) {
      logger.error('Error batch fetching profiles by ObjectId', {
        profileIdsCount: profileIds.length,
        error: error.message,
      });
      return profileMap;
    }
  }

  /**
   * Get multiple profiles by Firebase UIDs (batch - for enrichment)
   * Returns minimal fields: _id, uid, name, photoURL
   */
  static async getProfilesBatchByUids(uids: string[]): Promise<Map<string, {
    _id: mongoose.Types.ObjectId;
    uid: string;
    name: string;
    photoURL?: string | null;
  }>> {
    this.checkConnection();

    const profileMap = new Map();

    if (!uids || uids.length === 0) {
      return profileMap;
    }

    try {
      const profiles = await Profile.find({ uid: { $in: uids } })
        .select('_id uid name photoURL')
        .lean();

      profiles.forEach(profile => {
        profileMap.set(profile.uid, {
          _id: profile._id,
          uid: profile.uid,
          name: profile.name || 'Anonymous',
          photoURL: profile.photoURL || null,
        });
      });

      return profileMap;
    } catch (error: any) {
      logger.error('Error batch fetching profiles by UIDs', {
        uidsCount: uids.length,
        error: error.message,
      });
      return profileMap;
    }
  }

  /**
   * Search profiles
   */
  static async searchProfiles(query: string, limit: number = 10, excludeUid?: string): Promise<IProfileDocument[]> {
    if (!query || query.trim().length < 2) {
      throw new BadRequestError('Search query must be at least 2 characters');
    }

    const searchQuery: any = {
      isActive: true,
      'dataPrivacy.accountDeleted': { $ne: true },
      $or: [
        { name: { $regex: query.trim(), $options: 'i' } },
        { email: { $regex: query.trim(), $options: 'i' } },
        { phone: { $regex: query.trim(), $options: 'i' } }
      ]
    };

    if (excludeUid) {
      searchQuery.uid = { $ne: excludeUid };
    }

    const profiles = await Profile.find(searchQuery)
      .select('uid name profession email phone roles userType skills rating totalReviews isVerified isAadhaarVerified aadhaarVerifiedAt location')
      .limit(limit)
      .lean();

    return profiles as unknown as IProfileDocument[];
  }

  /**
   * Find users with matching skill category
   * For service-to-service calls from task-service
   * Used when a task is created to find taskers with matching skills
   * 
   * @param category - Task category (e.g., 'cleaning', 'repair')
   * @returns Promise<string[]> Array of user UIDs with matching skills
   */
  static async findUsersBySkillCategory(category: string): Promise<string[]> {
    this.checkConnection();
    
    if (!category || category.trim().length === 0) {
      logger.warn('ProfileService.findUsersBySkillCategory: Empty category provided');
      return [];
    }

    try {
      const sanitizeCategoryText = (value: string): string =>
        value
          .toLowerCase()
          .trim()
          .replace(/[\|,&]+/g, ' ')
          .replace(/\s+/g, ' ');

      const normalizedCategory = sanitizeCategoryText(category);
      const compactCategory = normalizedCategory.replace(/[\s/\-]+/g, '_');

      const categoryAliasMap: Record<string, string[]> = {
        cleaning: ['cleaning', 'house_cleaning', 'home_cleaning', 'deep_cleaning', 'maid', 'housekeeping', 'car_wash', 'car_washing', 'laundry'],
        home_cleaning: ['home_cleaning', 'house_cleaning', 'cleaning', 'deep_cleaning', 'maid', 'housekeeping'],
        bathroom_cleaning: ['bathroom_cleaning', 'bathroom', 'cleaning', 'home_cleaning', 'house_cleaning'],
        kitchen_cleaning: ['kitchen_cleaning', 'kitchen', 'cleaning', 'home_cleaning', 'house_cleaning'],
        beauty: ['beauty', 'beauty_services', 'salon', 'spa', 'makeup', 'hair', 'grooming', 'facial', 'manicure', 'pedicure'],
        repair: ['repair', 'handyperson', 'handyman', 'plumbing', 'electrical', 'carpentry', 'painting', 'appliances', 'it_support', 'laptop_repair', 'computer_repair', 'device_repair'],
        it_support: ['it_support', 'tech_support', 'computer_repair', 'laptop_repair', 'software_installation', 'network_setup'],
        delivery: ['delivery', 'courier', 'moving', 'removals', 'driving', 'driver'],
        assembly: ['assembly', 'furniture_assembly', 'installation', 'mounting'],
        gardening: ['gardening', 'landscaping', 'lawn_care', 'tree_services'],
        petcare: ['petcare', 'pet_care', 'pet_services', 'pet_sitting', 'dog_walking', 'pet_grooming'],
        other: ['other'],
      };

      const slashSegments = normalizedCategory
        .split(/[\//]+/)
        .map((token) => token.trim())
        .filter(Boolean);

      const wordSegments = normalizedCategory
        .split(/[\s/\-]+/)
        .map((token) => token.trim())
        .filter((token) => token.length > 2);

      const aliasSeedTokens = Array.from(new Set([compactCategory, ...slashSegments.map((segment) => segment.replace(/[\s\-]+/g, '_'))]));
      const aliasTokens = aliasSeedTokens.flatMap((token) => categoryAliasMap[token] || []);

      const rawTokens = [
        normalizedCategory,
        compactCategory,
        compactCategory.replace(/_/g, '-'),
        compactCategory.replace(/_/g, ' '),
        ...slashSegments,
        ...wordSegments,
        ...aliasTokens,
      ];
      const tokens = Array.from(
        new Set(
          rawTokens
            .map((token) => token.toLowerCase().trim().replace(/[\s/\-]+/g, '_'))
            .filter((token) => token.length > 0)
        )
      );

      const escapedTokens = tokens.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const exactTokenRegexes = escapedTokens.map(
        (token) => new RegExp(`^${token.replace(/_/g, '[\\s_\\-/]+')}$`, 'i')
      );

      const regexTerms = tokens
        .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .map((token) => token.replace(/_/g, '[\\s_\\-/]+'));
      const tokenRegex = new RegExp(`(${regexTerms.join('|')})`, 'i');

      const users = await Profile.find({
        isActive: true,
        roles: { $in: ['tasker', 'helper', 'performer', 'both'] },
        'dataPrivacy.accountDeleted': { $ne: true },
        $or: [
          { 'skills.primaryCategory': { $in: tokens } },
          { 'skills.primaryCategory': { $in: exactTokenRegexes } },
          { 'skills.list.category': { $in: tokens } },
          { 'skills.list.category': { $in: exactTokenRegexes } },
          { 'skills.list.name': tokenRegex },
        ],
      })
        .select('uid skills.primaryCategory skills.list.name skills.list.category')
        .lean();

      const userIds = Array.from(
        new Set(
          users
            .map((u: any) => u.uid)
            .filter((uid): uid is string => typeof uid === 'string' && uid.trim().length > 0)
        )
      );

      logger.info('ProfileService: Found users by skill category', {
        inputCategory: category,
        normalizedCategory: compactCategory,
        searchTokens: tokens,
        filters: {
          eligibility: 'active helper/tasker roles with matching skills',
          isActive: true,
        },
        count: userIds.length
      });

      return userIds;
    } catch (error) {
      logger.error('ProfileService.findUsersBySkillCategory error:', {
        category,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
      return [];
    }
  }

  /**
   * Union skill matches across multiple category/subcategory labels from a task post.
   */
  static async findUsersBySkillCategories(categories: string[]): Promise<string[]> {
    const uniqueCategories = Array.from(
      new Set(
        (categories || [])
          .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
          .map((value) => value.trim()),
      ),
    );

    if (uniqueCategories.length === 0) return [];

    const matched = new Set<string>();
    for (const category of uniqueCategories) {
      const userIds = await this.findUsersBySkillCategory(category);
      userIds.forEach((uid) => matched.add(uid));
    }

    logger.info('ProfileService: Found users by skill categories (batch)', {
      categories: uniqueCategories,
      count: matched.size,
    });

    return Array.from(matched);
  }

  /**
   * Find active helpers/taskers whose profile or home location is within radius of a task.
   * Used by task-service for TASK_NEARBY discovery alerts.
   */
  static async findNearbyTaskerUids(params: {
    longitude: number;
    latitude: number;
    radiusMeters?: number;
    excludeUids?: string[];
  }): Promise<string[]> {
    this.checkConnection();

    const longitude = Number(params.longitude);
    const latitude = Number(params.latitude);
    const radiusMeters = Math.min(
      200_000,
      Math.max(500, Number(params.radiusMeters) || 10_000),
    );

    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) {
      logger.warn('ProfileService.findNearbyTaskerUids: Invalid coordinates', params);
      return [];
    }

    const excludeSet = new Set(
      (params.excludeUids || []).filter(
        (uid): uid is string => typeof uid === 'string' && uid.trim().length > 0,
      ),
    );

    const baseFilter = {
      roles: { $in: ['tasker', 'helper', 'performer', 'both'] },
      isActive: true,
      'dataPrivacy.accountDeleted': { $ne: true },
    };

    const geoNear = (field: 'location.coordinates' | 'homeLocation.coordinates') => ({
      ...baseFilter,
      [field]: {
        $near: {
          $geometry: {
            type: 'Point',
            coordinates: [longitude, latitude],
          },
          $maxDistance: radiusMeters,
        },
      },
    });

    try {
      const [byProfileLocation, byHomeLocation] = await Promise.all([
        Profile.find(geoNear('location.coordinates')).select('uid').lean(),
        Profile.find(geoNear('homeLocation.coordinates')).select('uid').lean(),
      ]);

      const userIds = Array.from(
        new Set(
          [...byProfileLocation, ...byHomeLocation]
            .map((profile: { uid?: string }) => profile.uid)
            .filter(
              (uid): uid is string => typeof uid === 'string' && uid.trim().length > 0,
            )
            .filter((uid) => !excludeSet.has(uid)),
        ),
      );

      logger.info('ProfileService.findNearbyTaskerUids', {
        coordinates: [longitude, latitude],
        radiusMeters,
        matchedByProfileLocationCount: byProfileLocation.length,
        matchedByHomeLocationCount: byHomeLocation.length,
        matchedCount: userIds.length,
        excludedCount: excludeSet.size,
      });

      return userIds;
    } catch (error) {
      logger.error('ProfileService.findNearbyTaskerUids error:', {
        coordinates: [longitude, latitude],
        radiusMeters,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return [];
    }
  }

  /**
   * Find users with any of the provided keywords
   * For service-to-service calls from task-service
   * Used when a task is created to find users interested in the keywords
   * 
   * @param keywords - Array of keywords to search for
   * @returns Promise<string[]> Array of user UIDs with matching keywords
   */
  static async findUsersByAnyKeyword(keywords: string[]): Promise<string[]> {
    this.checkConnection();
    
    if (!keywords || keywords.length === 0) {
      logger.warn('ProfileService.findUsersByAnyKeyword: Empty keywords provided');
      return [];
    }

    try {
      const normalizedKeywords = keywords
        .map(k => (typeof k === 'string' ? k.toLowerCase().trim() : ''))
        .filter(k => k.length > 0);

      if (normalizedKeywords.length === 0) {
        return [];
      }

      // Build an OR query that matches:
      // 1. Exact keyword match (e.g., user saved "plumbing", task has "plumbing")
      // 2. Partial word match (e.g., user saved "home cleaning", task has ["home", "cleaning"])
      // This ensures multi-word keywords like "home cleaning" match tasks with those words
      const orConditions = normalizedKeywords.map(keyword => ({
        'savedKeywords.keywords': {
          $regex: new RegExp(`\\b${keyword}\\b`, 'i') // Word boundary match
        }
      }));

      const users = await Profile.find({
        isActive: true,
        $or: orConditions
      })
        .select('uid')
        .lean();

      // Remove duplicates (same user might match multiple keywords)
      const uniqueUserIds = [...new Set(users.map((u: any) => u.uid))];

      logger.info('ProfileService: Found users by keywords', {
        keywordCount: keywords.length,
        userCount: uniqueUserIds.length,
        keywords: normalizedKeywords.slice(0, 5) // Log first 5 for debugging
      });

      return uniqueUserIds;
    } catch (error) {
      logger.error('ProfileService.findUsersByAnyKeyword error:', {
        keywordCount: keywords.length,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
      return [];
    }
  }

  /**
   * Find users with any of the provided category slugs
   * For service-to-service calls from task-service
   * Used when a task is created to find users interested in those categories
   * 
   * @param categorySlugs - Array of category slugs to search for
   * @returns Promise<string[]> Array of user UIDs with matching categories
   */
  static async findUsersByAnyCategory(categorySlugs: string[]): Promise<string[]> {
    this.checkConnection();
    
    if (!categorySlugs || categorySlugs.length === 0) {
      logger.warn('ProfileService.findUsersByAnyCategory: Empty category slugs provided');
      return [];
    }

    try {
      const normalizedSlugs = categorySlugs
        .map((slug) => (typeof slug === 'string' ? slug.toLowerCase().trim() : ''))
        .filter((slug) => slug.length > 0);

      if (normalizedSlugs.length === 0) {
        return [];
      }

      const users = await Profile.find({
        isActive: true,
        'savedCategories.categories.slug': {
          $in: normalizedSlugs
        }
      })
        .select('uid')
        .lean();

      const userIds = users.map((u: any) => u.uid);
      logger.info('ProfileService: Found users by categories', {
        categoryCount: categorySlugs.length,
        userCount: userIds.length
      });

      return userIds;
    } catch (error) {
      logger.error('ProfileService.findUsersByAnyCategory error:', {
        categoryCount: categorySlugs.length,
        error: error instanceof Error ? error.message : 'Unknown error'
      });
      return [];
    }
  }

  /**
   * Every non-deleted user uid of one app: `customer` (poster side), `helper`
   * (tasker side) or `seller`. Uses the same role buckets as the admin list filter.
   */
  static async findUidsByAppRole(role: 'customer' | 'helper' | 'seller'): Promise<string[]> {
    this.checkConnection();

    const rolesByApp: Record<typeof role, string[]> = {
      customer: ['poster', 'requester', 'both', 'customer'],
      helper: ['tasker', 'both', 'helper'],
      seller: ['seller'],
    };

    const users = await Profile.find({
      'dataPrivacy.accountDeleted': { $ne: true },
      roles: { $in: rolesByApp[role] },
    })
      .select('uid')
      .lean();

    const userIds = users.map((u: any) => u.uid).filter(Boolean);
    logger.info('ProfileService: Found users by app role', { role, userCount: userIds.length });
    return userIds;
  }

  /**
   * Create or update profile
   */
  static async upsertProfile(uid: string, profileData: Partial<IProfile>): Promise<IProfileDocument> {
    this.checkConnection();
    logger.info('dY"? [PROFILE SERVICE] upsertProfile called', { uid, payload: profileData });
    const now = Date.now();

    // Process location data
    let processedLocation: ILocation | null = null;
    if (profileData.location && profileData.location.coordinates) {
      const rawLoc = profileData.location as ILocation & {
        city?: string;
        pinCode?: string;
        state?: string;
        area?: string;
        country?: string;
      };
      const existingDetails = rawLoc.addressDetails || {};
      const normalized = normalizeProfileLocationParts({
        address: rawLoc.address,
        city: rawLoc.city,
        pinCode: rawLoc.pinCode,
        addressDetails: {
          ...existingDetails,
          city: existingDetails.city || rawLoc.city,
          pinCode: existingDetails.pinCode || rawLoc.pinCode,
          state: existingDetails.state || rawLoc.state,
          area: existingDetails.area || rawLoc.area,
        },
      });
      processedLocation = {
        type: 'Point',
        coordinates: profileData.location.coordinates,
        address: profileData.location.address || null,
        addressDetails: {
          ...existingDetails,
          city: normalized.city || existingDetails.city || null,
          pinCode: normalized.pinCode || existingDetails.pinCode || null,
          state: existingDetails.state || rawLoc.state || null,
          area: existingDetails.area || rawLoc.area || null,
          country: existingDetails.country || rawLoc.country || 'India',
        },
        isPublic: true,
      };
    }
    // Process homeLocation data (source of truth for Home-screen-based nearby matching)
    let processedHomeLocation: ILocation | null = null;
    if ((profileData as any).homeLocation && (profileData as any).homeLocation.coordinates) {
      processedHomeLocation = {
        type: 'Point',
        coordinates: (profileData as any).homeLocation.coordinates,
        address: (profileData as any).homeLocation.address || null,
        addressDetails: (profileData as any).homeLocation.addressDetails || {},
        isPublic: true
      };
    }

    // Build payload
    const payload: any = {
      uid,
      updatedAt: now
    };
    const unsetPayload: Record<string, 1> = {};

    const existingProfile = await Profile.findOne({ uid }).lean();

    if (profileData.name) payload.name = profileData.name;
    if (profileData.profession !== undefined) payload.profession = profileData.profession;
    if (profileData.email !== undefined) payload.email = profileData.email;
    if (profileData.phone !== undefined) payload.phone = profileData.phone;
    if (profileData.roles !== undefined) {
      payload.roles = persistRoles(profileData.roles);
    }
    if (profileData.userType) payload.userType = profileData.userType;
    if (processedLocation) {
      const isPartner = isPartnerProfile(existingProfile, profileData);
      const isRegistrationSave = profileData.registrationStatus !== undefined;
      if (isPartner && isRegistrationSave) {
        payload.partnerRegisteredAddress = toPartnerRegisteredAddress(processedLocation);
        if (existingProfile && !hasLocationData(existingProfile.location)) {
          unsetPayload.location = 1;
        }
      } else if (existingProfile && isPartner) {
        payload.partnerCurrentAddress = toPartnerRegisteredAddress(processedLocation);
      } else {
        payload.location = processedLocation;
        if (isPartner) {
          payload.partnerRegisteredAddress = toPartnerRegisteredAddress(processedLocation);
        }
      }
    }
    if (processedHomeLocation) payload.homeLocation = processedHomeLocation;
    if (profileData.customerRegisteredAddress !== undefined) {
      payload.customerRegisteredAddress = profileData.customerRegisteredAddress;
    }
    if (profileData.savedAddresses !== undefined) {
      // Ensure each address has proper structure with validation
      payload.savedAddresses = Array.isArray(profileData.savedAddresses)
        ? profileData.savedAddresses
            .filter((addr: any) => {
              // Filter out addresses with empty address field (required by schema)
              return addr.address && String(addr.address).trim().length > 0;
            })
            .map((addr: any) => {
              // Validate and normalize label (must be one of: 'Home', 'Work', 'Other')
              const validLabels = ['Home', 'Work', 'Other'];
              const normalizedLabel = validLabels.includes(addr.label) 
                ? addr.label 
                : 'Other';

              // Validate and normalize coordinates
              let normalizedCoordinates: [number, number] = [0, 0];
              if (Array.isArray(addr.coordinates) && addr.coordinates.length >= 2) {
                const lng = typeof addr.coordinates[0] === 'number' 
                  ? addr.coordinates[0] 
                  : parseFloat(String(addr.coordinates[0]));
                const lat = typeof addr.coordinates[1] === 'number' 
                  ? addr.coordinates[1] 
                  : parseFloat(String(addr.coordinates[1]));
                if (!isNaN(lng) && !isNaN(lat) && isFinite(lng) && isFinite(lat)) {
                  normalizedCoordinates = [lng, lat];
                }
              }

              return {
                label: normalizedLabel,
                address: String(addr.address).trim(),
                coordinates: normalizedCoordinates,
                city: addr.city || undefined,
                state: addr.state || undefined,
                country: addr.country || 'India',
                addressDetails: addr.addressDetails || {},
                name: addr.name || undefined,
                phone: addr.phone || undefined,
                isDefault: addr.isDefault || false,
                createdAt: addr.createdAt ? new Date(addr.createdAt) : new Date(),
              };
            })
        : [];
    }
    if (profileData.skills) {
      payload.skills = {
        ...profileData.skills,
        list: Array.isArray(profileData.skills.list)
          ? profileData.skills.list.map((s: any) => ({
              ...s,
              name: String(s.name).toLowerCase().trim()
            })).slice(0, 50)
          : []
      };
    }
    if (profileData.photoURL !== undefined) payload.photoURL = profileData.photoURL;
    if (profileData.bio !== undefined) payload.bio = profileData.bio;
    if (profileData.portfolio !== undefined) payload.portfolio = this.normalizePortfolio(profileData.portfolio);
    if (profileData.business !== undefined || profileData.bio !== undefined) {
      const mergedBusiness: any = {
        ...(existingProfile?.business ? (existingProfile.business as any) : {}),
        ...(profileData.business ? (profileData.business as any) : {}),
      };

      if (profileData.bio !== undefined) {
        mergedBusiness.description = profileData.bio;
      }

      if (Object.keys(mergedBusiness).length > 0) {
        payload.business = mergedBusiness;
      }
    }
    if (profileData.profilePrivacy !== undefined) {
      const normalizedProfilePrivacy = this.normalizeProfilePrivacy(profileData.profilePrivacy);
      if (normalizedProfilePrivacy) {
        payload.profilePrivacy = normalizedProfilePrivacy;
      }
    }
    if (profileData.agreeUpdates !== undefined) payload.agreeUpdates = profileData.agreeUpdates;
    if (profileData.agreeTerms !== undefined) payload.agreeTerms = profileData.agreeTerms;

    if ((profileData as any).referralCode !== undefined) payload.referralCode = (profileData as any).referralCode;
    if ((profileData as any).gender !== undefined) payload.gender = (profileData as any).gender;
    if ((profileData as any).dateOfBirth !== undefined) payload.dob = (profileData as any).dateOfBirth;
    if ((profileData as any).dob !== undefined) payload.dob = (profileData as any).dob;
    if ((profileData as any).supplyPrograms !== undefined) payload.supplyPrograms = (profileData as any).supplyPrograms;

    // Handle partnerProfile: merge with existing
    if ((profileData as any).partnerProfile !== undefined) {
      const existingPartner = existingProfile?.partnerProfile
        ? (existingProfile.partnerProfile as any).toObject?.() ?? existingProfile.partnerProfile
        : {};
      const incomingPartner = (profileData as any).partnerProfile || {};
      const activeQ =
        incomingPartner.activeForQCommerce !== undefined
          ? incomingPartner.activeForQCommerce
          : incomingPartner.activeForQCommerceOrders;
      payload.partnerProfile = {
        ...existingPartner,
        ...incomingPartner,
        ...(activeQ !== undefined
          ? { activeForQCommerce: Boolean(activeQ), activeForQCommerceOrders: Boolean(activeQ) }
          : {}),
      };
    }

    // Handle sellerProfile: ensure seller role is attached
    if ((profileData as any).sellerProfile !== undefined) {
      payload.sellerProfile = (profileData as any).sellerProfile;
      const currentRoles = Array.isArray(existingProfile?.roles)
        ? (existingProfile.roles as string[])
        : [];
      const baseRoles = payload.roles || currentRoles;
      if (!baseRoles.includes('seller')) {
        payload.roles = persistRoles([...baseRoles, 'seller']);
      }
    }

    // Registration funnel resume — persisted by registration screens so the
    // backend is the authoritative resume source on cold start.
    // IMPORTANT: This must be handled in BOTH updateProfile AND upsertProfile because
    // the partner registration path calls api.upsertProfile (POST /api/v1/profiles)
    // while the helper registration path calls api.updateProfile (PUT /api/v1/profiles/me).
    if ((profileData as any).registrationStatus !== undefined) {
      const rs = (profileData as any).registrationStatus;
      payload.registrationStatus = {
        currentStep: rs.currentStep ?? existingProfile?.registrationStatus?.currentStep ?? 'MOBILE_NUMBER',
        completedSteps: Array.isArray(rs.completedSteps)
          ? rs.completedSteps
          : existingProfile?.registrationStatus?.completedSteps ?? [],
        categoryIndex: rs.categoryIndex !== undefined
          ? rs.categoryIndex
          : existingProfile?.registrationStatus?.categoryIndex ?? 0,
      };
      logger.debug('[ProfileService.upsertProfile] Persisting registrationStatus', {
        uid,
        registrationStatus: payload.registrationStatus,
      });
    }

    logger.debug('🔍 [PROFILE SERVICE] Checking if profile exists', {
      uid,
      exists: !!existingProfile,
      existingProfileId: existingProfile?._id?.toString()
    });
    
    if (!existingProfile) {
      payload.createdAt = now;
      logger.debug('✨ [PROFILE SERVICE] Creating new profile', { uid, payload: { ...payload, location: payload.location ? 'present' : 'not present' } });
    } else {
      logger.debug('🔄 [PROFILE SERVICE] Updating existing profile', { uid, existingProfileId: existingProfile._id?.toString() });
    }

    // Update onboarding status
    // ✨ CRITICAL: If frontend explicitly provides onboardingStatus, use it (trust the frontend)
    // Otherwise, calculate it based on data
    if (profileData.onboardingStatus) {
      // Frontend is explicitly setting onboarding status - trust it
      payload.onboardingStatus = {
        isCompleted: profileData.onboardingStatus.isCompleted || false,
        completedSteps: profileData.onboardingStatus.completedSteps || {
          roles: false,
          profile: false
        },
        completedAt: profileData.onboardingStatus.completedAt 
          ? (typeof profileData.onboardingStatus.completedAt === 'string' 
              ? new Date(profileData.onboardingStatus.completedAt).getTime() 
              : profileData.onboardingStatus.completedAt)
          : (profileData.onboardingStatus.isCompleted ? now : null),
        lastStep: profileData.onboardingStatus.lastStep || 'roles'
      };
      logger.debug('✅ [PROFILE SERVICE] Using onboardingStatus from frontend:', payload.onboardingStatus);
    } else {
      // No onboardingStatus provided - calculate it based on data
      // ✨ REMOVED: Location check - location is completely removed from onboarding
      const hasRoles =
        profileData.roles !== undefined && persistRoles(profileData.roles).length > 0;
      const hasName = !!profileData.name;
      const hasEmail = !!profileData.email;

      const currentOnboardingStatus = existingProfile?.onboardingStatus || {
        isCompleted: false,
        completedSteps: { roles: false, profile: false },
        lastStep: 'roles',
        completedAt: null
      };

      const updatedCompletedSteps = {
        roles: hasRoles || currentOnboardingStatus.completedSteps.roles,
        profile: (hasName && hasEmail) || currentOnboardingStatus.completedSteps.profile
      };

      // Guard: if the profile is mid-registration (registrationStatus exists and is not
      // COMPLETED), do NOT auto-flip isCompleted=true just because the profile already has
      // roles. The partner/helper funnel must complete in full before onboarding is done.
      const existingRegStep = existingProfile?.registrationStatus?.currentStep;
      const incomingRegStep = (profileData as any).registrationStatus?.currentStep;
      const midRegistration =
        (existingRegStep !== undefined && existingRegStep !== 'COMPLETED') ||
        (incomingRegStep !== undefined && incomingRegStep !== 'COMPLETED');

      // During registration, preserve the existing isCompleted value; only flip it when
      // the profile is NOT in a registration funnel (i.e., regular profile update).
      const isOnboardingComplete = midRegistration
        ? (currentOnboardingStatus.isCompleted || false)
        : updatedCompletedSteps.roles;

      let lastStep = currentOnboardingStatus.lastStep;
      if (hasRoles) lastStep = 'roles';
      if (hasName && hasEmail) lastStep = 'profile';

      payload.onboardingStatus = {
        isCompleted: isOnboardingComplete,
        completedSteps: updatedCompletedSteps,
        completedAt: isOnboardingComplete ? now : null,
        lastStep
      };
      logger.debug('🔄 [PROFILE SERVICE] Calculated onboardingStatus from data:', payload.onboardingStatus);
    }

    logger.debug('💾 [PROFILE SERVICE] Saving profile to MongoDB', {
      uid,
      operation: existingProfile ? 'update' : 'create',
      payloadKeys: Object.keys(payload)
    });
    
    // Replace roles on write (do not $addToSet). Role switch sends the full
    // desired list (e.g. ['poster'] or ['tasker']); add-only left dual-role
    // users stuck on helper UI after switching to customer.
    const update: any = { $set: payload };
    if (Object.keys(unsetPayload).length > 0) {
      update.$unset = unsetPayload;
    }
    const updateResult = await Profile.updateOne({ uid }, update, { upsert: true });
    
    logger.debug('✅ [PROFILE SERVICE] Profile saved to MongoDB', {
      uid,
      matchedCount: updateResult.matchedCount,
      modifiedCount: updateResult.modifiedCount,
      upsertedCount: updateResult.upsertedCount,
      upsertedId: updateResult.upsertedId?.toString(),
      acknowledged: updateResult.acknowledged
    });

    const savedProfile = await Profile.findOne({ uid }).lean();
    if (!savedProfile) {
      logger.error('❌ [PROFILE SERVICE] Profile was saved but could not be retrieved', { uid });
      throw new Error('Profile was saved but could not be retrieved');
    }
    
    logger.debug('✅ [PROFILE SERVICE] Profile retrieved after save', {
      uid,
      profileId: savedProfile._id?.toString(),
      hasRoles: !!savedProfile.roles && savedProfile.roles.length > 0,
      onboardingStatus: savedProfile.onboardingStatus
    });

    // Helper signup / location on upsert — fulfill "Notify me" waitlist when applicable.
    void import('./LocationNotifyService')
      .then(({ LocationNotifyService }) => {
        LocationNotifyService.maybeNotifyWaitersForHelperProfile(
          savedProfile as {
            roles?: unknown;
            location?: unknown;
            isActive?: boolean;
            dataPrivacy?: { accountDeleted?: boolean };
          },
        );
      })
      .catch(() => undefined);

    return savedProfile as unknown as IProfileDocument;
  }

  /**
   * Update profile
   */
  static async updateProfile(uid: string, profileData: Partial<IProfile>): Promise<IProfileDocument> {
    logger.debug('🔍 [PROFILE SERVICE] Finding profile to update', { uid });
    
    const existingProfile = await Profile.findOne({ uid }).lean();
    if (!existingProfile) {
      logger.error('❌ [PROFILE SERVICE] Profile not found', { uid });
      throw new NotFoundError('Profile not found. Please create a profile first.');
    }
    
    logger.debug('✅ [PROFILE SERVICE] Found existing profile', {
      uid,
      currentIsAadhaarVerified: existingProfile.isAadhaarVerified,
      currentAadhaarVerifiedAt: existingProfile.aadhaarVerifiedAt,
      currentIsPANVerified: existingProfile.isPANVerified,
      currentPANVerifiedAt: existingProfile.panVerifiedAt,
      updateData: {
        isAadhaarVerified: profileData.isAadhaarVerified,
        aadhaarVerifiedAt: profileData.aadhaarVerifiedAt,
        isPANVerified: profileData.isPANVerified,
        panVerifiedAt: profileData.panVerifiedAt
      }
    });

    const now = Date.now();
    const updatePayload: any = { updatedAt: now };

    // Process location if provided
    if (profileData.location) {
      if (profileData.location.coordinates && Array.isArray(profileData.location.coordinates) && profileData.location.coordinates.length === 2) {
        const updatedLocation: ILocation = {
          type: 'Point',
          coordinates: profileData.location.coordinates,
          address: profileData.location.address || null,
          addressDetails: profileData.location.addressDetails || {},
          isPublic: true
        };
        if (isPartnerProfile(existingProfile, profileData)) {
          updatePayload.partnerCurrentAddress = toPartnerRegisteredAddress(updatedLocation);
        } else {
          updatePayload.location = updatedLocation;
        }
      }
    }
    if ((profileData as any).homeLocation) {
      if ((profileData as any).homeLocation.coordinates && Array.isArray((profileData as any).homeLocation.coordinates) && (profileData as any).homeLocation.coordinates.length === 2) {
        updatePayload.homeLocation = {
          type: 'Point',
          coordinates: (profileData as any).homeLocation.coordinates,
          address: (profileData as any).homeLocation.address || null,
          addressDetails: (profileData as any).homeLocation.addressDetails || {},
          isPublic: true
        };
      }
    }
    if (profileData.customerRegisteredAddress !== undefined) {
      updatePayload.customerRegisteredAddress = profileData.customerRegisteredAddress;
    }

    // Update fields
    // Only update name if it's a non-empty string - never overwrite with empty string
    if (profileData.name && String(profileData.name).trim().length > 0) {
      updatePayload.name = String(profileData.name).trim();
    }
    if (profileData.profession !== undefined) updatePayload.profession = profileData.profession;
    if (profileData.email !== undefined) updatePayload.email = profileData.email;
    if (profileData.phone !== undefined) updatePayload.phone = profileData.phone;
    if (profileData.photoURL !== undefined) updatePayload.photoURL = profileData.photoURL;
    if (profileData.roles !== undefined) {
      updatePayload.roles = persistRoles(profileData.roles);
    }
    if (profileData.userType !== undefined) updatePayload.userType = profileData.userType;
    if (profileData.bio !== undefined) updatePayload.bio = profileData.bio;
    if (profileData.portfolio !== undefined) updatePayload.portfolio = this.normalizePortfolio(profileData.portfolio);
    
    // ✨ LOG: Aadhaar verification fields
    if (profileData.isAadhaarVerified !== undefined) {
      updatePayload.isAadhaarVerified = profileData.isAadhaarVerified;
      logger.debug('📝 [PROFILE SERVICE] Setting isAadhaarVerified', {
        uid,
        value: profileData.isAadhaarVerified,
        previousValue: existingProfile.isAadhaarVerified
      });
    }
    if (profileData.aadhaarVerifiedAt !== undefined) {
      updatePayload.aadhaarVerifiedAt = profileData.aadhaarVerifiedAt;
      logger.debug('📝 [PROFILE SERVICE] Setting aadhaarVerifiedAt', {
              previousValue: existingProfile.aadhaarVerifiedAt
      });
    }
    if (profileData.maskedAadhaar !== undefined) {
      updatePayload.maskedAadhaar = profileData.maskedAadhaar;
    }
    
    // ✨ Bank verification fields
    if (profileData.isBankVerified !== undefined) {
      updatePayload.isBankVerified = profileData.isBankVerified;
      logger.debug('📝 [PROFILE SERVICE] Setting isBankVerified', {
        uid,
        value: profileData.isBankVerified,
        previousValue: existingProfile.isBankVerified
      });
    }
    if (profileData.bankVerifiedAt !== undefined) {
      updatePayload.bankVerifiedAt = profileData.bankVerifiedAt;
      logger.debug('📝 [PROFILE SERVICE] Setting bankVerifiedAt', {
        uid,
        value: profileData.bankVerifiedAt,
        previousValue: existingProfile.bankVerifiedAt
      });
    }
    if (profileData.maskedBankAccount !== undefined) {
      updatePayload.maskedBankAccount = profileData.maskedBankAccount;
    }
    if (profileData.bankAccount !== undefined) {
      updatePayload.bankAccount = profileData.bankAccount;
    }

    // ✨ PAN verification fields
    if (profileData.isPANVerified !== undefined) {
      updatePayload.isPANVerified = profileData.isPANVerified;
      logger.debug('📝 [PROFILE SERVICE] Setting isPANVerified', {
        uid,
        value: profileData.isPANVerified,
        previousValue: existingProfile.isPANVerified
      });
    }
    if (profileData.panVerifiedAt !== undefined) {
      updatePayload.panVerifiedAt = profileData.panVerifiedAt;
      logger.debug('📝 [PROFILE SERVICE] Setting panVerifiedAt', {
        uid,
        value: profileData.panVerifiedAt,
        previousValue: existingProfile.panVerifiedAt
      });
    }
    if (profileData.maskedPan !== undefined) {
      updatePayload.maskedPan = profileData.maskedPan;
    }
    
    // ✨ Email verification fields
    if (profileData.isEmailVerified !== undefined) {
      updatePayload.isEmailVerified = profileData.isEmailVerified;
      logger.debug('📝 [PROFILE SERVICE] Setting isEmailVerified', {
        uid,
        value: profileData.isEmailVerified,
        previousValue: existingProfile.isEmailVerified
      });
    }
    if (profileData.emailVerifiedAt !== undefined) {
      updatePayload.emailVerifiedAt = profileData.emailVerifiedAt;
      logger.debug('📝 [PROFILE SERVICE] Setting emailVerifiedAt', {
        uid,
        value: profileData.emailVerifiedAt,
        previousValue: existingProfile.emailVerifiedAt
      });
    }
    
    if (profileData.skills !== undefined) {
      const normalizeSkillList = (list: any[]) =>
        list
          .map((s: any) => ({
            ...s,
            name: String(s.name).toLowerCase().trim(),
          }))
          .slice(0, 50);

      // Partial skills updates use dot notation so legacy primaryCategory values
      // (e.g. beauty-services) are not re-validated on certificate-only patches.
      if (Array.isArray(profileData.skills.list)) {
        updatePayload['skills.list'] = normalizeSkillList(profileData.skills.list);
      }

      if (profileData.skills.primaryCategory !== undefined) {
        if (ALL_PRIMARY_CATEGORIES.includes(profileData.skills.primaryCategory as any)) {
          updatePayload['skills.primaryCategory'] = profileData.skills.primaryCategory;
        }
      }

      if (profileData.skills.updatedAt !== undefined) {
        updatePayload['skills.updatedAt'] = profileData.skills.updatedAt;
      }

      // Full skills object replacement (legacy callers that send the entire skills doc)
      const hasOnlyList =
        Array.isArray(profileData.skills.list) &&
        profileData.skills.primaryCategory === undefined &&
        profileData.skills.updatedAt === undefined;

      if (!hasOnlyList && !Array.isArray(profileData.skills.list)) {
        updatePayload.skills = {
          ...profileData.skills,
          list: Array.isArray(profileData.skills.list)
            ? normalizeSkillList(profileData.skills.list)
            : [],
        };
      }
    }
    if (profileData.savedAddresses !== undefined) {
      // Process savedAddresses exactly like upsertProfile for consistency
      updatePayload.savedAddresses = Array.isArray(profileData.savedAddresses)
        ? profileData.savedAddresses
            .filter((addr: any) => {
              // Filter out addresses with empty address field (required by schema)
              return addr.address && String(addr.address).trim().length > 0;
            })
            .map((addr: any) => {
              // Validate and normalize label (must be one of: 'Home', 'Work', 'Other')
              const validLabels = ['Home', 'Work', 'Other'];
              const normalizedLabel = validLabels.includes(addr.label) 
                ? addr.label 
                : 'Other';

              // Validate and normalize coordinates
              let normalizedCoordinates: [number, number] = [0, 0];
              if (Array.isArray(addr.coordinates) && addr.coordinates.length >= 2) {
                const lng = typeof addr.coordinates[0] === 'number' 
                  ? addr.coordinates[0] 
                  : parseFloat(String(addr.coordinates[0]));
                const lat = typeof addr.coordinates[1] === 'number' 
                  ? addr.coordinates[1] 
                  : parseFloat(String(addr.coordinates[1]));
                if (!isNaN(lng) && !isNaN(lat) && isFinite(lng) && isFinite(lat)) {
                  normalizedCoordinates = [lng, lat];
                }
              }

              // Build base address object
              const addressObj: any = {
                label: normalizedLabel,
                address: String(addr.address).trim(), // Ensure it's a string and trimmed
                coordinates: normalizedCoordinates,
                city: addr.city || undefined,
                state: addr.state || undefined,
                country: addr.country || 'India',
                addressDetails: addr.addressDetails || {},
                name: addr.name || undefined,
                phone: addr.phone || undefined,
                isDefault: addr.isDefault || false,
              };

              // Preserve _id if it exists and is valid (for existing addresses)
              if (addr._id) {
                try {
                  if (addr._id instanceof mongoose.Types.ObjectId) {
                    addressObj._id = addr._id;
                  } else if (typeof addr._id === 'string' && /^[0-9a-fA-F]{24}$/.test(addr._id)) {
                    addressObj._id = new mongoose.Types.ObjectId(addr._id);
                  }
                  // If invalid, Mongoose will generate a new one (don't include _id)
                } catch (error) {
                  // Invalid _id, Mongoose will generate new one
                  logger.warn('Invalid _id in savedAddress, will generate new one', { addressId: addr._id });
                }
              }

              // Preserve createdAt if provided, otherwise Mongoose will set default
              if (addr.createdAt) {
                try {
                  addressObj.createdAt = new Date(addr.createdAt);
                } catch (error) {
                  // Invalid date, Mongoose will set default
                }
              }

              return addressObj;
            })
        : [];
    }
    if (profileData.business !== undefined || profileData.bio !== undefined) {
      const mergedBusiness: any = {
        ...(existingProfile.business ? (existingProfile.business as any) : {}),
        ...(profileData.business ? (profileData.business as any) : {}),
      };

      if (profileData.bio !== undefined) {
        mergedBusiness.description = profileData.bio;
      }

      if (Object.keys(mergedBusiness).length > 0) {
        updatePayload.business = mergedBusiness;
      }
    }
    if (profileData.profilePrivacy !== undefined) {
      const normalizedProfilePrivacy = this.normalizeProfilePrivacy(profileData.profilePrivacy);
      if (normalizedProfilePrivacy) {
        updatePayload.profilePrivacy = normalizedProfilePrivacy;
      }
    }
    if (profileData.agreeUpdates !== undefined) updatePayload.agreeUpdates = profileData.agreeUpdates;
    if (profileData.agreeTerms !== undefined) updatePayload.agreeTerms = profileData.agreeTerms;
    if ((profileData as any).referralCode !== undefined) updatePayload.referralCode = (profileData as any).referralCode;
    if ((profileData as any).supplyPrograms !== undefined) updatePayload.supplyPrograms = (profileData as any).supplyPrograms;
    // Helper-specific top-level work areas (saved outside partnerProfile for helper registration)
    if ((profileData as any).helperWorkAreas !== undefined) {
      updatePayload.helperWorkAreas = Array.isArray((profileData as any).helperWorkAreas)
        ? (profileData as any).helperWorkAreas.filter((id: unknown) => typeof id === 'string' && id.trim())
        : [];
    }
    // Registration funnel progress — persisted by registration screens so the
    // backend is the authoritative resume source on cold start.
    if ((profileData as any).registrationStatus !== undefined) {
      const rs = (profileData as any).registrationStatus;
      updatePayload.registrationStatus = {
        currentStep: rs.currentStep ?? existingProfile.registrationStatus?.currentStep ?? 'MOBILE_NUMBER',
        completedSteps: Array.isArray(rs.completedSteps)
          ? rs.completedSteps
          : existingProfile.registrationStatus?.completedSteps ?? [],
        categoryIndex: rs.categoryIndex !== undefined
          ? rs.categoryIndex
          : existingProfile.registrationStatus?.categoryIndex ?? 0,
      };
      logger.debug('[ProfileService.updateProfile] Persisting registrationStatus', {
        uid,
        registrationStatus: updatePayload.registrationStatus,
      });
    }
    // Map top-level gender/dob into partnerProfile subdocument so callers sending
    // { gender: 'male', dateOfBirth: '1990-01-01' } get correct persistence.
    // Also sync top-level gender/dob for direct schema access.
    // IMPORTANT: Must merge these into partnerProfile AFTER the partnerProfile merge
    // so they are not lost when both top-level and partnerProfile are sent.
    const topGender = (profileData as any).gender;
    const topDob = (profileData as any).dateOfBirth;
    const topActiveQ =
      (profileData as any).activeForQCommerce !== undefined
        ? (profileData as any).activeForQCommerce
        : (profileData as any).activeForQCommerceOrders;
    const incomingPartnerMerge: Record<string, unknown> = {};
    if (topGender !== undefined) {
      incomingPartnerMerge.gender = topGender;
      updatePayload.gender = topGender;
    }
    if (topDob !== undefined) {
      incomingPartnerMerge.dob = topDob;
      updatePayload.dob = topDob;
    }
    if (topActiveQ !== undefined) {
      incomingPartnerMerge.activeForQCommerce = Boolean(topActiveQ);
      incomingPartnerMerge.activeForQCommerceOrders = Boolean(topActiveQ);
    }

    if (profileData.partnerProfile !== undefined) {
      const incomingPartner = (profileData.partnerProfile as any) || {};
      const partnerActiveQ =
        incomingPartner.activeForQCommerce !== undefined
          ? incomingPartner.activeForQCommerce
          : incomingPartner.activeForQCommerceOrders;
      const syncedQCommerce =
        partnerActiveQ !== undefined
          ? { activeForQCommerce: Boolean(partnerActiveQ), activeForQCommerceOrders: Boolean(partnerActiveQ) }
          : {};

      const mergedPartnerProfile = {
        ...(existingProfile.partnerProfile ? (existingProfile.partnerProfile as any).toObject?.() ?? existingProfile.partnerProfile : {}),
        ...profileData.partnerProfile,
        ...incomingPartnerMerge,
        ...syncedQCommerce,
      };
      updatePayload.partnerProfile = mergedPartnerProfile;
    } else if (Object.keys(incomingPartnerMerge).length > 0) {
      const existingPartner = existingProfile.partnerProfile
        ? (existingProfile.partnerProfile as any).toObject?.() ?? existingProfile.partnerProfile
        : {};
      updatePayload.partnerProfile = { ...existingPartner, ...incomingPartnerMerge };
    }

    // Seller App linkage — merge so repeated calls accumulate rather than overwrite.
    if ((profileData as any).sellerProfile !== undefined) {
      const incoming = (profileData as any).sellerProfile || {};
      const existingSeller = existingProfile.sellerProfile
        ? (existingProfile.sellerProfile as any).toObject?.() ?? existingProfile.sellerProfile
        : {};
      updatePayload.sellerProfile = {
        ...existingSeller,
        ...(incoming.sellerId !== undefined ? { sellerId: incoming.sellerId } : {}),
      };
      // Ensure 'seller' is added to roles
      const currentRoles = Array.isArray(updatePayload.roles)
        ? updatePayload.roles
        : Array.isArray(existingProfile.roles)
        ? existingProfile.roles
        : [];
      if (!currentRoles.includes('seller')) {
        updatePayload.roles = persistRoles([...currentRoles, 'seller']);
      }
    }

    // Update onboarding status
    // ✨ Guard: if the profile is mid-registration (registrationStatus exists and is not
    // COMPLETED), treat the caller as still in the registration funnel. In that context
    // we must NOT auto-flip isCompleted=true just because the profile already has roles,
    // since the user has not finished the helper/partner registration flow yet.
    const existingRegStep = existingProfile.registrationStatus?.currentStep;
    const isInRegistrationFunnel =
      existingRegStep !== undefined && existingRegStep !== 'COMPLETED';
    // Also treat a *new* registrationStatus payload that is not COMPLETED as funnel context.
    const incomingRegStep = (profileData as any).registrationStatus?.currentStep;
    const incomingIsInFunnel = incomingRegStep !== undefined && incomingRegStep !== 'COMPLETED';
    const midRegistration = isInRegistrationFunnel || incomingIsInFunnel;

    const hasRoles =
      (profileData.roles !== undefined &&
        persistRoles(profileData.roles).length > 0) ||
      (!!existingProfile.roles && existingProfile.roles.length > 0);
    const hasName = !!((profileData.name !== undefined && profileData.name) || existingProfile.name);
    const hasEmail = !!((profileData.email !== undefined && profileData.email) || existingProfile.email);

    const currentOnboardingStatus = existingProfile.onboardingStatus || {
      isCompleted: false,
      completedSteps: { roles: false, profile: false },
      lastStep: 'roles',
      completedAt: null
    };

    const updatedCompletedSteps = {
      roles: !!hasRoles || currentOnboardingStatus.completedSteps.roles,
      profile: (hasName && hasEmail) || currentOnboardingStatus.completedSteps.profile
    };

    // During registration, preserve the existing isCompleted value; only flip it when
    // the profile is NOT in a registration funnel (i.e., regular profile update).
    const isOnboardingComplete = midRegistration
      ? (currentOnboardingStatus.isCompleted || false)
      : updatedCompletedSteps.roles;

    let lastStep = currentOnboardingStatus.lastStep;
    if (profileData.roles && Array.isArray(profileData.roles) && profileData.roles.length > 0) lastStep = 'roles';
    if (profileData.name && profileData.email) lastStep = 'profile';

    updatePayload.onboardingStatus = {
      isCompleted: isOnboardingComplete,
      completedSteps: updatedCompletedSteps,
      completedAt: isOnboardingComplete ? (currentOnboardingStatus.completedAt || now) : null,
      lastStep
    };

    // ✨ LOG: Before MongoDB update
    logger.debug('💾 [MONGODB] Updating profile in MongoDB', {
      uid,
      updatePayload: {
        ...updatePayload,
        // Don't log full objects, just keys
        location: updatePayload.location ? 'present' : 'not present',
        skills: updatePayload.skills ? 'present' : 'not present',
        business: updatePayload.business ? 'present' : 'not present'
      }
    });

    try {
      // Replace roles on write (do not $addToSet) so role switch can remove
      // the previous role instead of accumulating poster+tasker forever.
      const updatedProfile = await Profile.findOneAndUpdate(
        { uid },
        { $set: updatePayload },
        { 
          new: true, 
          runValidators: false,
          setDefaultsOnInsert: true
        }
      ).lean();
      
      // ✨ LOG: After MongoDB update
      logger.info('✅ [PROFILE SERVICE] Profile updated in MongoDB', {
        uid,
        hasUpdatedProfile: !!updatedProfile,
        savedAddressesCount: updatedProfile?.savedAddresses?.length || 0
      });
      
      if (!updatedProfile) {
        throw new NotFoundError('Profile not found after update attempt');
      }

      if (shouldReconcilePartnerServiceArea(existingProfile, profileData)) {
        const env = validateEnv();
        if (!env.TASK_SERVICE_URL || !env.SERVICE_AUTH_TOKEN) {
          throw new InternalServerError(
            'Cannot reconcile assigned work because task-service authentication is not configured',
          );
        }

        try {
          const response = await axios.post(
            `${env.TASK_SERVICE_URL.replace(/\/$/, '')}/api/v1/book-now/internal/partner-service-area-changed`,
            { uid },
            {
              headers: {
                'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
                'X-Service-Name': 'user-service',
              },
              timeout: 10000,
            },
          );
          logger.info('Reconciled partner assignments after service-area update', {
            uid,
            checkedCount: response.data?.data?.checkedCount,
            unassignedCount: response.data?.data?.unassignedCount,
          });
        } catch (error: any) {
          logger.error('Failed to reconcile partner assignments after service-area update', {
            uid,
            status: error?.response?.status || null,
            message: error?.message || 'Unknown error',
          });
          throw new InternalServerError(
            'Profile was updated, but assigned work could not be reconciled. Please retry.',
          );
        }
      }

      // If this profile is a helper with a city, fulfill "Notify me" waitlist (once per request).
      void import('./LocationNotifyService')
        .then(({ LocationNotifyService }) => {
          LocationNotifyService.maybeNotifyWaitersForHelperProfile(
            updatedProfile as {
              roles?: unknown;
              location?: unknown;
              isActive?: boolean;
              dataPrivacy?: { accountDeleted?: boolean };
            },
          );
        })
        .catch(() => undefined);

      return updatedProfile as unknown as IProfileDocument;
    } catch (error: any) {
      logger.error('❌ [PROFILE SERVICE] Error updating profile', {
        uid,
        error: error.message,
        errorName: error.name,
        errorCode: error.code,
        errorStack: error.stack?.substring(0, 1000),
        fieldsBeingUpdated: Object.keys(updatePayload),
        savedAddressesInfo: updatePayload.savedAddresses ? {
          count: updatePayload.savedAddresses.length,
          firstAddress: updatePayload.savedAddresses[0] ? {
            label: updatePayload.savedAddresses[0].label,
            addressLength: updatePayload.savedAddresses[0].address?.length || 0,
            hasCoordinates: Array.isArray(updatePayload.savedAddresses[0].coordinates),
            coordinatesLength: updatePayload.savedAddresses[0].coordinates?.length,
            coordinates: updatePayload.savedAddresses[0].coordinates,
            hasAddressDetails: !!updatePayload.savedAddresses[0].addressDetails
          } : null
        } : null
      });
      throw error;
    }
  }

  /**
   * Bulk delete profiles from MongoDB (optimized with deleteMany)
   * Note: This does NOT handle cascade deletion or Firebase deletion
   * Those should be handled separately before calling this method
   */
  static async bulkDeleteProfiles(uids: string[]): Promise<{ deletedCount: number }> {
    if (!uids || uids.length === 0) {
      return { deletedCount: 0 };
    }

    if (uids.length > 1000) {
      throw new Error('Maximum 1000 UIDs per bulk delete operation');
    }

    try {
      const deleteResult = await Profile.deleteMany({ uid: { $in: uids } });
      
      logger.info(`✅ Bulk deleted ${deleteResult.deletedCount} profiles from MongoDB`, {
        requested: uids.length,
        deleted: deleteResult.deletedCount
      });

      return { deletedCount: deleteResult.deletedCount };
    } catch (error: any) {
      logger.error('❌ Bulk profile delete failed:', error);
      throw error;
    }
  }

  /** 
   * Delete profile and all associated data
   */
  static async deleteProfile(uid: string): Promise<{ deletedCount: number; cascadeDeleteResult?: any }> {
    const env = validateEnv();
    
    logger.info(`🗑️ Starting profile deletion for user: ${uid}`);

    try {
      // Resolve profileId (ObjectId) for task-service cascade - tasks use profileId, not uid
      const profile = await Profile.findOne({ uid }).select('_id').lean();
      const profileId = profile?._id?.toString();

      // Step 1: Delete all associated data in Task Service (cascading delete)
      let cascadeDeleteResult = null;
      if (env.TASK_SERVICE_URL && env.SERVICE_AUTH_TOKEN) {
        try {
          logger.info(`📞 Calling Task Service to delete user data: ${uid}${profileId ? ` (profileId: ${profileId})` : ''}`);
          const headers: Record<string, string> = {
            'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
            'X-Service-Name': 'user-service',
            'X-User-Id': uid,
          };
          if (profileId) headers['X-Profile-Id'] = profileId;

          const taskServiceUrl = env.TASK_SERVICE_URL;
          const response = await axios.delete(
            `${taskServiceUrl}/api/v1/cascade-delete/user/${uid}`,
            {
              headers,
              timeout: 30000 // 30 second timeout for cascade delete
            }
          );

          if (response.data && response.data.success) {
            cascadeDeleteResult = response.data.data;
            logger.info(`✅ Task Service cascade delete completed:`, cascadeDeleteResult);
          }
        } catch (error: any) {
          // Log error but don't fail the profile deletion
          // This allows profile deletion even if Task Service is unavailable
          logger.error(`⚠️ Failed to delete user data in Task Service:`, {
            error: error.message,
            status: error.response?.status,
            data: error.response?.data
          });
          
          // If it's a critical error (not just service unavailable), you might want to throw
          // For now, we'll continue with profile deletion
          if (error.response?.status === 404) {
            logger.info(`ℹ️ User has no data in Task Service, continuing with profile deletion`);
          }
        }
      } else {
        logger.warn(`⚠️ TASK_SERVICE_URL or SERVICE_AUTH_TOKEN not configured, skipping cascade delete`);
      }

      // Step 1.5: Delete all associated data in Payment Service (cascading delete)
      if (env.PAYMENT_SERVICE_URL && env.SERVICE_AUTH_TOKEN) {
        try {
          logger.info(`📞 Calling Payment Service to delete user data: ${uid}`);
          const headers: Record<string, string> = {
            'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
            'X-Service-Name': 'user-service',
            'X-User-Id': uid,
          };

          const paymentServiceUrl = env.PAYMENT_SERVICE_URL;
          await axios.delete(
            `${paymentServiceUrl}/api/v1/cascade-delete/user/${uid}`,
            {
              headers,
              timeout: 30000 // 30 second timeout for cascade delete
            }
          );
          logger.info(`✅ Payment Service cascade delete completed`);
        } catch (error: any) {
          logger.error(`⚠️ Failed to delete user data in Payment Service:`, {
            error: error.message,
            status: error.response?.status,
            data: error.response?.data
          });
          
          if (error.response?.status === 404) {
            logger.info(`ℹ️ User has no data in Payment Service, continuing with profile deletion`);
          }
        }
      } else {
        logger.warn(`⚠️ PAYMENT_SERVICE_URL or SERVICE_AUTH_TOKEN not configured, skipping Payment cascade delete`);
      }

      // Step 2: Delete the profile
      const deleteResult = await Profile.deleteOne({ uid });

      if (deleteResult.deletedCount === 0) {
        throw new NotFoundError('Profile not found');
      }

      logger.info(`✅ Profile deleted successfully: ${uid}`);

      // Step 3: Delete Firebase account using Admin SDK (no recent auth required)
      try {
        logger.info(`🗑️ Deleting Firebase account for user: ${uid}`);
        await auth.deleteUser(uid);
        logger.info(`✅ Firebase account deleted successfully: ${uid}`);
      } catch (firebaseError: any) {
        // Log error but don't fail - profile is already deleted
        // Firebase account deletion failure is not critical since profile is gone
        logger.error(`⚠️ Failed to delete Firebase account for user ${uid}:`, {
          error: firebaseError.message,
          code: firebaseError.code
        });
        
        // If user doesn't exist in Firebase, that's okay - continue
        if (firebaseError.code === 'auth/user-not-found') {
          logger.info(`ℹ️ Firebase user ${uid} not found (may have been deleted already)`);
        }
      }

      return { 
        deletedCount: deleteResult.deletedCount,
        cascadeDeleteResult 
      };
    } catch (error: any) {
      logger.error(`❌ Error deleting profile for user ${uid}:`, error);
      throw error;
    }
  }

  /**
   * Get profile completion percentage
   */
  static async getProfileCompletion(uid: string): Promise<any> {
    const profile = await Profile.findOne({ uid }).lean();
    if (!profile) {
      throw new NotFoundError('Profile not found');
    }

    // Use static method from Profile model (TypeScript doesn't recognize statics properly)
    const ProfileModel = Profile as any;
    if (ProfileModel.calculateCompletionPercentage) {
      return ProfileModel.calculateCompletionPercentage(profile as unknown as IProfileDocument);
    }
    // Fallback if static method not available
    throw new InternalServerError('Profile completion calculation not available');
  }

  /**
   * Get onboarding status
   */
  static async getOnboardingStatus(uid: string): Promise<any> {
    const profile = await Profile.findOne({ uid }).lean();

    if (!profile) {
      return {
        isCompleted: false,
        completedSteps: {
          location: false,
          roles: false,
          profile: false
        },
        lastStep: 'location'
      };
    }

    return profile.onboardingStatus || {
      isCompleted: false,
      completedSteps: {
        location: false,
        roles: false,
        profile: false
      },
      lastStep: 'location'
    };
  }

  /**
   * List users for admin with filters
   */
  static async listWhatsAppAudience(params: {
    app: 'customer_app' | 'helper_app' | 'seller_app';
    categories: string[];
    cities: string[];
    workAreas: string[];
    page: number;
    limit: number;
  }): Promise<{ uids: string[]; total: number }> {
    this.checkConnection();

    const roleValues = {
      customer_app: ['poster', 'requester', 'both', 'customer'],
      helper_app: ['partner'],
      seller_app: ['seller'],
    } as const;
    const query: Record<string, unknown> = {
      'dataPrivacy.accountDeleted': { $ne: true },
      roles: { $in: roleValues[params.app] },
    };

    if (params.app === 'customer_app' && params.cities.length > 0) {
      const cityMatchers = params.cities.map((city) => buildCityMatchRegex(city));
      query.$or = [
        { 'location.addressDetails.city': { $in: cityMatchers } },
        { 'location.city': { $in: cityMatchers } },
        { 'homeLocation.addressDetails.city': { $in: cityMatchers } },
        { 'homeLocation.city': { $in: cityMatchers } },
        { 'savedAddresses.city': { $in: cityMatchers } },
        { 'savedAddresses.addressDetails.city': { $in: cityMatchers } },
        { city: { $in: cityMatchers } },
      ];
    }

    if (params.app === 'helper_app') {
      query['partnerProfile.status'] = 'approved';
      const selectedCategoryNames = new Set(
        params.categories.map((category) => category.trim().toLowerCase()),
      );
      const partnerCategories = WHATSAPP_PARTNER_CATEGORY_GROUPS
        .filter((group) => selectedCategoryNames.has(group.id.toLowerCase()))
        .flatMap((group) => group.partnerCategories);
      query['partnerProfile.categories'] = {
        $in: partnerCategories.map((category) => buildFlexibleTextRegex(category)),
      };
      query.$or = [
        { 'partnerProfile.workAreas': { $in: params.workAreas.map((area) => buildFlexibleTextRegex(area)) } },
        { helperWorkAreas: { $in: params.workAreas.map((area) => buildFlexibleTextRegex(area)) } },
      ];
    }

    const skip = (params.page - 1) * params.limit;
    const [profiles, total] = await Promise.all([
      Profile.find(query)
        .sort({ _id: 1 })
        .skip(skip)
        .limit(params.limit)
        .select({ uid: 1 })
        .lean(),
      Profile.countDocuments(query),
    ]);

    return {
      uids: profiles.map((profile) => String(profile.uid || '')).filter(Boolean),
      total,
    };
  }

  static async listApprovedPartnerAreaData(excludePhones: string[] = []): Promise<any[]> {
    this.checkConnection();

    const query: Record<string, any> = {
      'dataPrivacy.accountDeleted': { $ne: true },
      roles: { $in: ['partner'] },
      'partnerProfile.status': 'approved',
    };
    const phoneExclusionConditions = Array.from(new Set(
      excludePhones.map((phone) => String(phone).replace(/\D/g, '')).filter(Boolean),
    )).map((phone) => {
      const digitsToMatch = phone.length >= 10 ? phone.slice(-10) : phone;
      const phonePattern = phone.length >= 10
        ? `${digitsToMatch.split('').join('\\D*')}$`
        : `^\\D*${digitsToMatch.split('').join('\\D*')}\\D*$`;
      const phoneRegex = new RegExp(phonePattern);
      return {
        $or: [
          { phone: { $regex: phoneRegex } },
          { 'partnerProfile.phone': { $regex: phoneRegex } },
        ],
      };
    });
    if (phoneExclusionConditions.length > 0) {
      query.$nor = phoneExclusionConditions;
    }

    const profiles = await Profile.find(query)
      .select('_id uid name phone isAadhaarVerified partnerProfile.phone partnerProfile.categories partnerProfile.workAreas helperWorkAreas')
      .lean();

    return profiles.map((profile: any) => {
      const partnerProfileWorkAreas = Array.isArray(profile.partnerProfile?.workAreas)
        ? profile.partnerProfile.workAreas
        : [];
      const workAreas = Array.from(new Set([
        ...partnerProfileWorkAreas,
        ...(Array.isArray(profile.helperWorkAreas) ? profile.helperWorkAreas : []),
      ]));
      return {
        _id: String(profile._id),
        profileId: String(profile._id),
        userId: profile.uid,
        uid: profile.uid,
        name: profile.name || '',
        phone: profile.phone || profile.partnerProfile?.phone || '',
        isAadhaarVerified: profile.isAadhaarVerified === true,
        workAreas,
        partnerProfile: {
          phone: profile.partnerProfile?.phone,
          categories: profile.partnerProfile?.categories || [],
          workAreas,
        },
      };
    });
  }

  static async listUsersForAdmin(params: {
    page: number;
    limit: number;
    search?: string;
    status?: string;
    role?: string;
    category?: string;
    city?: string;
    workArea?: string;
    workAreaIds?: string[];
    serviceAreaIds?: string[];
    nearbyTownIds?: string[];
    area?: string;
    isAadhaarVerified?: boolean;
    submittedPartnersOnly?: boolean;
    hasLocation?: boolean;
    registrationCompletion?: 'complete' | 'incomplete';
    isCertified?: boolean;
    isPaymentTester?: boolean;
    createdFrom?: string;
    createdTo?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
    uids?: string;
    excludePhones?: string[];
    includeSummary?: boolean;
  }): Promise<{
    data: any[];
    pagination: {
      page: number;
      limit: number;
      total: number;
      pages: number;
    };
    summary?: Record<string, number>;
  }> {
    this.checkConnection();

    const MAX_LIMIT = 50;
    const MAX_PAGE = 100;
    const {
      page,
      limit,
      search,
      status,
      role,
      category,
      city,
      workArea,
      workAreaIds,
      serviceAreaIds,
      nearbyTownIds,
      area,
      isAadhaarVerified,
      submittedPartnersOnly,
      hasLocation,
      registrationCompletion,
      isCertified,
      isPaymentTester,
      createdFrom,
      createdTo,
      sortBy = 'createdAt',
      sortOrder = 'desc',
      uids,
      excludePhones = [],
      includeSummary,
    } = params;
    const effectiveLimit = Math.min(Math.max(1, Number(limit) || 20), MAX_LIMIT);
    const effectivePage = Math.min(Math.max(1, Number(page) || 1), MAX_PAGE);
    const skip = (effectivePage - 1) * effectiveLimit;
    const normalizedRoleFilter = role?.trim().toLowerCase();
    const isPartnerRoleFilter =
      normalizedRoleFilter === 'partner' || normalizedRoleFilter === 'partner_only';

    // Build query using $and to properly combine conditions
    // Default: exclude deleted accounts
    const query: any = {
      'dataPrivacy.accountDeleted': { $ne: true }
    };
    const andConditions: any[] = [];
    const normalizedExcludedPhones = Array.from(new Set(
      excludePhones
        .map((phone) => String(phone).replace(/\D/g, ''))
        .filter(Boolean),
    ));

    if (normalizedExcludedPhones.length > 0) {
      const phoneExclusionConditions = normalizedExcludedPhones.map((phone) => {
        const digitsToMatch = phone.length >= 10 ? phone.slice(-10) : phone;
        const phonePattern = phone.length >= 10
          ? `${digitsToMatch.split('').join('\\D*')}$`
          : `^\\D*${digitsToMatch.split('').join('\\D*')}\\D*$`;
        const phoneRegex = new RegExp(phonePattern);
        return {
          $or: [
            { phone: { $regex: phoneRegex } },
            { 'partnerProfile.phone': { $regex: phoneRegex } },
          ],
        };
      });
      andConditions.push({ $nor: phoneExclusionConditions });
    }

    // Filter by specific uids if provided
    if (uids && typeof uids === 'string') {
      const uidArray = uids.split(',').map(id => id.trim()).filter(Boolean);
      if (uidArray.length > 0) {
        andConditions.push({ uid: { $in: uidArray } });
      }
    }

    // Search by name, email, or phone
    if (search) {
      andConditions.push({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { email: { $regex: search, $options: 'i' } },
          { phone: { $regex: search, $options: 'i' } },
          { uid: { $regex: search, $options: 'i' } },
        ],
      });
    }

    // Filter by status
    // Handle both new status field and legacy isActive field
    // If no status filter, show all users (don't filter by status)
    if (status && status !== 'all' && !isPartnerRoleFilter) {
      if (status === 'active') {
        // Active users: either status='active' OR (status doesn't exist AND isActive=true)
        andConditions.push({
          $or: [
            { status: 'active' },
            { status: { $exists: false }, isActive: true },
          ],
        });
      } else {
        // For suspended/banned/inactive, check status field directly
        andConditions.push({ status: status });
      }
    }

    // Filter by role
    if (role && role !== 'all') {
      const normalizedRole = role.trim().toLowerCase();
      if (normalizedRole === 'empty') {
        andConditions.push({
          $or: [
            { roles: { $exists: false } },
            { roles: null },
            { roles: { $size: 0 } },
          ],
        });
      } else if (normalizedRole === 'helper' || normalizedRole === 'tasker') {
        andConditions.push({ roles: { $in: ['tasker', 'both', 'helper'] } });
      } else if (normalizedRole === 'customer' || normalizedRole === 'poster' || normalizedRole === 'requester') {
        andConditions.push({ roles: { $in: ['poster', 'requester', 'both', 'customer'] } });
      } else if (normalizedRole === 'partner') {
        andConditions.push({ roles: { $in: ['partner'] } });
      } else if (normalizedRole === 'customer_only') {
        andConditions.push({
          $and: [
            { roles: { $in: ['poster', 'requester', 'both', 'customer'] } },
            { roles: { $nin: ['partner'] } },
          ],
        });
      } else if (normalizedRole === 'partner_only') {
        andConditions.push({
          $and: [
            { roles: { $in: ['partner'] } },
            { roles: { $nin: ['poster', 'requester', 'both', 'customer'] } },
          ],
        });
      } else if (normalizedRole === 'customer_partner_both') {
        andConditions.push({
          $and: [
            { roles: { $in: ['poster', 'requester', 'both', 'customer'] } },
            { roles: { $in: ['partner'] } },
          ],
        });
      } else if (normalizedRole === 'customer_partner_all') {
        andConditions.push({
          $or: [
            { roles: { $in: ['poster', 'requester', 'both', 'customer'] } },
            { roles: { $in: ['partner'] } },
          ],
        });
      } else if (normalizedRole === 'seller') {
        andConditions.push({ roles: 'seller' });
      } else if (normalizedRole === 'both') {
        andConditions.push({
          $or: [
            { roles: 'both' },
            {
              $and: [
                { roles: { $in: ['poster', 'requester', 'customer'] } },
                { roles: { $in: ['tasker', 'helper', 'performer'] } },
              ],
            },
          ],
        });
      }
    }

    if (isPartnerRoleFilter) {
      if (status && status !== 'all') {
        andConditions.push({ 'partnerProfile.status': status });
      }
    } else if (status && status !== 'all') {
      if (status === 'active') {
        andConditions.push({
          $or: [
            { status: 'active' },
            { status: { $exists: false }, isActive: true },
          ],
        });
      } else {
        andConditions.push({ status: status });
      }
    }

    if (submittedPartnersOnly && role?.trim().toLowerCase() === 'partner') {
      andConditions.push({
        $or: [
          { 'partnerProfile.onboardingCompleted': true },
          {
            'partnerProfile.status': {
              $in: ['pending_review', 'approved', 'rejected', 'suspended'],
            },
          },
        ],
      });
    }

    if (category && category.trim()) {
      const categoryRegex = buildFlexibleTextRegex(category);
      const categoryNameRegex = buildFlexibleTextRegex(category, false);
      if (isPartnerRoleFilter) {
        const normalizedCategory = category.trim().toLowerCase();
        const partnerCategoryValues =
          normalizedCategory === 'cleaning_related'
            ? CLEANING_PARTNER_CATEGORY_VALUES
            : [
                category,
                ...(PARTNER_CATEGORY_FILTER_ALIASES[normalizedCategory] || []),
              ];
        const partnerCategoryConditions: Record<string, unknown>[] = [
          {
            'partnerProfile.categories': {
              $in: partnerCategoryValues.map((value) =>
                buildFlexibleTextRegex(value),
              ),
            },
          },
        ];

        for (const value of partnerCategoryValues) {
          const skillGroupId = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
          if (skillGroupId) {
            partnerCategoryConditions.push({
              [`partnerProfile.skills.${skillGroupId}`]: { $exists: true },
            });
          }
        }

        andConditions.push({ $or: partnerCategoryConditions });
      } else {
        andConditions.push({
          $and: [
            { roles: { $in: ['tasker', 'both', 'helper'] } },
            {
              $or: [
                { 'skills.primaryCategory': categoryRegex },
                { 'skills.list.category': categoryRegex },
                { 'skills.list.name': categoryNameRegex },
              ],
            },
          ],
        });
      }
    }

    if (city && city.trim()) {
      const cityNameRegex = buildCityMatchRegex(city, true);
      const isRajagopalpet =
        city.trim().toLowerCase().replace(/[\s_-]+/g, '') === 'rajagopalpet';

      andConditions.push({
        $or: [
          { 'location.addressDetails.city': cityNameRegex },
          { 'location.city': cityNameRegex },
          { 'homeLocation.addressDetails.city': cityNameRegex },
          { 'homeLocation.city': cityNameRegex },
          {
            savedAddresses: {
              $elemMatch: {
                isDefault: true,
                $or: [
                  { city: cityNameRegex },
                  { 'addressDetails.city': cityNameRegex },
                ],
              },
            },
          },
          { city: cityNameRegex },
          ...(isRajagopalpet
            ? [
                { 'location.addressDetails.area': cityNameRegex },
                { 'homeLocation.addressDetails.area': cityNameRegex },
                { 'savedAddresses.addressDetails.area': cityNameRegex },
                { 'partnerProfile.workAreas': cityNameRegex },
                { helperWorkAreas: cityNameRegex },
              ]
            : []),
        ],
      });
    }

    if (workArea && workArea.trim()) {
      const workAreaRegex = buildFlexibleTextRegex(workArea.trim());
      const normalizedRole = role?.trim().toLowerCase();
      if (
        normalizedRole === 'partner' ||
        normalizedRole === 'partner_only' ||
        normalizedRole === 'helper' ||
        normalizedRole === 'tasker'
      ) {
        andConditions.push({
          $or: [
            { 'partnerProfile.workAreas': workAreaRegex },
            { helperWorkAreas: workAreaRegex },
          ],
        });
      } else {
        andConditions.push({
          $or: [
            {
              'location.addressDetails.area': workAreaRegex,
              'location.addressDetails.city': /^hyderabad$/i,
            },
            {
              'homeLocation.addressDetails.area': workAreaRegex,
              'homeLocation.addressDetails.city': /^hyderabad$/i,
            },
          ],
        });
      }
    }

    if (isPartnerRoleFilter && workAreaIds?.length) {
      andConditions.push({
        $or: [
          { 'partnerProfile.workAreas': { $in: workAreaIds } },
          { helperWorkAreas: { $in: workAreaIds } },
        ],
      });
    }

    if (isPartnerRoleFilter && serviceAreaIds?.length) {
      andConditions.push({
        $or: [
          { 'partnerProfile.workAreas': { $in: serviceAreaIds } },
          { helperWorkAreas: { $in: serviceAreaIds } },
        ],
      });
    }

    if (isPartnerRoleFilter && nearbyTownIds?.length) {
      andConditions.push({
        $or: [
          { 'partnerProfile.workAreas': { $in: nearbyTownIds } },
          { helperWorkAreas: { $in: nearbyTownIds } },
        ],
      });
    }

    if (area && area.trim() && area !== 'all') {
      const areaRegex = buildFlexibleTextRegex(area.trim(), false);

      andConditions.push({
        $or: [
          { 'location.addressDetails.area': areaRegex },
          { 'homeLocation.addressDetails.area': areaRegex },
          {
            savedAddresses: {
              $elemMatch: {
                'addressDetails.area': areaRegex,
              },
            },
          },
          { 'location.address': areaRegex },
          { 'homeLocation.address': areaRegex },
          {
            savedAddresses: {
              $elemMatch: {
                address: areaRegex,
              },
            },
          },
        ],
      });
    }

    if (includeSummary && isPartnerRoleFilter) {
      // Keep the query used for list data if role=partner.
    }

    if (typeof isAadhaarVerified === 'boolean') {
      andConditions.push(
        isAadhaarVerified
          ? { isAadhaarVerified: true }
          : { isAadhaarVerified: { $ne: true } },
      );
    }

    const profileLocationCondition = {
      $or: [
        {
          'location.coordinates.0': { $type: 'number' },
          'location.coordinates.1': { $type: 'number' },
        },
        { 'location.address': { $type: 'string', $ne: '' } },
        { 'location.addressDetails.city': { $type: 'string', $ne: '' } },
        { 'location.addressDetails.area': { $type: 'string', $ne: '' } },
        {
          'homeLocation.coordinates.0': { $type: 'number' },
          'homeLocation.coordinates.1': { $type: 'number' },
        },
        { 'homeLocation.address': { $type: 'string', $ne: '' } },
        { 'homeLocation.addressDetails.city': { $type: 'string', $ne: '' } },
        { 'homeLocation.addressDetails.area': { $type: 'string', $ne: '' } },
        { 'savedAddresses.0': { $exists: true } },
      ],
    };

    if (typeof hasLocation === 'boolean') {
      andConditions.push(
        hasLocation ? profileLocationCondition : { $nor: [profileLocationCondition] },
      );
    }

    if (registrationCompletion) {
      const customerRoles = ['poster', 'requester', 'customer', 'both'];
      const providerLocationCondition = {
        $or: [
          profileLocationCondition,
          { 'partnerProfile.workAreas.0': { $exists: true } },
          { 'helperWorkAreas.0': { $exists: true } },
        ],
      };
      const hasProviderSkillsOrCategories = {
        $or: [
          { 'partnerProfile.categories.0': { $exists: true } },
          { 'partnerProfile.skills': { $exists: true, $ne: {} } },
          { 'skills.primaryCategory': { $type: 'string', $ne: '' } },
          { 'skills.list.0': { $exists: true } },
        ],
      };
      const normalizedRoleFilter = role?.trim().toLowerCase();
      const completeRegistrationCondition =
        normalizedRoleFilter === 'customer' ||
        normalizedRoleFilter === 'poster' ||
        normalizedRoleFilter === 'requester'
          ? profileLocationCondition
          : normalizedRoleFilter === 'partner'
            ? {
                $and: [
                  {
                    $or: [
                      { 'partnerProfile.onboardingCompleted': true },
                      {
                        'partnerProfile.status': {
                          $in: ['pending_review', 'approved', 'rejected', 'suspended'],
                        },
                      },
                    ],
                  },
                  providerLocationCondition,
                  hasProviderSkillsOrCategories,
                ],
              }
            : {
                $or: [
                  {
                    $and: [
                      { roles: { $in: customerRoles } },
                      profileLocationCondition,
                    ],
                  },
                  {
                    $and: [
                      { roles: { $nin: customerRoles } },
                      providerLocationCondition,
                      hasProviderSkillsOrCategories,
                    ],
                  },
                ],
              };

      andConditions.push(
        registrationCompletion === 'complete'
          ? completeRegistrationCondition
          : { $nor: [completeRegistrationCondition] },
      );
    }

    if (typeof isCertified === 'boolean') {
      if (isCertified) {
        andConditions.push({ 'skills.list.certified': true });
      } else {
        andConditions.push({ 'skills.list.certified': { $ne: true } });
      }
    }

    if (typeof isPaymentTester === 'boolean') {
      andConditions.push({ isPaymentTester });
    }

    if (createdFrom || createdTo) {
      const createdAt: any = {};
      if (createdFrom) {
        const fromDate = new Date(createdFrom);
        if (!Number.isNaN(fromDate.getTime())) {
          createdAt.$gte = fromDate;
        }
      }
      if (createdTo) {
        const toDate = new Date(createdTo);
        if (!Number.isNaN(toDate.getTime())) {
          // Include full day for date-only inputs
          toDate.setHours(23, 59, 59, 999);
          createdAt.$lte = toDate;
        }
      }
      if (Object.keys(createdAt).length > 0) {
        andConditions.push({ createdAt });
      }
    }

    // Combine all conditions
    if (andConditions.length > 0) {
      if (andConditions.length === 1) {
        Object.assign(query, andConditions[0]);
      } else {
        query.$and = andConditions;
      }
    }
    
    // If no conditions, query will be empty {} which means "get all profiles"

    // Build sort
    const sort: any = {};
    sort[sortBy] = sortOrder === 'asc' ? 1 : -1;

    // Log query for debugging
    logger.info('ListUsersForAdmin - Query:', JSON.stringify(query, null, 2));
    logger.info('ListUsersForAdmin - Params:', {
      page: effectivePage,
      limit: effectiveLimit,
      skip,
      sortBy,
      sortOrder,
      search,
      status,
      role,
      isAadhaarVerified,
      createdFrom,
      createdTo,
    });

    // First check total profiles in database (for debugging)
    const totalProfilesInDb = normalizedExcludedPhones.length > 0
      ? undefined
      : await Profile.countDocuments({});
    logger.info(`Total profiles in database: ${totalProfilesInDb}`);

    // Execute query
    const [profiles, total] = await Promise.all([
      Profile.find(query)
        .select('uid name email phone gender dob roles userType status isActive isVerified isPaymentTester isAadhaarVerified isPANVerified isBankVerified rating totalReviews totalTasks completedTasks postedTasks earnedAmount photoURL createdAt updatedAt bannedAt suspendedAt skills location homeLocation partnerProfile helperWorkAreas registrationStatus')
        .sort(sort)
        .skip(skip)
        .limit(effectiveLimit)
        .lean(),
      Profile.countDocuments(query),
    ]);

    // Log results for debugging
    if (totalProfilesInDb !== undefined) {
      logger.info(`ListUsersForAdmin - Results: ${profiles.length} profiles found, total matching query: ${total}, total in DB: ${totalProfilesInDb}`);
    }
    
    if (profiles.length > 0) {
      logger.info('Sample profile:', {
        uid: profiles[0].uid,
        name: profiles[0].name,
        status: profiles[0].status,
        isActive: profiles[0].isActive,
      });
    } else if (totalProfilesInDb !== undefined && totalProfilesInDb > 0) {
      logger.warn(`⚠️ Query returned 0 profiles but database has ${totalProfilesInDb} profiles. Query might be too restrictive.`);
    }

    // Transform to match expected format
    const data = profiles.map((profile: any) => {
      // Determine status: use status field if exists, otherwise derive from isActive
      const userStatus = profile.status || (profile.isActive !== false ? 'active' : 'inactive');
      const normalizedRoles = normalizeRoles(profile.roles);
      
      return {
        _id: profile._id.toString(),
        profileId: profile._id.toString(),
        userId: profile.uid,
        uid: profile.uid,
        name: profile.name || '',
        email: profile.email || '',
        phone: profile.phone || '',
        gender: profile.gender || '',
        dob: profile.dob || null,
        role: derivePrimaryRole(normalizedRoles),
        roles: normalizedRoles,
        userType: profile.userType || 'individual',
        status: userStatus,
        isVerified: profile.isVerified || false,
        isActive: profile.isActive !== false,
        isPaymentTester: profile.isPaymentTester === true,
        rating: profile.rating || 0,
        totalReviews: profile.totalReviews || 0,
        completedTasks: profile.completedTasks || 0,
        postedTasks: profile.postedTasks || 0,
        earnedAmount: profile.earnedAmount || 0,
        photoURL: profile.photoURL || null,
        createdAt: profile.createdAt,
        updatedAt: profile.updatedAt,
        // Include additional profile fields
        isAadhaarVerified: profile.isAadhaarVerified || false,
        isPANVerified: profile.isPANVerified || false,
        isBankVerified: profile.isBankVerified || false,
        bannedAt: profile.bannedAt || null,
        suspendedAt: profile.suspendedAt || null,
        skills: profile.skills || null,
        location: profile.location || null,
        homeLocation: profile.homeLocation || null,
        partnerProfile: profile.partnerProfile || null,
        helperWorkAreas: profile.helperWorkAreas || [],
        registrationStatus: profile.registrationStatus || null,
      };
    });

    const result: {
      data: any[];
      pagination: {
        page: number;
        limit: number;
        total: number;
        pages: number;
      };
      summary?: Record<string, number>;
    } = {
      data,
      pagination: {
        page: effectivePage,
        limit: effectiveLimit,
        total,
        pages: Math.ceil(total / effectiveLimit),
      },
    };

    if (includeSummary && isPartnerRoleFilter) {
      const summaryCounts = await Promise.all([
        Profile.countDocuments({
          ...query,
          'partnerProfile.status': 'pending_review',
        }),
        Profile.countDocuments({
          ...query,
          'partnerProfile.status': 'approved',
        }),
        Profile.countDocuments({
          ...query,
          'partnerProfile.status': 'draft',
        }),
        Profile.countDocuments({
          ...query,
          'partnerProfile.status': 'rejected',
        }),
        Profile.countDocuments({
          ...query,
          'partnerProfile.status': 'suspended',
        }),
      ]);

      result.summary = {
        pending_review: summaryCounts[0],
        approved: summaryCounts[1],
        draft: summaryCounts[2],
        rejected: summaryCounts[3],
        suspended: summaryCounts[4],
      };
    }

    return result;
  }

  /**
   * Distinct Hyderabad sub-areas/localities from user profile locations.
   */
  /**
   * Search helpers (taskers) by name or phone for admin Assign Helper modal.
   * Returns lightweight profile objects: userId (uid), name, phone, email, status, _id (profileId).
   */
  static async searchHelpers(q: string): Promise<any[]> {
    this.checkConnection();

    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const nameRegex = new RegExp(escaped, 'i');
    const phoneDigits = q.replace(/\D/g, '');
    const phoneSearchDigits =
      phoneDigits.startsWith('91') && phoneDigits.length > 10
        ? phoneDigits.slice(-10)
        : phoneDigits;
    const phoneRegex = phoneSearchDigits
      ? new RegExp(phoneSearchDigits.split('').join('\\D*'))
      : null;

    const profiles = await Profile.find({
      roles: { $in: ['tasker', 'partner'] },
      'dataPrivacy.accountDeleted': { $ne: true },
      $or: [
        { name: nameRegex },
        ...(phoneRegex
          ? [
              { phone: phoneRegex },
              { alternatePhone: phoneRegex },
              { 'partnerProfile.phone': phoneRegex },
            ]
          : []),
      ],
    })
      .select('uid name phone alternatePhone email status partnerProfile.phone _id')
      .limit(20)
      .lean();

    return profiles.map((p: any) => ({
      userId: p.uid,
      uid: p.uid,
      _id: p._id?.toString(),
      profileId: p._id?.toString(),
      name: p.name || 'Unknown',
      phone: p.phone || p.alternatePhone || p.partnerProfile?.phone || null,
      email: p.email || null,
      status: p.status || 'active',
    }));
  }

  static async getPromotionalCustomerAudience(params: {
    limit?: number;
    cursor?: string;
    type?: string;
    uids?: string[];
    createdFrom?: string;
    createdTo?: string;
  }): Promise<{
    data: Array<{
      uid: string;
      name: string | null;
    }>;
    pagination: {
      limit: number;
      returned: number;
      nextCursor: string | null;
      hasMore: boolean;
    };
  }> {
    this.checkConnection();

    const requestedLimit = Number(params.limit) || 250;
    const limit = Math.min(Math.max(requestedLimit, 1), 1000);
    const match: Record<string, any> = {
      'dataPrivacy.accountDeleted': { $ne: true },
      roles: { $in: ['poster', 'requester', 'both', 'customer'] },
      $or: [
        { status: 'active' },
        { status: { $exists: false }, isActive: true },
      ],
    };
    const normalizedRequestedUids = Array.from(
      new Set(
        (params.uids || [])
          .map((uid) => String(uid || '').trim())
          .filter(Boolean),
      ),
    );

    if (normalizedRequestedUids.length > 0) {
      match.uid = { $in: normalizedRequestedUids };
    }

    if (params.createdFrom || params.createdTo) {
      const createdAt: Record<string, Date> = {};
      if (params.createdFrom) {
        const fromDate = new Date(params.createdFrom);
        if (Number.isNaN(fromDate.getTime())) {
          throw new BadRequestError('Invalid createdFrom');
        }
        createdAt.$gte = fromDate;
      }
      if (params.createdTo) {
        const toDate = new Date(params.createdTo);
        if (Number.isNaN(toDate.getTime())) {
          throw new BadRequestError('Invalid createdTo');
        }
        toDate.setHours(23, 59, 59, 999);
        createdAt.$lte = toDate;
      }
      match.createdAt = createdAt;
    }

    if (params.cursor) {
      if (!mongoose.Types.ObjectId.isValid(params.cursor)) {
        throw new BadRequestError('Invalid cursor');
      }

      match._id = { $gt: new mongoose.Types.ObjectId(params.cursor) };
    }
    const fetchCandidateRows = async (cursor?: string | null, chunkLimit = limit) => {
      const candidateMatch = { ...match } as Record<string, any>;
      if (cursor) {
        if (!mongoose.Types.ObjectId.isValid(cursor)) {
          throw new BadRequestError('Invalid cursor');
        }
        candidateMatch._id = { $gt: new mongoose.Types.ObjectId(cursor) };
      }

      return Profile.aggregate([
        { $match: candidateMatch },
        { $sort: { _id: 1 } },
        {
          $project: {
            _id: 1,
            uid: 1,
            name: 1,
          },
        },
        { $limit: chunkLimit + 1 },
      ]);
    };

    const shouldApplyFirstBookingFilter = params.type === FIRST_BOOKING_PROMOTIONAL_TYPE;

    if (!shouldApplyFirstBookingFilter) {
      const rows = await fetchCandidateRows(params.cursor, limit);
      const hasMore = rows.length > limit;
      const slicedRows = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor =
        hasMore && slicedRows.length > 0
          ? String(slicedRows[slicedRows.length - 1]._id)
          : null;

      return {
        data: slicedRows.map((row: any) => ({
          uid: String(row.uid),
          name: typeof row.name === 'string' && row.name.trim().length > 0 ? row.name : null,
        })),
        pagination: {
          limit,
          returned: slicedRows.length,
          nextCursor,
          hasMore,
        },
      };
    }

    const eligibleRows: Array<{ _id: unknown; uid: string; name: string | null }> = [];
    const chunkLimit = Math.min(Math.max(Math.ceil(limit / 2), 25), 200);
    let cursor = params.cursor || null;
    let hasMore = false;

    while (eligibleRows.length < limit) {
      const rows = await fetchCandidateRows(cursor, chunkLimit);
      if (rows.length === 0) {
        hasMore = false;
        break;
      }

      const chunkHasMore = rows.length > chunkLimit;
      const candidateRows = chunkHasMore ? rows.slice(0, chunkLimit) : rows;
      const eligibleUidSet = await resolveFirstBookingEligibleCustomerUids(
        candidateRows.map((row: any) => String(row.uid)),
      );

      for (const row of candidateRows as any[]) {
        const uid = String(row.uid || '').trim();
        if (!uid || !eligibleUidSet.has(uid)) {
          continue;
        }

        eligibleRows.push({
          _id: row._id,
          uid,
          name: typeof row.name === 'string' && row.name.trim().length > 0 ? row.name : null,
        });

        cursor = String(row._id);
        if (eligibleRows.length >= limit) {
          break;
        }
      }

      if (eligibleRows.length < limit) {
        cursor = String(candidateRows[candidateRows.length - 1]._id);
      }

      if (!chunkHasMore) {
        hasMore = false;
        break;
      }

      hasMore = true;
    }

    return {
      data: eligibleRows.map((row) => ({
        uid: row.uid,
        name: row.name,
      })),
      pagination: {
        limit,
        returned: eligibleRows.length,
        nextCursor: hasMore ? cursor : null,
        hasMore,
      },
    };
  }

  static async executePromotionalWhatsAppCampaign(params: {
    templateKey: string;
    createdFrom?: string;
    createdTo?: string;
    cursor?: string;
    limit?: number;
    dryRun?: boolean;
    preferenceCategory?: 'marketing' | 'promotions';
    uids?: string[];
  }): Promise<{
    campaign: {
      templateKey: string;
      createdFrom: string;
      createdTo: string;
      dryRun: boolean;
      preferenceCategory: 'marketing' | 'promotions';
      source: 'preset' | 'manual';
    };
    summary: {
      requested: number;
      eligible: number;
      sent: number;
      skippedPreference: number;
      skippedInvalidPhone: number;
      failed: number;
    };
    recipients: Array<{
      uid: string;
      name: string | null;
      phone: string | null;
      createdAt: string | null;
      status: 'eligible' | 'sent' | 'skipped_preference' | 'skipped_invalid_phone' | 'failed';
      reason?: string;
      idempotencyKey: string;
    }>;
    pagination: {
      limit: number;
      returned: number;
      nextCursor: string | null;
      hasMore: boolean;
    };
  }> {
    this.checkConnection();

    const templateKey = String(params.templateKey || '').trim();
    if (!templateKey) {
      throw new BadRequestError('templateKey is required');
    }

    const preset = PROMOTIONAL_WHATSAPP_DATE_PRESETS[templateKey];
    const resolvedCreatedFrom = String(
      params.createdFrom || preset?.createdFrom || '',
    ).trim();
    const resolvedCreatedTo = String(
      params.createdTo || preset?.createdTo || '',
    ).trim();

    if (!resolvedCreatedFrom || !resolvedCreatedTo) {
      throw new BadRequestError('createdFrom and createdTo are required');
    }

    const createdFromDate = new Date(resolvedCreatedFrom);
    const createdToDate = new Date(resolvedCreatedTo);
    if (
      Number.isNaN(createdFromDate.getTime()) ||
      Number.isNaN(createdToDate.getTime())
    ) {
      throw new BadRequestError('Invalid createdFrom or createdTo');
    }

    const effectiveLimit = Math.min(
      Math.max(1, Number(params.limit) || 200),
      1000,
    );
    const dryRun = params.dryRun !== false;
    const preferenceCategory =
      params.preferenceCategory === 'promotions' ? 'promotions' : 'marketing';

    const audience = await this.getPromotionalCustomerAudience({
      limit: effectiveLimit,
      cursor: params.cursor,
      createdFrom: resolvedCreatedFrom,
      createdTo: resolvedCreatedTo,
      uids: params.uids,
    });

    const requestedUids = audience.data.map((user) => user.uid);
    if (requestedUids.length === 0) {
      return {
        campaign: {
          templateKey,
          createdFrom: resolvedCreatedFrom,
          createdTo: resolvedCreatedTo,
          dryRun,
          preferenceCategory,
          source: preset ? 'preset' : 'manual',
        },
        summary: {
          requested: 0,
          eligible: 0,
          sent: 0,
          skippedPreference: 0,
          skippedInvalidPhone: 0,
          failed: 0,
        },
        recipients: [],
        pagination: audience.pagination,
      };
    }

    const profiles = await Profile.find({
      uid: { $in: requestedUids },
      'dataPrivacy.accountDeleted': { $ne: true },
    })
      .select('uid name phone createdAt')
      .lean();

    const profileMap = new Map(
      profiles.map((profile: any) => [String(profile.uid), profile]),
    );

    const blockedPrefs = await NotificationPreferences.find({
      uid: { $in: requestedUids },
      $or: [
        { 'whatsapp.enabled': false },
        { [`whatsapp.${preferenceCategory}`]: false },
      ],
    })
      .select('uid')
      .lean();
    const blockedUidSet = new Set(
      blockedPrefs.map((doc: any) => String(doc.uid || '').trim()).filter(Boolean),
    );

    const recipients: Array<{
      uid: string;
      name: string | null;
      phone: string | null;
      createdAt: string | null;
      status: 'eligible' | 'sent' | 'skipped_preference' | 'skipped_invalid_phone' | 'failed';
      reason?: string;
      idempotencyKey: string;
    }> = [];

    let eligible = 0;
    let sent = 0;
    let skippedPreference = 0;
    let skippedInvalidPhone = 0;
    let failed = 0;

    for (const row of audience.data) {
      const profile: any = profileMap.get(row.uid);
      const normalizedPhone = normalizePhoneForCampaign(profile?.phone);
      const createdAt = profile?.createdAt ? toIsoString(profile.createdAt) : null;
      const idempotencyKey = [
        'promo-wa',
        templateKey,
        resolvedCreatedFrom,
        resolvedCreatedTo,
        row.uid,
      ]
        .join(':')
        .slice(0, 190);

      if (blockedUidSet.has(row.uid)) {
        skippedPreference += 1;
        recipients.push({
          uid: row.uid,
          name: row.name || null,
          phone: normalizedPhone,
          createdAt,
          status: 'skipped_preference',
          reason: `whatsapp_${preferenceCategory}_disabled`,
          idempotencyKey,
        });
        continue;
      }

      if (!normalizedPhone) {
        skippedInvalidPhone += 1;
        recipients.push({
          uid: row.uid,
          name: row.name || null,
          phone: null,
          createdAt,
          status: 'skipped_invalid_phone',
          reason: 'missing_or_invalid_phone',
          idempotencyKey,
        });
        continue;
      }

      eligible += 1;

      if (dryRun) {
        recipients.push({
          uid: row.uid,
          name: row.name || null,
          phone: normalizedPhone,
          createdAt,
          status: 'eligible',
          idempotencyKey,
        });
        continue;
      }

      const delivered = await DialogWhatsAppClient.triggerNotification({
        eventKey: templateKey,
        recipientPhone: normalizedPhone,
        payload: {
          uid: row.uid,
          customer_name: row.name || 'Customer',
          registration_date: createdAt,
          template_key: templateKey,
        },
        idempotencyKey,
      });

      if (delivered) {
        sent += 1;
        recipients.push({
          uid: row.uid,
          name: row.name || null,
          phone: normalizedPhone,
          createdAt,
          status: 'sent',
          idempotencyKey,
        });
      } else {
        failed += 1;
        recipients.push({
          uid: row.uid,
          name: row.name || null,
          phone: normalizedPhone,
          createdAt,
          status: 'failed',
          reason: 'dialog_trigger_failed',
          idempotencyKey,
        });
      }
    }

    return {
      campaign: {
        templateKey,
        createdFrom: resolvedCreatedFrom,
        createdTo: resolvedCreatedTo,
        dryRun,
        preferenceCategory,
        source: preset ? 'preset' : 'manual',
      },
      summary: {
        requested: audience.data.length,
        eligible,
        sent,
        skippedPreference,
        skippedInvalidPhone,
        failed,
      },
      recipients,
      pagination: audience.pagination,
    };
  }

  static async getHyderabadSubAreas(): Promise<string[]> {
    this.checkConnection();

    const hyderabadCityMatch = {
      'dataPrivacy.accountDeleted': { $ne: true },
      $or: [
        { 'location.addressDetails.city': /^hyderabad$/i },
        { 'homeLocation.addressDetails.city': /^hyderabad$/i },
        { 'location.city': /^hyderabad$/i },
        { 'homeLocation.city': /^hyderabad$/i },
        { city: /^hyderabad$/i },
        { 'location.address': /hyderabad/i },
        { 'homeLocation.address': /hyderabad/i },
        { 'savedAddresses.address': /hyderabad/i },
        { 'savedAddresses.addressDetails.city': /^hyderabad$/i },
      ],
    };

    const profiles = await Profile.find(hyderabadCityMatch)
      .select(
        'location.addressDetails.area homeLocation.addressDetails.area savedAddresses.addressDetails.area location.address homeLocation.address savedAddresses.address location.city homeLocation.city'
      )
      .lean();

    const areas = new Set<string>();
    areas.add('BN Reddy Nagar');
    for (const profile of profiles) {
      const locationArea = (profile as any)?.location?.addressDetails?.area;
      const homeArea = (profile as any)?.homeLocation?.addressDetails?.area;
      const locationAddress = (profile as any)?.location?.address;
      const homeAddress = (profile as any)?.homeLocation?.address;

      if (locationArea) areas.add(String(locationArea).trim());
      if (homeArea) areas.add(String(homeArea).trim());
      if (locationAddress) {
        const parsed = ProfileService.extractHyderabadAreaFromAddress(locationAddress);
        if (parsed) areas.add(parsed);
      }
      if (homeAddress) {
        const parsed = ProfileService.extractHyderabadAreaFromAddress(homeAddress);
        if (parsed) areas.add(parsed);
      }

      for (const saved of (profile as any)?.savedAddresses || []) {
        const savedArea = saved?.addressDetails?.area;
        const savedCity = saved?.addressDetails?.city;
        const savedAddress = saved?.address;

        if (savedArea) areas.add(String(savedArea).trim());
        if (savedCity && /^hyderabad$/i.test(String(savedCity).trim())) {
          const parsed = ProfileService.extractHyderabadAreaFromAddress(savedAddress);
          if (parsed) areas.add(parsed);
        }
        if (!savedArea && savedAddress) {
          const parsed = ProfileService.extractHyderabadAreaFromAddress(savedAddress);
          if (parsed) areas.add(parsed);
        }
      }
    }

    return Array.from(areas).filter(Boolean).sort((a, b) => a.localeCompare(b));
  }

  private static extractHyderabadAreaFromAddress(address?: string, city: string = 'Hyderabad'): string | null {
    if (!address) return null;
    const parts = address
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return null;

    const cityLower = city.trim().toLowerCase();
    const hyderabadIdx = parts.findIndex(
      (part) => part.toLowerCase() === cityLower || part.toLowerCase().includes(cityLower),
    );

    if (hyderabadIdx > 0) {
      for (let i = hyderabadIdx - 1; i >= 0; i -= 1) {
        const candidate = parts[i];
        if (candidate && !candidate.toLowerCase().includes(cityLower)) {
          return candidate;
        }
      }
    }

    const firstNonCity = parts.find((part) => !part.toLowerCase().includes(cityLower));
    return firstNonCity || parts[0] || null;
  }

  /**
   * Aggregate role counts directly from profiles collection.
   */
  static async getRoleCountsForAdmin(): Promise<{
    customers: number;
    helpers: number;
    totalProfiles: number;
  }> {
    this.checkConnection();

    const baseFilter = {
      'dataPrivacy.accountDeleted': { $ne: true },
    };

    const [helpers, totalProfiles] = await Promise.all([
      Profile.countDocuments({
        ...baseFilter,
        roles: { $in: ['tasker', 'both', 'helper'] },
      }),
      Profile.countDocuments(baseFilter),
    ]);
    // Make role buckets mutually exclusive so customers + helpers matches total users.
    // "both" users are counted under helpers.
    const customers = Math.max(0, totalProfiles - helpers);

    return {
      customers,
      helpers,
      totalProfiles,
    };
  }

  /**
   * Find users whose roles field is empty/missing (never completed role selection).
   * Returns a preview list. Set dryRun=false to actually delete them.
   *
   * Deletion cascades Task/Payment data → MongoDB profile. The **Firebase Auth
   * user is kept by default** (`deleteFirebaseUsers=false`): deleting it rotates
   * the user's UID on next login, which orphans downstream records keyed on the
   * old UID (e.g. Seller.userId). Pass `deleteFirebaseUsers=true` only for a
   * deliberate, full account purge.
   */
  static async cleanupUsersWithoutRoles(
    dryRun = true,
    deleteFirebaseUsers = false,
  ): Promise<{
    dryRun: boolean;
    count: number;
    users: Array<{ uid: string; name: string; email: string; createdAt: any }>;
    deletedCount?: number;
  }> {
    this.checkConnection();

    // Query: roles field is missing, null, or an empty array
    const noRoleQuery = {
      'dataPrivacy.accountDeleted': { $ne: true },
      $or: [
        { roles: { $exists: false } },
        { roles: null },
        { roles: { $size: 0 } },
      ],
    };

    const profiles = await Profile.find(noRoleQuery)
      .select('uid name email createdAt')
      .lean();

    const users = profiles.map((p: any) => ({
      uid: p.uid,
      name: p.name || '',
      email: p.email || '',
      createdAt: p.createdAt,
    }));

    if (dryRun) {
      logger.info(`[cleanupUsersWithoutRoles] DRY RUN — ${users.length} users with no role found`, {
        sample: users.slice(0, 5),
      });
      return { dryRun: true, count: users.length, users };
    }

    // Perform actual deletion with full cascade
    let deletedCount = 0;
    const env = validateEnv();

    for (const user of users) {
      try {
        // 1. Cascade delete in Task Service
        if (env.TASK_SERVICE_URL && env.SERVICE_AUTH_TOKEN) {
          try {
            const profile = await Profile.findOne({ uid: user.uid }).select('_id').lean();
            const profileId = (profile as any)?._id?.toString();
            const headers: Record<string, string> = {
              'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
              'X-Service-Name': 'user-service',
              'X-User-Id': user.uid,
            };
            if (profileId) headers['X-Profile-Id'] = profileId;

            await axios.delete(`${env.TASK_SERVICE_URL}/api/v1/cascade-delete/user/${user.uid}`, {
              headers,
              timeout: 15000,
            });
          } catch (err: any) {
            // Non-fatal — log and continue
            logger.warn(`[cleanup] Task Service cascade failed for ${user.uid}:`, err.message);
          }
        }

        // 1.5 Cascade delete in Payment Service
        if (env.PAYMENT_SERVICE_URL && env.SERVICE_AUTH_TOKEN) {
          try {
            const headers: Record<string, string> = {
              'X-Service-Auth': env.SERVICE_AUTH_TOKEN,
              'X-Service-Name': 'user-service',
              'X-User-Id': user.uid,
            };

            await axios.delete(`${env.PAYMENT_SERVICE_URL}/api/v1/cascade-delete/user/${user.uid}`, {
              headers,
              timeout: 15000,
            });
          } catch (err: any) {
            logger.warn(`[cleanup] Payment Service cascade failed for ${user.uid}:`, err.message);
          }
        }

        // 2. Delete MongoDB profile
        const del = await Profile.deleteOne({ uid: user.uid });

        // 3. Delete Firebase account — OFF by default (keeps the UID stable so a
        //    re-login recreates the profile with the same UID instead of a new one).
        if (deleteFirebaseUsers) {
          try {
            await auth.deleteUser(user.uid);
          } catch (fbErr: any) {
            if (fbErr.code !== 'auth/user-not-found') {
              logger.warn(`[cleanup] Firebase delete failed for ${user.uid}:`, fbErr.message);
            }
          }
        }

        if (del.deletedCount > 0) {
          deletedCount++;
          logger.info(`[cleanup] Deleted no-role user: ${user.uid} (${user.email})`);
        }
      } catch (err: any) {
        logger.error(`[cleanup] Failed to delete user ${user.uid}:`, err.message);
      }
    }

    logger.info(`[cleanupUsersWithoutRoles] DONE — deleted ${deletedCount} of ${users.length} no-role users`);

    return { dryRun: false, count: users.length, users, deletedCount };
  }

  /**
   * Get user for admin (full profile data)
   */
  static async getUserForAdmin(userId: string): Promise<any> {
    this.checkConnection();

    const trimmedUserId = String(userId || '').trim();
    if (!trimmedUserId) {
      throw new BadRequestError('User ID is required');
    }

    // Task service often stores Mongo profile _id; list UI uses Firebase uid. Support both.
    const looksLikeObjectIdHex = /^[0-9a-fA-F]{24}$/.test(trimmedUserId);
    let profile: any = null;
    if (looksLikeObjectIdHex) {
      profile = await Profile.findById(trimmedUserId).lean();
    }
    if (!profile) {
      profile = await Profile.findOne({ uid: trimmedUserId }).lean();
    }

    if (!profile) {
      throw new NotFoundError('User not found');
    }

    // Try to enrich with real-time stats from task/review services.
    let realTimeStats: {
      totalTasks?: number;
      completedTasks?: number;
      postedTasks?: number;
      totalReviews?: number;
      avgRating?: number;
    } = {};
    try {
      realTimeStats = await statsService.calculateAllStats(
        profile._id.toString(),
        profile.uid
      );
    } catch (error: any) {
      logger.warn('Failed to fetch real-time stats for getUserForAdmin', {
        userId,
        error: error.message,
      });
    }

    let latestAadhaarKycSession: Record<string, unknown> | null = null;
    try {
      const KycSession = getKycSessionModel();
      const session = await KycSession.findOne({
        userId: profile.uid,
        sessionType: { $regex: '^aadhaar', $options: 'i' },
      })
        .sort({ updatedAt: -1, createdAt: -1, _id: -1 })
        .lean<IKycSession | null>();

      latestAadhaarKycSession = serializeKycSession(session);
    } catch (error: any) {
      logger.warn('Failed to fetch Aadhaar KYC session for admin user details', {
        userId,
        uid: profile.uid,
        error: error.message,
      });
    }

    // Return full profile data with admin-friendly format
    // Spread profile first, then override with admin-specific fields
    const result: any = {
      ...profile,
    };
    
    // Add admin-friendly fields (these override the spread values)
    result.userId = profile.uid;
    const normalizedRoles = normalizeRoles(profile.roles);
    result.role = derivePrimaryRole(normalizedRoles);
    result.roles = normalizedRoles;
    result.status = profile.status || (profile.isActive ? 'active' : 'inactive');
    if (!result.email) result.email = '';
    if (!result.phone) result.phone = '';

    // Prefer real-time values when available.
    result.totalTasks = Number(realTimeStats.totalTasks ?? profile.totalTasks ?? 0);
    result.completedTasks = Number(realTimeStats.completedTasks ?? profile.completedTasks ?? 0);
    result.postedTasks = Number(realTimeStats.postedTasks ?? profile.postedTasks ?? 0);
    result.totalReviews = Number(realTimeStats.totalReviews ?? profile.totalReviews ?? 0);
    const liveRating = realTimeStats.avgRating;
    result.rating = Number(
      typeof liveRating === 'number' && liveRating > 0
        ? Math.round(liveRating * 10) / 10
        : profile.rating ?? 0
    );
    result.aadhaarKyc = latestAadhaarKycSession;
    await notifyOpsForAadhaarKycState(profile, latestAadhaarKycSession);
    
    return result;
  }

  /**
   * Update user for admin
   */
  static async updateUserForAdmin(
    userId: string,
    updates: any,
    _adminUserId?: string
  ): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOne({ uid: userId });

    if (!profile) {
      throw new NotFoundError('User not found');
    }

    if (updates.isPaymentTester !== undefined && typeof updates.isPaymentTester !== 'boolean') {
      throw new BadRequestError('isPaymentTester must be a boolean');
    }

    // Update allowed fields
    const allowedFields = [
      'name',
      'email',
      'phone',
      'roles',
      'userType',
      'isActive',
      'isVerified',
      'isPaymentTester',
      'status',
      'partnerProfile',
    ];

    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        if (field === 'partnerProfile') {
          const incomingPartnerProfile = updates.partnerProfile;
          if (incomingPartnerProfile && typeof incomingPartnerProfile === 'object') {
              // Sanitize incoming partnerProfile: remove keys with undefined values
              const sanitized: any = {};
              for (const k of Object.keys(incomingPartnerProfile)) {
                const v = (incomingPartnerProfile as any)[k];
                if (v !== undefined) sanitized[k] = v;
              }

              // Avoid setting partnerProfile.vehicle to undefined which causes CastError
              if (sanitized.vehicle === undefined) {
                // do nothing (omitted)
              }

              profile.partnerProfile = {
                ...(profile.partnerProfile || {}),
                ...sanitized,
              };
            if (incomingPartnerProfile.status === 'approved') {
              // Automatically enroll partner in supply programs upon approval
              if (!profile.supplyPrograms) {
                profile.supplyPrograms = ['marketplace', 'book_now'] as any;
              } else {
                const current = [...(profile.supplyPrograms as string[])];
                if (!current.includes('marketplace')) {
                  current.push('marketplace');
                }
                if (!current.includes('book_now')) {
                  current.push('book_now');
                }
                profile.supplyPrograms = current as any;
              }
            }
          }
        } else {
          (profile as any)[field] = updates[field];
        }
      }
    }

    try {
      await profile.save();
    } catch (err: any) {
      // Sometimes legacy documents contain enum values that don't match the
      // current schema (e.g. `ac-repair`). In such cases allow the admin
      // update to proceed by falling back to saving without running full
      // mongoose validators. Log a warning for visibility.
      if (err && err.name === 'ValidationError') {
        logger.warn('Validation failed while saving profile for admin update; falling back to save without validation', {
          uid: profile.uid,
          error: err.message,
        });
        // Force save without validation to allow admin actions (approve/reject)
        await profile.save({ validateBeforeSave: false });
      } else {
        throw err;
      }
    }

    return this.getUserForAdmin(userId);
  }

  /**
   * Ban user
   */
  static async banUser(userId: string, reason: string, adminUserId?: string): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOne({ uid: userId });

    if (!profile) {
      throw new NotFoundError('User not found');
    }

    profile.status = 'banned';
    profile.isActive = false;
    profile.bannedAt = new Date();
    profile.banReason = reason;
    profile.bannedBy = adminUserId || undefined;

    await profile.save();

    logger.info(`User banned: ${userId} by admin: ${adminUserId || 'system'}`);

    return this.getUserForAdmin(userId);
  }

  /**
   * Unban user
   */
  static async unbanUser(userId: string, adminUserId?: string): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOne({ uid: userId });

    if (!profile) {
      throw new NotFoundError('User not found');
    }

    profile.status = 'active';
    profile.isActive = true;
    profile.bannedAt = null;
    profile.banReason = undefined;
    profile.bannedBy = undefined;

    await profile.save();

    logger.info(`User unbanned: ${userId} by admin: ${adminUserId || 'system'}`);

    return this.getUserForAdmin(userId);
  }

  /**
   * Suspend user
   */
  static async suspendUser(userId: string, reason: string, adminUserId?: string): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOne({ uid: userId });

    if (!profile) {
      throw new NotFoundError('User not found');
    }

    profile.status = 'suspended';
    profile.isActive = false;
    profile.suspendedAt = new Date();
    profile.suspendReason = reason;
    profile.suspendedBy = adminUserId || undefined;

    await profile.save();

    logger.info(`User suspended: ${userId} by admin: ${adminUserId || 'system'}`);

    return this.getUserForAdmin(userId);
  }

  /**
   * Unsuspend user
   */
  static async unsuspendUser(userId: string, adminUserId?: string): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOne({ uid: userId });

    if (!profile) {
      throw new NotFoundError('User not found');
    }

    profile.status = 'active';
    profile.isActive = true;
    profile.suspendedAt = null;
    profile.suspendReason = undefined;
    profile.suspendedBy = undefined;

    await profile.save();

    logger.info(`User unsuspended: ${userId} by admin: ${adminUserId || 'system'}`);

    return this.getUserForAdmin(userId);
  }

  /**
   * Update profile statistics from task-service
   * Called via internal service-to-service API
   */
  static async updateStatsFromTaskService(
    profileId: string,
    stats: {
      totalTasks?: number;
      completedTasks?: number;
      postedTasks?: number;
      totalReviews?: number;
      rating?: number;
    }
  ): Promise<void> {
    await Profile.findByIdAndUpdate(profileId, {
      $set: stats,
    });
    
    logger.debug(`✅ Updated profile ${profileId} with stats from task-service`);
  }

  /**
   * Update user's selected categories for alerts
   */
  static async updateCategoryAlerts(uid: string, categories: Array<{ slug: string; name: string }>): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOneAndUpdate(
      { uid },
      {
        $set: {
          'savedCategories.categories': categories,
          'savedCategories.updatedAt': new Date()
        }
      },
      { new: true }
    );

    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }

    logger.info('ProfileService.updateCategoryAlerts: Categories updated', {
      uid,
      categoryCount: categories.length
    });

    return profile;
  }

  static formatBookNowCartResponse(profile: any) {
    return {
      items: profile?.bookNowCart?.items || [],
    };
  }

  static normalizeBookNowCartItem(raw: any) {
    const catalogId = String(raw?.catalogId || '').trim();
    const packageId = String(raw?.packageId || '').trim();
    const name = String(raw?.name || '').trim();
    const postTitleTemplate = String(raw?.postTitleTemplate || '').trim();
    const taskDescription = String(raw?.taskDescription || '').trim();
    const price = Number(raw?.price);
    const quantity = Math.max(1, Math.floor(Number(raw?.quantity) || 1));
    const memberCountRaw = Number(raw?.memberCount);
    const memberCount =
      catalogId === 'daily-labour' && raw?.memberCount != null
        ? memberCountRaw
        : undefined;
    const rawPackageConfig = raw?.packageConfig;
    const packageConfig =
      rawPackageConfig && typeof rawPackageConfig === 'object'
        ? {
            visitCount: Number(rawPackageConfig.visitCount),
            validityDays: Number(rawPackageConfig.validityDays),
            cancellationPolicyText: String(rawPackageConfig.cancellationPolicyText || '').trim(),
          }
        : undefined;

    if (!catalogId || !packageId || !name || !postTitleTemplate || !taskDescription) {
      throw new Error('Invalid cart item payload');
    }
    if (!Number.isFinite(price) || price < 0) {
      throw new Error('Invalid cart item price');
    }
    if (
      memberCount != null &&
      (!Number.isInteger(memberCount) || memberCount < 1 || memberCount > 10)
    ) {
      throw new Error('Invalid Daily Labour member count');
    }
    if (
      packageConfig &&
      (!Number.isInteger(packageConfig.visitCount) ||
        packageConfig.visitCount < 1 ||
        packageConfig.visitCount > 20 ||
        !Number.isInteger(packageConfig.validityDays) ||
        packageConfig.validityDays < 1 ||
        packageConfig.validityDays > 365 ||
        packageConfig.cancellationPolicyText.length > 1000)
    ) {
      throw new Error('Invalid package configuration');
    }

    return {
      catalogId,
      packageId,
      name,
      price,
      postTitleTemplate,
      taskDescription,
      quantity,
      ...(memberCount != null ? { memberCount } : {}),
      ...(packageConfig ? { packageConfig } : {}),
    };
  }

  static async getBookNowCart(uid: string): Promise<any> {
    this.checkConnection();
    const profile = await Profile.findOne({ uid }).lean();
    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }
    return this.formatBookNowCartResponse(profile);
  }

  static async addBookNowCartItem(uid: string, rawItem: any): Promise<any> {
    this.checkConnection();
    const item = this.normalizeBookNowCartItem(rawItem);
    const profile = await Profile.findOne({ uid });
    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }

    const items = [...(profile.bookNowCart?.items || [])];
    const existingIndex = items.findIndex(
      (line) => line.catalogId === item.catalogId && line.packageId === item.packageId,
    );

    if (existingIndex >= 0) {
      const isMultiVisitPackage =
        Number(item.packageConfig?.visitCount || 1) > 1 ||
        Number(items[existingIndex]?.packageConfig?.visitCount || 1) > 1;
      items[existingIndex] = {
        ...items[existingIndex],
        ...item,
        quantity: isMultiVisitPackage ? 1 : items[existingIndex].quantity + 1,
      };
    } else {
      items.push({ ...item, quantity: 1 });
    }

    profile.bookNowCart = {
      items,
      updatedAt: new Date(),
    };
    await profile.save();

    logger.info('ProfileService.addBookNowCartItem: Item added', {
      uid,
      catalogId: item.catalogId,
      packageId: item.packageId,
      itemCount: items.length,
    });

    return this.formatBookNowCartResponse(profile);
  }

  static async removeBookNowCartItem(
    uid: string,
    catalogId: string,
    packageId: string,
  ): Promise<any> {
    this.checkConnection();
    const normalizedCatalogId = String(catalogId || '').trim();
    const normalizedPackageId = String(packageId || '').trim();
    if (!normalizedCatalogId || !normalizedPackageId) {
      throw new Error('catalogId and packageId are required');
    }

    const profile = await Profile.findOne({ uid });
    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }

    const items = (profile.bookNowCart?.items || []).filter(
      (line) =>
        !(
          line.catalogId === normalizedCatalogId &&
          line.packageId === normalizedPackageId
        ),
    );

    profile.bookNowCart = {
      items,
      updatedAt: new Date(),
    };
    await profile.save();

    logger.info('ProfileService.removeBookNowCartItem: Item removed', {
      uid,
      catalogId: normalizedCatalogId,
      packageId: normalizedPackageId,
      itemCount: items.length,
    });

    return this.formatBookNowCartResponse(profile);
  }

  static async updateBookNowCartItemQuantity(
    uid: string,
    catalogId: string,
    packageId: string,
    quantity: number,
    memberCount?: number,
  ): Promise<any> {
    this.checkConnection();
    const normalizedCatalogId = String(catalogId || '').trim();
    const normalizedPackageId = String(packageId || '').trim();
    const normalizedQuantity = Math.floor(Number(quantity));

    if (!normalizedCatalogId || !normalizedPackageId) {
      throw new Error('catalogId and packageId are required');
    }
    if (!Number.isFinite(normalizedQuantity)) {
      throw new Error('quantity must be a number');
    }
    const normalizedMemberCount =
      normalizedCatalogId === 'daily-labour' && memberCount != null
        ? Number(memberCount)
        : undefined;
    if (
      normalizedMemberCount != null &&
      (!Number.isInteger(normalizedMemberCount) ||
        normalizedMemberCount < 1 ||
        normalizedMemberCount > 10)
    ) {
      throw new Error('memberCount must be between 1 and 10');
    }

    if (normalizedQuantity <= 0) {
      return this.removeBookNowCartItem(uid, normalizedCatalogId, normalizedPackageId);
    }

    const profile = await Profile.findOne({ uid });
    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }

    const items = [...(profile.bookNowCart?.items || [])];
    const existingIndex = items.findIndex(
      (line) =>
        line.catalogId === normalizedCatalogId &&
        line.packageId === normalizedPackageId,
    );

    if (existingIndex < 0) {
      throw new Error('Cart item not found');
    }

    items[existingIndex] = {
      ...items[existingIndex],
      quantity: normalizedQuantity,
      ...(normalizedMemberCount != null
        ? { memberCount: normalizedMemberCount }
        : {}),
    };

    profile.bookNowCart = {
      items,
      updatedAt: new Date(),
    };
    await profile.save();

    logger.info('ProfileService.updateBookNowCartItemQuantity: Quantity updated', {
      uid,
      catalogId: normalizedCatalogId,
      packageId: normalizedPackageId,
      quantity: normalizedQuantity,
      ...(normalizedMemberCount != null
        ? { memberCount: normalizedMemberCount }
        : {}),
    });

    return this.formatBookNowCartResponse(profile);
  }

  static async clearBookNowCart(uid: string): Promise<any> {
    this.checkConnection();
    const profile = await Profile.findOneAndUpdate(
      { uid },
      {
        $set: {
          'bookNowCart.items': [],
          'bookNowCart.updatedAt': new Date(),
        },
      },
      { new: true },
    );

    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }

    logger.info('ProfileService.clearBookNowCart: Cart cleared', { uid });

    return this.formatBookNowCartResponse(profile);
  }

  /**
   * Poster helper availability — same steps as check-taskers-from-my-profile.js:
   * Profile.findOne({ uid: firebaseUid }) → normalize city → count taskers in city.
   */
  static async getTaskerAvailabilityForFirebaseUid(
    firebaseUid: string,
    limit = 1,
  ): Promise<{
    checkPerformed: boolean;
    resolvedCity: string | null;
    count: number;
    hasHelpers: boolean;
    helpers: Awaited<ReturnType<typeof ProfileService.getNearbyHelpers>>;
  }> {
    this.checkConnection();

    const uid = String(firebaseUid || '').trim();
    if (!uid) {
      return {
        checkPerformed: false,
        resolvedCity: null,
        count: 0,
        hasHelpers: false,
        helpers: [],
      };
    }

    const profile = await Profile.findOne({ uid }).select('location').lean();
    if (!profile) {
      logger.warn('getTaskerAvailabilityForFirebaseUid: no profile for uid', { uid });
      return {
        checkPerformed: false,
        resolvedCity: null,
        count: 0,
        hasHelpers: false,
        helpers: [],
      };
    }

    const { city } = normalizeProfileLocationParts(
      profile.location as Parameters<typeof normalizeProfileLocationParts>[0],
    );

    if (!city) {
      logger.info('getTaskerAvailabilityForFirebaseUid: could not resolve city', { uid });
      return {
        checkPerformed: false,
        resolvedCity: null,
        count: 0,
        hasHelpers: false,
        helpers: [],
      };
    }

    const helpers = await this.getNearbyHelpers({
      city,
      limit,
      excludeUid: uid,
    });

    return {
      checkPerformed: true,
      resolvedCity: city,
      count: helpers.length,
      hasHelpers: helpers.length > 0,
      helpers,
    };
  }

  /**
   * Book Now + poster helper availability (city tasker count, same rules as nearby-helpers).
   *
   * Order:
   * 1) Profile city for authenticated customer (Firebase uid)
   * 2) Profile coordinates geospatial search (when city text is missing/wrong)
   * 3) Normalized request city / pin (poster ?city= fallback)
   * 4) Request coordinates geospatial search (booking payload)
   * 5) Normalized city-only search
   */
  static async resolveBookNowHelperAvailability(params: {
    firebaseUid?: string;
    city?: string;
    pinCode?: string;
    lat?: number;
    lng?: number;
    requiredCategory?: string;
    limit?: number;
  }): Promise<{
    checkPerformed: boolean;
    resolvedCity: string | null;
    count: number;
    hasHelpers: boolean;
    helpers: Awaited<ReturnType<typeof ProfileService.getNearbyHelpers>>;
  }> {
    const limit = Math.min(50, Math.max(1, Number(params.limit) || 1));
    const uid = String(params.firebaseUid || '').trim();
    const queryCity =
      normalizeProfileLocationParts({
        city: params.city,
        pinCode: params.pinCode,
        address: params.city,
      }).city || String(params.city || '').trim();

    const requestLat = typeof params.lat === 'number' ? params.lat : Number(params.lat);
    const requestLng = typeof params.lng === 'number' ? params.lng : Number(params.lng);
    if (Number.isFinite(requestLat) && Number.isFinite(requestLng)) {
      const geoHelpers = await this.getNearbyHelpers({
        lat: requestLat,
        lng: requestLng,
        requiredCategory: params.requiredCategory,
        limit,
        excludeUid: uid || undefined,
      });
      return {
        checkPerformed: true,
        resolvedCity: queryCity || null,
        count: geoHelpers.length,
        hasHelpers: geoHelpers.length > 0,
        helpers: geoHelpers,
      };
    }

    // An explicitly selected location must override the saved profile city.
    // Otherwise a customer who moved areas is checked against stale profile data.
    if (queryCity) {
      const cityHelpers = await this.getNearbyHelpers({
        city: queryCity,
        requiredCategory: params.requiredCategory,
        limit,
        excludeUid: uid || undefined,
      });
      return {
        checkPerformed: true,
        resolvedCity: queryCity,
        count: cityHelpers.length,
        hasHelpers: cityHelpers.length > 0,
        helpers: cityHelpers,
      };
    }

    if (uid) {
      const profileResult = await this.getTaskerAvailabilityForFirebaseUid(uid, limit);
      if (profileResult.checkPerformed && profileResult.hasHelpers) {
        return profileResult;
      }

      const profile = await Profile.findOne({ uid }).select('location').lean();
      const coords = (profile?.location as { coordinates?: unknown } | undefined)?.coordinates;
      if (Array.isArray(coords) && coords.length >= 2) {
        const lng = Number(coords[0]);
        const lat = Number(coords[1]);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          const geoHelpers = await this.getNearbyHelpers({
            lat,
            lng,
            requiredCategory: params.requiredCategory,
            limit,
            excludeUid: uid,
          });
          if (geoHelpers.length > 0) {
            return {
              checkPerformed: true,
              resolvedCity: queryCity || profileResult.resolvedCity,
              count: geoHelpers.length,
              hasHelpers: true,
              helpers: geoHelpers,
            };
          }
        }
      }

      if (profileResult.checkPerformed) {
        return profileResult;
      }

    }

    if (queryCity) {
      const cityHelpers = await this.getNearbyHelpers({
        city: queryCity,
        requiredCategory: params.requiredCategory,
        limit,
      });
      return {
        checkPerformed: true,
        resolvedCity: queryCity,
        count: cityHelpers.length,
        hasHelpers: cityHelpers.length > 0,
        helpers: cityHelpers,
      };
    }

    return {
      checkPerformed: false,
      resolvedCity: null,
      count: 0,
      hasHelpers: false,
      helpers: [],
    };
  }

  /**
   * Shared poster helper availability — mirrors GET nearby-helpers.
   */
  static async resolvePosterHelperAvailability(params: {
    firebaseUid?: string;
    city?: string;
    lat?: number;
    lng?: number;
    requiredCategory?: string;
    limit?: number;
  }): Promise<{
    checkPerformed: boolean;
    resolvedCity: string | null;
    count: number;
    hasHelpers: boolean;
    helpers: Awaited<ReturnType<typeof ProfileService.getNearbyHelpers>>;
  }> {
    return this.resolveBookNowHelperAvailability({
      firebaseUid: params.firebaseUid,
      city: params.city,
      lat: params.lat,
      lng: params.lng,
      requiredCategory: params.requiredCategory,
      limit: params.limit,
    });
  }

  /**
   * Check if any helpers (taskers) exist near the given location.
   *
   * Strategy (in order):
   *  1. Geospatial $near — finds taskers within radiusKm of the customer's
   *     coordinates. Most reliable since 115/135 taskers have coordinates
   *     but no city field.
   *  2. City-name text match — fallback when no coordinates available.
   *     Matches against addressDetails.city, location.city, location.address.
   */
  static async getNearbyHelpers(params: {
    city?: string;
    lat?: number;
    lng?: number;
    radiusKm?: number;
    limit?: number;
    excludeUid?: string;
    requiredCategory?: string;
  }): Promise<Array<{
    _id: string;
    uid: string;
    name: string;
    photoURL: string | null;
    rating: number;
    totalReviews: number;
    skills: any;
    location: { city?: string; state?: string; area?: string } | null;
    isAadhaarVerified: boolean;
    verificationBadge?: string;
  }>> {
    this.checkConnection();

    const limit = Math.min(50, Math.max(1, Number(params.limit) || 20));
    const radiusKm = Math.min(200, Math.max(1, Number(params.radiusKm) || 50));
    const customerCity = params.city?.trim() || '';
    const excludeUid = params.excludeUid?.trim();
    const requiredCategory = String(params.requiredCategory || '').trim().toLowerCase();
    const queryLimit = requiredCategory ? 50 : limit;

    logger.info('getNearbyHelpers: called', {
      city: customerCity,
      lat: params.lat,
      lng: params.lng,
      radiusKm,
      limit,
      excludeUid: excludeUid || null,
      requiredCategory: requiredCategory || null,
    });

    const baseFilter: Record<string, unknown> = {
      roles: { $in: ['tasker', 'both', 'helper'] },
      isActive: true,
      'dataPrivacy.accountDeleted': { $ne: true },
      ...(excludeUid ? { uid: { $ne: excludeUid } } : {}),
    };

    const projection = {
      _id: 1, uid: 1, name: 1, photoURL: 1, rating: 1,
      totalReviews: 1, skills: 1, location: 1,
      'partnerProfile.categories': 1,
      isAadhaarVerified: 1, verificationBadge: 1,
    };

    let profiles: any[] = [];

    const hasCoords =
      typeof params.lat === 'number' && Number.isFinite(params.lat) &&
      typeof params.lng === 'number' && Number.isFinite(params.lng);

    // ── Strategy 1: Geospatial — only when no city (poster availability uses city-only) ──
    if (hasCoords && !customerCity) {
      try {
        profiles = await Profile.find(
          {
            ...baseFilter,
            'location.coordinates': {
              $near: {
                $geometry: { type: 'Point', coordinates: [params.lng!, params.lat!] },
                $maxDistance: radiusKm * 1000,
              },
            },
          },
          projection,
        ).limit(queryLimit).lean();

        logger.info('getNearbyHelpers: geospatial result', {
          lat: params.lat, lng: params.lng, radiusKm, matchedCount: profiles.length,
        });
      } catch (geoErr: any) {
        logger.warn('getNearbyHelpers: geospatial failed, falling back to city match', {
          error: geoErr?.message,
        });
        profiles = [];
      }
    }

    // ── Strategy 2: City-name text match (fallback) ─────────────────────────
    if (profiles.length === 0 && customerCity) {
      const cityRe = new RegExp(`^${escapeRegExp(customerCity)}$`, 'i');
      const cityContainsRe = new RegExp(escapeRegExp(customerCity), 'i');

      profiles = await Profile.find(
        {
          ...baseFilter,
          $or: [
            { 'location.addressDetails.city': cityRe },
            { 'location.city': cityRe },
            { 'location.address': cityContainsRe },
          ],
        },
        projection,
      ).limit(queryLimit).lean();

      logger.info('getNearbyHelpers: city-match result', {
        customerCity, matchedCount: profiles.length,
      });
    }

    logger.info('getNearbyHelpers: final result', {
      customerCity, hasCoords, matchedCount: profiles.length,
    });

    const matchingProfiles = requiredCategory
      ? profiles.filter((profile: any) => {
          const categories = Array.isArray(profile?.partnerProfile?.categories)
            ? profile.partnerProfile.categories
            : [];
          const normalized = categories.map((category: unknown) =>
            String(category || '')
              .trim()
              .toLowerCase()
              .replace(/[_\s]+/g, '-'),
          );
          if (requiredCategory === 'home-cleaning') {
            return normalized.some((category: string) =>
              [
                'home-cleaning',
                'house-cleaning',
                'cleaning',
                'full-house',
                'home-services',
                'handyman',
              ].includes(category),
            );
          }
          return normalized.includes(requiredCategory);
        })
      : profiles;

    return matchingProfiles.slice(0, limit).map((p: any) => ({
      _id: String(p._id),
      uid: p.uid,
      name: p.name || 'Helper',
      photoURL: p.photoURL || null,
      rating: typeof p.rating === 'number' ? Math.round(p.rating * 10) / 10 : 0,
      totalReviews: typeof p.totalReviews === 'number' ? p.totalReviews : 0,
      skills: p.skills || null,
      location: p.location ? {
        city: p.location.addressDetails?.city || undefined,
        state: p.location.addressDetails?.state || undefined,
        area: p.location.addressDetails?.area || undefined,
      } : null,
      isAadhaarVerified: Boolean(p.isAadhaarVerified),
      verificationBadge: p.verificationBadge || 'none',
    }));
  }

  /**
   * Update user's selected keywords for alerts
   */
  static async updateKeywordAlerts(uid: string, keywords: string[]): Promise<any> {
    this.checkConnection();

    const profile = await Profile.findOneAndUpdate(
      { uid },
      {
        $set: {
          'savedKeywords.keywords': keywords,
          'savedKeywords.updatedAt': new Date()
        }
      },
      { new: true }
    );

    if (!profile) {
      throw new Error(`Profile not found for UID: ${uid}`);
    }

    logger.info('ProfileService.updateKeywordAlerts: Keywords updated', {
      uid,
      keywordCount: keywords.length
    });

    return profile;
  }

  /**
   * Link a Seller record to its user Profile: add the `seller` role (merge, never
   * replace) and set `sellerProfile.sellerId`. Resolves the profile by `uid`, or
   * by verified `phone` when the UID has rotated. Never creates a profile.
   *
   * Called by the QC/seller backend's `linkSellerToUser` (live registration +
   * one-time backfill).
   */
  static async linkSellerToProfile(params: {
    uid?: string;
    phone?: string;
    sellerId: string;
    /** Resolve + report what WOULD change, without writing. */
    preview?: boolean;
  }): Promise<{
    found: boolean;
    profileUid?: string;
    matchedBy?: 'uid' | 'phone';
    sellerRoleAdded?: boolean;
    linkSet?: boolean;
    conflict?: boolean;
    existingSellerId?: string;
    preview?: boolean;
  }> {
    const { uid, phone, sellerId, preview } = params;
    if (!sellerId) throw new BadRequestError('sellerId is required');

    let profile = uid ? await Profile.findOne({ uid }) : null;
    let matchedBy: 'uid' | 'phone' | undefined = profile ? 'uid' : undefined;

    if (!profile && phone) {
      profile = await findActiveProfileByUidOrPhone({ phone });
      if (profile) matchedBy = 'phone';
    }

    if (!profile) {
      logger.warn('linkSellerToProfile: no profile for uid/phone', { uid, hasPhone: !!phone, sellerId });
      return { found: false };
    }

    const existingSellerId = (profile.sellerProfile as { sellerId?: string } | undefined)?.sellerId;
    if (existingSellerId && String(existingSellerId) !== String(sellerId)) {
      logger.error('linkSellerToProfile: profile already linked to a different seller', {
        profileUid: profile.uid,
        existingSellerId,
        incomingSellerId: sellerId,
      });
      return { found: true, profileUid: profile.uid, matchedBy, conflict: true, existingSellerId };
    }

    const roles = Array.isArray(profile.roles)
      ? profile.roles.map((r: unknown) => String(r || '').trim().toLowerCase())
      : [];
    const hadSellerRole = roles.includes('seller');
    const linkSet = String(existingSellerId ?? '') !== String(sellerId);

    if ((!hadSellerRole || linkSet) && !preview) {
      await Profile.updateOne(
        { _id: profile._id },
        {
          $addToSet: { roles: 'seller' },
          $set: { 'sellerProfile.sellerId': String(sellerId), updatedAt: Date.now() },
        },
      );
      logger.info('linkSellerToProfile: linked', {
        profileUid: profile.uid,
        sellerId,
        matchedBy,
        roleAdded: !hadSellerRole,
        linkSet,
      });
    }

    return {
      found: true,
      profileUid: profile.uid,
      matchedBy,
      sellerRoleAdded: !hadSellerRole,
      linkSet,
      ...(preview ? { preview: true } : {}),
    };
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFlexibleTextRegex(value: string, exact = true): RegExp {
  const pattern = value
    .trim()
    .split(/[\s_-]+/)
    .map((part) => escapeRegExp(part))
    .filter(Boolean)
    .join('[\\s_-]+');

  return new RegExp(exact ? `^${pattern}$` : pattern, 'i');
}

function buildCityMatchRegex(city: string, exact = false): RegExp {
  const normalizeLabel = (label: string) =>
    label.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const normalizedCity = normalizeLabel(city);
  const matchingArea = TELANGANA_SERVICE_AREAS.find((area) =>
    [area.city, area.district, ...(area.aliases ?? [])].some(
      (label) => normalizeLabel(label) === normalizedCity,
    ),
  );
  const labels = new Set([
    city.trim(),
    ...(matchingArea
      ? [matchingArea.city, matchingArea.district, ...(matchingArea.aliases ?? [])]
      : []),
  ]);
  const alternatives = [...labels]
    .filter(Boolean)
    .map((label) =>
      label
        .trim()
        .split(/[\s_-]+/)
        .map(escapeRegExp)
        .filter(Boolean)
        .join('[\\s_-]*'),
    );

  return new RegExp(
    exact ? `^(?:${alternatives.join('|')})$` : `\\b(?:${alternatives.join('|')})\\b`,
    'i',
  );
      }
