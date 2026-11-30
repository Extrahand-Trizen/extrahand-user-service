import { BadRequestError, ConflictError, NotFoundError } from '../errors/AppError';
import PartnerCategory, { IPartnerCategory } from '../models/PartnerCategory';

type CatalogSkill = { id: string; label: string };
export type PartnerCategoryInput = {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  emoji?: string;
  popular?: boolean;
  isActive?: boolean;
  skills: CatalogSkill[];
};

const DEFAULT_CATEGORIES: PartnerCategoryInput[] = [
  {
    id: 'cleaning',
    label: 'Cleaning',
    description: 'Home, deep, kitchen & office cleaning',
    icon: 'Broom',
    emoji: '🧹',
    popular: true,
    skills: [
      { id: 'regular_home_cleaning', label: 'Regular Home Cleaning' },
      { id: 'deep_cleaning', label: 'Deep Cleaning' },
      { id: 'kitchen_bathroom_cleaning', label: 'Kitchen & Bathroom Cleaning' },
      { id: 'sofa_carpet_cleaning', label: 'Sofa & Carpet Cleaning' },
      { id: 'office_cleaning', label: 'Office Cleaning' },
    ],
  },
  {
    id: 'electrician',
    label: 'Electrician',
    description: 'Wiring, switches, fans & light installation',
    icon: 'Zap',
    emoji: '⚡',
    popular: true,
    skills: [
      { id: 'fan_installation', label: 'Fan Installation & Repair' },
      { id: 'switch_socket_repair', label: 'Switch & Socket Repair' },
      { id: 'wiring_rewiring', label: 'Wiring & Rewiring' },
      { id: 'light_installation', label: 'Light Installation' },
      { id: 'mcb_fuse_repair', label: 'MCB/Fuse Repair' },
    ],
  },
  {
    id: 'appliance_repair',
    label: 'Appliance Repair',
    description: 'Washing machine, fridge, TV & purifier',
    icon: 'Refrigerator',
    emoji: '🔧',
    popular: true,
    skills: [
      { id: 'washing_machine_repair', label: 'Washing Machine Repair' },
      { id: 'refrigerator_repair', label: 'Refrigerator Repair' },
      { id: 'microwave_repair', label: 'Microwave Repair' },
      { id: 'tv_repair', label: 'TV Repair' },
      { id: 'water_purifier_repair', label: 'Water Purifier Repair' },
    ],
  },
  {
    id: 'ac_service',
    label: 'AC Service',
    description: 'Installation, service, gas filling & repair',
    icon: 'Snowflake',
    emoji: '❄️',
    popular: true,
    skills: [
      { id: 'ac_installation', label: 'AC Installation' },
      { id: 'ac_general_service', label: 'AC General Service' },
      { id: 'gas_filling', label: 'Gas Filling' },
      { id: 'cooling_issue_repair', label: 'Cooling Issue Repair' },
      { id: 'ac_uninstallation', label: 'AC Uninstallation' },
    ],
  },
  {
    id: 'plumbing',
    label: 'Plumbing',
    description: 'Taps, pipes, toilets, basins & motors',
    icon: 'Droplets',
    emoji: '🚰',
    popular: true,
    skills: [
      { id: 'tap_faucet_repair', label: 'Tap & Faucet Repair' },
      { id: 'pipe_leak_repair', label: 'Pipe Leak Repair' },
      { id: 'toilet_flush_repair', label: 'Toilet & Flush Repair' },
      { id: 'wash_basin_installation', label: 'Wash Basin Installation' },
      { id: 'water_tank_motor_installation', label: 'Water Tank & Motor Installation' },
    ],
  },
  {
    id: 'carpentry',
    label: 'Carpentry',
    description: 'Furniture, doors, shelves & modular work',
    icon: 'Wrench',
    emoji: '🪚',
    popular: true,
    skills: [
      { id: 'furniture_repair', label: 'Furniture Repair' },
      { id: 'furniture_assembly', label: 'Furniture Assembly' },
      { id: 'door_window_repair', label: 'Door & Window Repair' },
      { id: 'modular_kitchen_work', label: 'Modular Kitchen Work' },
      { id: 'shelf_installation', label: 'Shelf Installation' },
    ],
  },
  {
    id: 'pest_control',
    label: 'Pest Control',
    description: 'Termite, cockroach, mosquito & rodent control',
    icon: 'Bug',
    emoji: '🐜',
    skills: [
      { id: 'general_pest_control', label: 'General Pest Control' },
      { id: 'termite_treatment', label: 'Termite Treatment' },
      { id: 'cockroach_control', label: 'Cockroach Control' },
      { id: 'mosquito_control', label: 'Mosquito Control' },
      { id: 'rodent_control', label: 'Rodent Control' },
    ],
  },
  {
    id: 'beauty_services',
    label: 'Beauty Services',
    description: 'Hair, makeup, nails & skin care',
    icon: 'Scissors',
    emoji: '💄',
    skills: [
      { id: 'haircut_styling', label: 'Haircut & Styling' },
      { id: 'hair_coloring', label: 'Hair Coloring' },
      { id: 'makeup', label: 'Makeup & Party Makeup' },
      { id: 'manicure_pedicure', label: 'Manicure & Pedicure' },
      { id: 'facials_skin_care', label: 'Facials & Skin Care' },
    ],
  },
  {
    id: 'painting',
    label: 'Painting',
    description: 'Interior, exterior, putty & texture painting',
    icon: 'Paintbrush',
    emoji: '🎨',
    skills: [
      { id: 'interior_painting', label: 'Interior Painting' },
      { id: 'exterior_painting', label: 'Exterior Painting' },
      { id: 'wall_putty', label: 'Wall Putty' },
      { id: 'texture_painting', label: 'Texture Painting' },
      { id: 'waterproof_coating', label: 'Waterproof Coating' },
    ],
  },
  {
    id: 'delivery_logistics',
    label: 'Delivery & Logistics',
    description: 'Pickup, courier, grocery & parcel delivery',
    icon: 'Truck',
    emoji: '🚚',
    skills: [
      { id: 'pickup_drop', label: 'Pickup & Drop' },
      { id: 'courier', label: 'Courier Delivery' },
      { id: 'grocery', label: 'Grocery Delivery' },
      { id: 'parcel', label: 'Parcel Delivery' },
      { id: 'quick_commerce_delivery', label: 'Quick Commerce Delivery' },
    ],
  },
  {
    id: 'driving',
    label: 'Driving',
    description: 'Personal, on-demand & commercial driving',
    icon: 'Car',
    emoji: '🚗',
    skills: [
      { id: 'personal_driver', label: 'Personal Driver' },
      { id: 'driver_on_demand', label: 'Driver On Demand' },
      { id: 'commercial_driver', label: 'Commercial Driver' },
    ],
  },
  {
    id: 'laundry',
    label: 'Laundry',
    description: 'Laundry, ironing and garment care',
    icon: 'Wind',
    emoji: '👕',
    skills: [
      { id: 'wash_by_weight', label: 'Wash by Weight' },
      { id: 'ironing_services', label: 'Ironing Services' },
      { id: 'traditional_wear', label: 'Traditional Wear' },
      { id: 'bedding_and_blankets', label: 'Bedding & Blankets' },
      { id: 'shoe_cleaning', label: 'Shoe Cleaning' },
    ],
  },
  {
    id: 'car_wash',
    label: 'Car Wash',
    description: 'Exterior washing, interior cleaning and sanitization',
    icon: 'Car',
    emoji: '🚗',
    skills: [
      { id: 'basic_car_wash', label: 'Basic Car Wash' },
      { id: 'premium_car_wash', label: 'Premium Car Wash' },
      { id: 'car_interior_deep_cleaning', label: 'Car Interior Deep Cleaning' },
      { id: 'car_sanitization', label: 'Car Sanitization' },
    ],
  },
  {
    id: 'daily-labour',
    label: 'Daily Labour',
    description: 'Construction, moving, site work & manual labour',
    icon: 'Users',
    emoji: '👷',
    skills: [
      { id: 'construction_labour', label: 'Construction Labour' },
      { id: 'loading_unloading', label: 'Loading & Unloading' },
      { id: 'material_handling', label: 'Material Handling' },
      { id: 'site_cleaning', label: 'Site Cleaning' },
      { id: 'digging_earthwork', label: 'Digging & Earthwork' },
      { id: 'shifting_moving', label: 'Shifting & Moving' },
      { id: 'general_manual_labour', label: 'General Manual Labour' },
    ],
  },
];

