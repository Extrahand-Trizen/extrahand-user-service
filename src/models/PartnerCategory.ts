import mongoose, { Document, Schema } from 'mongoose';

export interface IPartnerCategory extends Document {
  id: string;
  label: string;
  description: string;
  icon: string;
  emoji: string;
  popular: boolean;
  isActive: boolean;
  skills: Array<{ id: string; label: string }>;
  createdAt: Date;
  updatedAt: Date;
}

const PartnerCategorySchema = new Schema<IPartnerCategory>(
  {
    id: { type: String, required: true, unique: true, trim: true, lowercase: true },
    label: { type: String, required: true, trim: true },
    description: { type: String, default: '', trim: true },
    icon: { type: String, default: 'Briefcase', trim: true },
    emoji: { type: String, default: '🧰', trim: true },
    popular: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true, index: true },
    skills: {
      type: [{ id: { type: String, required: true }, label: { type: String, required: true } }],
      default: [],
    },
  },
  { timestamps: true },
);

PartnerCategorySchema.index({ isActive: 1, label: 1 });

export default mongoose.models.PartnerCategory ||
  mongoose.model<IPartnerCategory>('PartnerCategory', PartnerCategorySchema);
