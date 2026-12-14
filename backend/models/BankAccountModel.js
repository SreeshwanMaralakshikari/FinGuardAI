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

const BankAccountModel = mongoose.model('BankAccount', bankAccountSchema);

export default BankAccountModel;
