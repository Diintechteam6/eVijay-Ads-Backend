const { User } = require('../model');
const { AppError } = require('../middleware/error');

async function assertGlobalUniqueContact({ email, mobile, excludeUserId = null, session = null }) {
  const cleanEmail = email ? String(email).trim().toLowerCase() : '';
  const cleanMobile = mobile ? String(mobile).trim() : '';

  const orConditions = [];
  if (cleanEmail) orConditions.push({ email_lower: cleanEmail });
  if (cleanMobile) orConditions.push({ mobile: cleanMobile });
  if (orConditions.length === 0) return;

  const query = { $or: orConditions };
  if (excludeUserId) {
    query._id = { $ne: excludeUserId };
  }

  const existing = await User.findOne(query).session(session || null).lean();
  if (!existing) return;

  if (cleanEmail && existing.email_lower === cleanEmail) {
    throw new AppError(
      409,
      `Email "${email}" is already registered with ${existing.role_code || existing.portal}. One email cannot be used for multiple accounts.`
    );
  }
  if (cleanMobile && existing.mobile === cleanMobile) {
    throw new AppError(
      409,
      `Mobile number "${mobile}" is already registered with ${existing.role_code || existing.portal}. One mobile number cannot be used for multiple accounts.`
    );
  }
}

module.exports = { assertGlobalUniqueContact };
