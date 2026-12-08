import dotenv from 'dotenv';
dotenv.config();

import { connectMongo, disconnectMongo } from '../src/config/database';
import Profile from '../src/models/Profile';
import { Location, RegisteredAddress, SavedAddress } from '../src/types';

type AddressCandidate = {
  type?: 'Point';
  coordinates?: [number, number] | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  country?: string | null;
  addressDetails?: RegisteredAddress['addressDetails'] | null;
};

type RegisteredAddressField = 'customerRegisteredAddress' | 'partnerRegisteredAddress';

const CUSTOMER_ROLES = new Set(['poster', 'requester', 'customer', 'both']);
const PARTNER_ROLES = new Set(['partner']);
const REGISTERED_ADDRESS_PATHS = [
  'type',
  'coordinates.0',
  'coordinates.1',
  'address',
  'city',
  'state',
  'country',
  'addressDetails.doorNo',
  'addressDetails.landmark',
  'addressDetails.area',
  'addressDetails.city',
  'addressDetails.state',
  'addressDetails.pinCode',
  'addressDetails.country',
];

function nonEmpty(value?: string | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function normalizeAddress(candidate: AddressCandidate): RegisteredAddress | null {
  const address: RegisteredAddress = {};
  const coordinates = candidate.coordinates;
  if (
    coordinates &&
    coordinates.length === 2 &&
    coordinates.every(Number.isFinite)
  ) {
    address.type = 'Point';
    address.coordinates = [coordinates[0], coordinates[1]];
  }

  const addressText = nonEmpty(candidate.address);
  if (addressText) address.address = addressText;

  const city = nonEmpty(candidate.city);
  const state = nonEmpty(candidate.state);
  const country = nonEmpty(candidate.country);
  if (city) address.city = city;
  if (state) address.state = state;
  if (country) address.country = country;

  const addressDetails = {
    doorNo: nonEmpty(candidate.addressDetails?.doorNo),
    landmark: nonEmpty(candidate.addressDetails?.landmark),
    area: nonEmpty(candidate.addressDetails?.area),
    city: nonEmpty(candidate.addressDetails?.city),
    state: nonEmpty(candidate.addressDetails?.state),
    pinCode: nonEmpty(candidate.addressDetails?.pinCode),
    country: nonEmpty(candidate.addressDetails?.country),
  };
  const populatedDetails: NonNullable<RegisteredAddress['addressDetails']> = {};
  if (addressDetails.doorNo) populatedDetails.doorNo = addressDetails.doorNo;
  if (addressDetails.landmark) populatedDetails.landmark = addressDetails.landmark;
  if (addressDetails.area) populatedDetails.area = addressDetails.area;
  if (addressDetails.city) populatedDetails.city = addressDetails.city;
  if (addressDetails.state) populatedDetails.state = addressDetails.state;
  if (addressDetails.pinCode) populatedDetails.pinCode = addressDetails.pinCode;
  if (addressDetails.country) populatedDetails.country = addressDetails.country;
  if (Object.keys(populatedDetails).length > 0) {
    address.addressDetails = populatedDetails;
  }

  return Object.keys(address).length > 0 ? address : null;
}

function fromProfileLocation(location?: Location | null): RegisteredAddress | null {
  if (!location) return null;
  return normalizeAddress(location);
}

function fromSavedAddress(savedAddress: SavedAddress): RegisteredAddress | null {
  return normalizeAddress({
    type: savedAddress.coordinates?.length === 2 ? 'Point' : undefined,
    coordinates: savedAddress.coordinates,
    address: savedAddress.address,
    city: savedAddress.city,
    state: savedAddress.state,
    country: savedAddress.country,
    addressDetails: {
      doorNo: savedAddress.addressDetails?.doorNo,
      landmark: savedAddress.addressDetails?.landmark,
      area: savedAddress.addressDetails?.area,
      city: savedAddress.city,
      state: savedAddress.state,
      pinCode: savedAddress.addressDetails?.pinCode,
      country: savedAddress.country,
    },
  });
}

function getFirstSavedAddress(
  savedAddresses: SavedAddress[] | undefined,
): RegisteredAddress | null {
  const orderedAddresses = (savedAddresses || [])
    .map((savedAddress, index) => ({
      savedAddress,
      index,
      createdAt:
        savedAddress.createdAt instanceof Date &&
        Number.isFinite(savedAddress.createdAt.getTime())
          ? savedAddress.createdAt.getTime()
          : Number.POSITIVE_INFINITY,
    }))
    .sort((first, second) => first.createdAt - second.createdAt || first.index - second.index);

  for (const { savedAddress } of orderedAddresses) {
    const address = fromSavedAddress(savedAddress);
    if (address) return address;
  }
  return null;
}

function hasRegisteredAddressData(address?: RegisteredAddress | null): boolean {
  return normalizeAddress(address || {}) !== null;
}

function addressesMatch(
  first?: RegisteredAddress | null,
  second?: RegisteredAddress | null,
): boolean {
  return JSON.stringify(normalizeAddress(first || {})) ===
    JSON.stringify(normalizeAddress(second || {}));
}

function emptyAddressFilter(field: RegisteredAddressField): Record<string, unknown> {
  return {
    $nor: REGISTERED_ADDRESS_PATHS.map((path) => ({
      [`${field}.${path}`]: { $exists: true, $nin: ['', null] },
    })),
  };
}

async function main(): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI is required');
  }

  const applyChanges = process.argv.includes('--apply');
  const customerOnlyMode = process.argv.includes('--customer-only');
  const dualRolePartnerMode = process.argv.includes('--dual-role-partner');
  const partnerRoleMode = process.argv.includes('--partner-role');
  if (
    Number(customerOnlyMode) +
      Number(dualRolePartnerMode) +
      Number(partnerRoleMode) >
    1
  ) {
    throw new Error(
      'Use only one of --customer-only, --dual-role-partner, or --partner-role',
    );
  }
  if (applyChanges && process.argv.includes('--dry-run')) {
    throw new Error('Use either --apply or --dry-run, not both');
  }

  await connectMongo(uri);
  try {
    const cursor = Profile.find({
      roles: {
        $in: Array.from(customerOnlyMode ? CUSTOMER_ROLES : PARTNER_ROLES),
      },
      'dataPrivacy.accountDeleted': { $ne: true },
    })
      .select(
        'roles location savedAddresses customerRegisteredAddress partnerRegisteredAddress',
      )
      .lean()
      .cursor();

    let targetProfiles = 0;
    let profilesWithSourceAddress = 0;
    let profilesToUpdate = 0;
    let fieldsToPopulate = 0;
    let customerAddressesToSwitchToSaved = 0;
    let partnerAddressesToSwitchToSaved = 0;
    let profilesUpdated = 0;

    for await (const profile of cursor) {
      const roles = (profile.roles || []).map((role) => String(role).toLowerCase());
      const hasCustomerRole = roles.some((role) => CUSTOMER_ROLES.has(role));
      const hasPartnerRole = roles.some((role) => PARTNER_ROLES.has(role));
      if (customerOnlyMode && !hasCustomerRole) continue;
      if (!customerOnlyMode && !hasPartnerRole) continue;
      if (!customerOnlyMode && !partnerRoleMode && !hasCustomerRole) continue;
      targetProfiles += 1;

      const locationAddress = fromProfileLocation(profile.location);
      const firstSavedAddress = getFirstSavedAddress(profile.savedAddresses);
      const sourceAddress =
        customerOnlyMode || dualRolePartnerMode || partnerRoleMode
        ? firstSavedAddress || locationAddress
        : locationAddress || firstSavedAddress;
      if (!sourceAddress) continue;
      profilesWithSourceAddress += 1;

      const existingCustomerAddress = normalizeAddress(
        profile.customerRegisteredAddress || {},
      );
      const switchLocationToSaved =
        customerOnlyMode &&
        firstSavedAddress !== null &&
        locationAddress !== null &&
        existingCustomerAddress !== null &&
        addressesMatch(existingCustomerAddress, locationAddress) &&
        !addressesMatch(existingCustomerAddress, sourceAddress);

      const existingPartnerAddress = normalizeAddress(
        profile.partnerRegisteredAddress || {},
      );
      const switchPartnerLocationToSaved =
        (dualRolePartnerMode || partnerRoleMode) &&
        firstSavedAddress !== null &&
        locationAddress !== null &&
        existingPartnerAddress !== null &&
        addressesMatch(existingPartnerAddress, locationAddress) &&
        !addressesMatch(existingPartnerAddress, sourceAddress);

      const fieldsToSet: RegisteredAddressField[] = [];
      if (
        customerOnlyMode &&
        (!existingCustomerAddress || switchLocationToSaved)
      ) {
        fieldsToSet.push('customerRegisteredAddress');
      }
      if (
        (dualRolePartnerMode || partnerRoleMode) &&
        (!existingPartnerAddress || switchPartnerLocationToSaved)
      ) {
        fieldsToSet.push('partnerRegisteredAddress');
      }
      if (!customerOnlyMode && !dualRolePartnerMode && !partnerRoleMode) {
        if (!existingCustomerAddress) fieldsToSet.push('customerRegisteredAddress');
        if (!existingPartnerAddress) fieldsToSet.push('partnerRegisteredAddress');
      }
      if (fieldsToSet.length === 0) continue;

      profilesToUpdate += 1;
      fieldsToPopulate += fieldsToSet.length;
      if (switchLocationToSaved) customerAddressesToSwitchToSaved += 1;
      if (switchPartnerLocationToSaved) partnerAddressesToSwitchToSaved += 1;
      if (!applyChanges) continue;

      const updateConditions = fieldsToSet.map((field) => {
        const existingAddress =
          field === 'customerRegisteredAddress'
            ? profile.customerRegisteredAddress
            : profile.partnerRegisteredAddress;
        if (hasRegisteredAddressData(existingAddress)) {
          return { [field]: existingAddress };
        }
        return emptyAddressFilter(field);
      });
      const result = await Profile.updateOne(
        {
          _id: profile._id,
          $and: updateConditions,
        },
        {
          $set: Object.fromEntries(
            fieldsToSet.map((field) => [field, sourceAddress]),
          ),
        },
      );
      profilesUpdated += result.modifiedCount;
    }

    console.log(`Mode: ${applyChanges ? 'apply' : 'dry run'}`);
    const targetLabel = customerOnlyMode
      ? 'Customer-role'
      : partnerRoleMode
        ? 'Partner-role'
        : dualRolePartnerMode
          ? 'Dual-role partner'
          : 'Both-role';
    console.log(
      `${targetLabel} profiles checked: ${targetProfiles}`,
    );
    console.log(`Profiles with a source address: ${profilesWithSourceAddress}`);
    if (customerOnlyMode) {
      console.log(
        `Customer addresses to switch from location to saved address: ${customerAddressesToSwitchToSaved}`,
      );
    }
    if (dualRolePartnerMode || partnerRoleMode) {
      console.log(
        `Partner addresses to switch from location to saved address: ${partnerAddressesToSwitchToSaved}`,
      );
    }
    console.log(`Profiles to update: ${profilesToUpdate}`);
    console.log(`Registered address fields to populate: ${fieldsToPopulate}`);
    if (applyChanges) {
      console.log(`Profiles updated: ${profilesUpdated}`);
    }
  } finally {
    await disconnectMongo();
  }
}

main().catch((error: unknown) => {
  console.error(
    'Registered address backfill failed:',
    error instanceof Error ? error.message : 'Unknown error',
  );
  process.exitCode = 1;
});