function validateId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(value.trim())) {
    throw new BadRequestError(`${field} must be a lowercase ID containing letters, numbers, underscores, or hyphens`);
  }
  return value.trim();
}

function validateLabel(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) {
    throw new BadRequestError(`${field} must be a non-empty string of 100 characters or fewer`);
  }
  return value.trim();
}

function normalizeCategory(input: PartnerCategoryInput): PartnerCategoryInput {
  const id = validateId(input.id, 'Category ID');
  const label = validateLabel(input.label, 'Category name');
  if (!Array.isArray(input.skills) || input.skills.length === 0 || input.skills.length > 100) {
    throw new BadRequestError('A category must contain between 1 and 100 skills');
  }

  const skillIds = new Set<string>();
  const skills = input.skills.map((skill) => {
    const skillId = validateId(skill?.id, 'Skill ID');
    const skillLabel = validateLabel(skill?.label, 'Skill name');
    if (skillIds.has(skillId)) throw new BadRequestError(`Duplicate skill ID: ${skillId}`);
    skillIds.add(skillId);
    return { id: skillId, label: skillLabel };
  });

  return {
    id,
    label,
    description: typeof input.description === 'string' ? input.description.trim().slice(0, 250) : '',
    icon: typeof input.icon === 'string' && input.icon.trim() ? input.icon.trim() : 'Briefcase',
    emoji: typeof input.emoji === 'string' && input.emoji.trim() ? input.emoji.trim() : '🧰',
    popular: input.popular === true,
    isActive: input.isActive !== false,
    skills,
  };
}

