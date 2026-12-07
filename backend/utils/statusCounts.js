/**
 * @file utils/statusCounts.js
 * @description C-07: total / APPROVED / HELD transaction counts for a user or a device in ONE
 *   aggregation instead of three countDocuments round trips (used by updateTrustScore and
 *   updateDeviceReputation; the numbers are identical to the three separate counts).
 *   TEJAS D3: only DECIDED payments count (APPROVED / HELD / BLOCKED). A payment still waiting for its security code
 *   is undecided, and a cancelled one was never made, so neither may lower a trust score or a device reputation.
 *   Every payment before D3 has a decided status, so their numbers are unchanged.
 */
import mongoose from 'mongoose';
import TransactionModel from '../models/TransactionModel.js';
import { DECIDED_STATUSES } from './enums.js';

const ofStatus = (status) => ({ $sum: { $cond: [{ $eq: ['$status', status] }, 1, 0] } });

/**
 * @param {{ userId?: any, deviceId?: string }} match  exactly one of the two
 * @returns {Promise<{ total: number, approved: number, held: number }>}
 */
export const countStatuses = async ({ userId, deviceId }) => {
  // aggregate() does not cast: an ObjectId string must become a real ObjectId to match.
  const owner = userId !== undefined ? { userId: new mongoose.Types.ObjectId(String(userId)) } : { deviceId };
  const $match = { ...owner, status: { $in: [...DECIDED_STATUSES] } };
  const [row] = await TransactionModel.aggregate([
    { $match },
    { $group: { _id: null, total: { $sum: 1 }, approved: ofStatus('APPROVED'), held: ofStatus('HELD') } },
  ]);
  return { total: row?.total ?? 0, approved: row?.approved ?? 0, held: row?.held ?? 0 };
};
