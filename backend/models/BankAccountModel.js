/**
 * @file models/BankAccountModel.js
 * @description TEJAS Pay-1: a customer's SIMULATED bank account for FinGuard Pay. No real money and no real bank.
 *   One account per customer, created the first time the customer opens FinGuard Pay (services/payService.js
 *   ensureAccount), with the demo starting balance (PAY_POLICY.startingBalance).
 *
 *   • balancePaise: the balance in paise (integer), so repeated payments never collect floating-point noise.
 *     Money set aside for payments that wait for a security code or for the fraud team is NOT subtracted here:
 *     it is counted from those payments (Transaction.pay.settlement = RESERVED), see payService.availablePaise.
 *   • upiId: the customer's own UPI ID ("<name><3 digits>@fgpay"), unique.
 *   • The UPI PIN (6 digits, chosen by the customer) is stored only as a bcrypt hash (select: false), separate from
 *     the login password. 3 wrong PINs lock PIN payments for PAY_POLICY.pinLockMinutes.
 *   • TEJAS Pay-2: `mobile`, the account's demo mobile number ("57" + 8 digits; no real Indian mobile number starts
 *     with 5), so others can pay by phone number; `savedContacts`, the customer's own names for people they pay
 *     ("Mummy", "Landlord"), compared with the bank-registered name before a payment.
 */
import mongoose from 'mongoose';

const { Schema } = mongoose;

/** The PIN hash and its lock state. Never selected unless asked for (+pin). */
const pinSchema = new Schema(
  {
    hash:           { type: String, required: true },
    setAt:          { type: Date, required: true },
    failedAttempts: { type: Number, min: 0, default: 0 },
    lockedUntil:    { type: Date },
  },
  { _id: false }
);

/** One saved contact: the customer's own name for a UPI ID. */
const savedContactSchema = new Schema(
  {
    upiId:    { type: String, required: true, lowercase: true, trim: true, maxlength: 100 },
    nickname: { type: String, required: true, trim: true, minlength: 1, maxlength: 40 },
    savedAt:  { type: Date, required: true },
  },
  { _id: false }
);

const bankAccountSchema = new Schema(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: [true, 'User ID is required'],
      unique: true,
    },
    upiId: {
      type: String,
      required: [true, 'UPI ID is required'],
      unique: true,
      lowercase: true,
      trim: true,
      maxlength: 100,
    },
    bankName: {
      type: String,
      default: 'FinGuard Demo Bank',
      maxlength: 100,
    },
    accountLast4: {
      type: String,
      required: true,
      match: [/^\d{4}$/, 'Account number ending must be 4 digits'],
    },
    balancePaise: {
      type: Number,
      required: true,
      min: [0, 'Balance cannot be negative'],
      validate: { validator: Number.isInteger, message: 'Balance must be a whole number of paise' },
    },
    pin: {
      type: pinSchema,
      select: false,
    },
    mobile: {
      type: String,
      match: [/^57\d{8}$/, 'A FinGuard Pay demo number is 57 followed by 8 digits'],
    },
    savedContacts: {
      type: [savedContactSchema],
      default: [],
      validate: { validator: (list) => list.length <= 50, message: 'At most 50 saved contacts' },
    },
    // true once the customer has chosen a PIN (kept outside `pin`, so screens can ask "set your PIN" without
    // ever loading the hash)
    pinSet: {
      type: Boolean,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

// TEJAS Pay-2: pay by phone number. Unique among the accounts that have one (older accounts get one on next use).
bankAccountSchema.index({ mobile: 1 }, { unique: true, partialFilterExpression: { mobile: { $exists: true } } });

const BankAccountModel = mongoose.model('BankAccount', bankAccountSchema);

export default BankAccountModel;
