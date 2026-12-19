import mongoose from 'mongoose';

const userSchema = new mongoose.Schema(
  {
    mobile: { type: String, unique: true, index: true, required: true },
    name: { type: String },
    passwordHash: { type: String },
    isVerified: { type: Boolean, default: true }
  },
  { timestamps: true }
);

export const User = mongoose.model('User', userSchema);