export class PartnerCategoryCatalogService {
  private static defaultsPromise: Promise<void> | null = null;

  static async ensureDefaults(): Promise<void> {
    if (!this.defaultsPromise) {
      this.defaultsPromise = PartnerCategory.bulkWrite(
        DEFAULT_CATEGORIES.map((category) => ({
          updateOne: {
            filter: { id: category.id },
            update: {
              $setOnInsert: {
                ...category,
                popular: category.popular === true,
                isActive: true,
              },
            },
            upsert: true,
          },
        })),
        { ordered: false },
      )
        .then(() => undefined)
        .catch(async (error: unknown) => {
          this.defaultsPromise = null;
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === 11000
          ) {
            const seededCount = await PartnerCategory.countDocuments({
              id: { $in: DEFAULT_CATEGORIES.map((category) => category.id) },
            });
            if (seededCount === DEFAULT_CATEGORIES.length) return;
          }
          throw error;
        });
    }
    await this.defaultsPromise;
  }

  static async list(includeInactive = false): Promise<IPartnerCategory[]> {
    await this.ensureDefaults();
    return PartnerCategory.find(includeInactive ? {} : { isActive: true })
      .sort({ label: 1 })
      .lean() as unknown as IPartnerCategory[];
  }

  static async findActiveById(id: string): Promise<IPartnerCategory | null> {
    const category = await PartnerCategory.findOne({ id, isActive: true }).lean();
    return category as IPartnerCategory | null;
  }

  static async create(input: PartnerCategoryInput): Promise<IPartnerCategory> {
    const category = normalizeCategory(input);
    try {
      return await PartnerCategory.create(category);
    } catch (error: unknown) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 11000) {
        throw new ConflictError('A category with this ID already exists');
      }
      throw error;
    }
  }

  static async update(id: string, input: PartnerCategoryInput): Promise<IPartnerCategory> {
    const category = normalizeCategory({ ...input, id });
    const updated = await PartnerCategory.findOneAndUpdate(
      { id },
      { $set: category },
      { new: true, runValidators: true },
    );
    if (!updated) throw new NotFoundError('Partner category not found');
    return updated;
  }

  static async setActive(id: string, isActive: boolean): Promise<IPartnerCategory> {
    if (typeof isActive !== 'boolean') throw new BadRequestError('isActive must be a boolean');
    const updated = await PartnerCategory.findOneAndUpdate(
      { id },
      { $set: { isActive } },
      { new: true, runValidators: true },
    );
    if (!updated) throw new NotFoundError('Partner category not found');
    return updated;
  }
}
