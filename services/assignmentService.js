const { withTransaction } = require('../config/db');
const { nextCode, reserveCodes } = require('../utils/codes');
const { writeAuditLog, createNotification } = require('../utils/audit');
const { syncAssignmentEarnings, inclusiveDaysBetween } = require('./earningsService');
const { AppError } = require('../middleware/error');
const {
  Client,
  Campaign,
  AdCreative,
  Vehicle,
  Partner,
  VehicleAdAssignment,
  AdStatusHistory,
  PartnerEarning,
  Notification,
  AuditLog,
  AdSpaceCatalog,
  CityAdPricing,
  serialize
} = require('../model');

const DEFAULT_SPACES_BY_CATEGORY = {
  E_RICKSHAW: ['Back Side'],
  TAXI_CAB: ['Roof / Luggage Carrier']
};

async function resolvePricingForVehicle({
  city,
  vehicleCategory = 'E_RICKSHAW',
  adSpaces = [],
  packageType = 'DAILY',
  discountOverride = null,
  session = null
}) {
  const category = vehicleCategory || 'E_RICKSHAW';
  if (!['E_RICKSHAW', 'TAXI_CAB'].includes(category)) {
    throw new AppError(400, `Unsupported vehicle category: ${category}`);
  }

  const requestedSpaces = Array.from(
    new Set(
      (Array.isArray(adSpaces) && adSpaces.length > 0
        ? adSpaces
        : DEFAULT_SPACES_BY_CATEGORY[category] || []
      ).map((s) => String(s).trim()).filter(Boolean)
    )
  );
  if (requestedSpaces.length === 0) {
    throw new AppError(400, 'Select at least one advertisement space');
  }

  const catalogItems = await AdSpaceCatalog.find({
    vehicle_category: category,
    is_active: true
  }).session(session || null).lean();

  const catalogByName = new Map(catalogItems.map((item) => [item.name.toLowerCase(), item]));
  const normalizedSpaces = [];

  for (const spaceName of requestedSpaces) {
    const match = catalogByName.get(spaceName.toLowerCase());
    if (!match) {
      throw new AppError(
        400,
        `Advertisement space "${spaceName}" is not active or valid for vehicle category ${category}`
      );
    }
    normalizedSpaces.push(match);
  }

  const cityLower = city ? String(city).trim().toLowerCase() : '';
  const cityPricingRows = cityLower
    ? await CityAdPricing.find({
      city_lower: cityLower,
      vehicle_category: category,
      ad_space: { $in: normalizedSpaces.map((s) => s.name) }
    }).session(session || null).lean()
    : [];

  const cityPriceBySpace = new Map(cityPricingRows.map((row) => [row.ad_space.toLowerCase(), row]));

  let baseAdvertiserPerDay = 0;
  let baseDriverPerDay = 0;
  let maxDiscountForPkg = 0;
  const breakdown = [];

  for (const catalogItem of normalizedSpaces) {
    const cityRow = cityPriceBySpace.get(catalogItem.name.toLowerCase());
    if (cityRow && cityRow.status === 'INACTIVE') {
      throw new AppError(
        400,
        `Pricing for "${catalogItem.name}" in ${city} is currently INACTIVE`
      );
    }
    const advPrice = cityRow
      ? Number(cityRow.advertiser_price_per_day)
      : Number(catalogItem.default_advertiser_price_per_day);
    const drvPrice = cityRow
      ? Number(cityRow.driver_payment_per_day)
      : Number(catalogItem.default_driver_payment_per_day);

    if (cityRow) {
      if (packageType === 'MONTHLY') maxDiscountForPkg = Math.max(maxDiscountForPkg, Number(cityRow.monthly_discount_pct || 0));
      else if (packageType === 'QUARTERLY') maxDiscountForPkg = Math.max(maxDiscountForPkg, Number(cityRow.quarterly_discount_pct || 0));
      else if (packageType === 'HALF_YEARLY') maxDiscountForPkg = Math.max(maxDiscountForPkg, Number(cityRow.half_yearly_discount_pct || 0));
    }

    baseAdvertiserPerDay += advPrice;
    baseDriverPerDay += drvPrice;
    breakdown.push({
      ad_space: catalogItem.name,
      space_code: catalogItem.space_code,
      advertiser_price_per_day: advPrice,
      driver_payment_per_day: drvPrice,
      pricing_source: cityRow ? 'CITY_PRICING' : 'CATALOG_DEFAULT'
    });
  }

  const discountPercent =
    discountOverride !== null && discountOverride !== undefined && discountOverride !== ''
      ? Math.max(0, Math.min(100, Number(discountOverride)))
      : maxDiscountForPkg;

  const discountedAdvertiserPerDay = Number(
    (baseAdvertiserPerDay * (1 - discountPercent / 100)).toFixed(2)
  );

  return {
    vehicle_category: category,
    city: city || null,
    ad_spaces: normalizedSpaces.map((s) => s.name),
    package_type: packageType || 'DAILY',
    discount_percent: discountPercent,
    base_advertiser_price_per_day: baseAdvertiserPerDay,
    advertiser_price_per_day: discountedAdvertiserPerDay,
    driver_payment_per_day: baseDriverPerDay,
    breakdown
  };
}

async function expireOverdueAssignments({ now = new Date(), actor = null } = {}) {
  const overdueList = await VehicleAdAssignment.find({
    status: 'ACTIVE',
    planned_end_at: { $lt: now }
  });

  if (overdueList.length === 0) return 0;

  let expiredCount = 0;
  for (const asn of overdueList) {
    const endDateStr = asn.planned_end_at.toISOString().slice(0, 10);
    await syncAssignmentEarnings(asn._id, endDateStr, actor, null);

    asn.status = 'EXPIRED';
    asn.actual_end_at = asn.planned_end_at;
    asn.stop_reason = 'Advertisement validity period completed (auto-expired)';
    await asn.save();

    await AdStatusHistory.create({
      assignment_id: asn._id,
      vehicle_id: asn.vehicle_id,
      old_status: 'ACTIVE',
      new_status: 'EXPIRED',
      reason: asn.stop_reason,
      changed_by: actor?._id || actor?.id || null,
      changed_by_name: actor?.name || 'System Expiry'
    });

    await Vehicle.updateOne(
      { _id: asn.vehicle_id },
      { $set: { physical_cover_status: 'NONE' } }
    );
    expiredCount += 1;
  }

  return expiredCount;
}

async function createAssignmentsBatch({
  clientId,
  campaignId,
  creativeId,
  vehicleIds,
  vehicleCategory = null,
  city = null,
  adSpaces = null,
  startAt,
  plannedEndAt,
  partnerDailyRate,
  advertiserPricePerDay = null,
  packageType = 'DAILY',
  discountPercent = null,
  earningPolicy = 'ACTIVE_DAYS_ONLY',
  specialTerms = null,
  actor
}) {
  if (!Array.isArray(vehicleIds) || vehicleIds.length === 0) {
    throw new AppError(400, 'Select at least one vehicle to assign');
  }

  // Ensure any expired assignments are freed before checking vehicle availability
  await expireOverdueAssignments({ actor });

  const uniqueVehicleIds = Array.from(new Set(vehicleIds.map((v) => String(v))));

  return withTransaction(async (session) => {
    const campaign = await Campaign.findById(campaignId).session(session || null);
    if (!campaign) {
      throw new AppError(404, 'Campaign not found');
    }
    const actorCityScope = actor?.role_code !== 'SUPER_ADMIN' && actor?.assigned_city ? String(actor.assigned_city).trim() : null;
    if (actorCityScope && String(campaign.city || '').trim().toLowerCase() !== actorCityScope.toLowerCase()) {
      throw new AppError(403, `City Admin access is restricted to ${actorCityScope} (campaign belongs to ${campaign.city})`);
    }
    if (actorCityScope && city && String(city).trim().toLowerCase() !== actorCityScope.toLowerCase()) {
      throw new AppError(403, `City Admin access is restricted to ${actorCityScope}`);
    }
    const client = await Client.findById(campaign.client_id).session(session || null);
    if (!client) {
      throw new AppError(404, 'Client not found');
    }
    if (clientId && String(clientId) !== String(campaign.client_id)) {
      throw new AppError(400, 'Campaign does not belong to the selected client');
    }
    if (client.status !== 'ACTIVE') {
      throw new AppError(400, 'Cannot assign vehicles to a suspended or inactive client');
    }
    if (!['DRAFT', 'ACTIVE'].includes(campaign.status)) {
      throw new AppError(400, `Cannot assign vehicles to a ${campaign.status} campaign`);
    }

    const creative = await AdCreative.findOne({ _id: creativeId, campaign_id: campaign._id }).session(session || null);
    if (!creative) {
      throw new AppError(404, 'Creative not found for this campaign');
    }

    const effectiveStart = startAt ? new Date(startAt) : new Date(`${campaign.start_date}T00:00:00Z`);
    const effectiveEnd = plannedEndAt ? new Date(plannedEndAt) : new Date(`${campaign.end_date}T23:59:59Z`);
    if (effectiveStart >= effectiveEnd) {
      throw new AppError(400, 'Assignment start date/time must be before planned end date/time');
    }

    const totalValidDays = inclusiveDaysBetween(
      effectiveStart.toISOString().slice(0, 10),
      effectiveEnd.toISOString().slice(0, 10)
    );

    // Pre-validate all vehicles and check conflicts in bulk BEFORE inserting any assignment
    const [vehiclesList, existingConflicts] = await Promise.all([
      Vehicle.find({ _id: { $in: uniqueVehicleIds } }).session(session || null).lean(),
      VehicleAdAssignment.find({
        vehicle_id: { $in: uniqueVehicleIds },
        status: { $in: ['ACTIVE', 'PAUSED'] }
      }).session(session || null).lean()
    ]);

    const vehicleMap = new Map(vehiclesList.map((v) => [String(v._id), v]));
    const partnerIds = Array.from(new Set(vehiclesList.map((v) => String(v.partner_id))));
    const partnersList = await Partner.find({ _id: { $in: partnerIds } }).session(session || null).lean();
    const partnerMap = new Map(partnersList.map((p) => [String(p._id), p]));
    const conflictMap = new Map(existingConflicts.map((c) => [String(c.vehicle_id), c]));

    const vehicleRecords = [];
    for (const vehicleId of uniqueVehicleIds) {
      const vehicle = vehicleMap.get(vehicleId);
      if (!vehicle) {
        throw new AppError(404, `Vehicle ID ${vehicleId} not found`);
      }
      const partner = partnerMap.get(String(vehicle.partner_id));
      if (!partner || vehicle.approval_status !== 'APPROVED' || partner.approval_status !== 'APPROVED') {
        throw new AppError(400, `Vehicle ${vehicle.vehicle_code} (${vehicle.registration_number}) is not approved for assignments`);
      }
      if (actorCityScope && String(vehicle.city || '').trim().toLowerCase() !== actorCityScope.toLowerCase()) {
        throw new AppError(403, `City Admin access is restricted to ${actorCityScope} (vehicle ${vehicle.vehicle_code} is in ${vehicle.city})`);
      }

      const vCategory = vehicle.vehicle_category || 'E_RICKSHAW';
      if (vehicleCategory && vCategory !== vehicleCategory) {
        throw new AppError(
          400,
          `Vehicle ${vehicle.vehicle_code} is category ${vCategory}, expected ${vehicleCategory}`
        );
      }

      const conflict = conflictMap.get(String(vehicle._id));
      if (conflict) {
        const [conflictCamp, conflictClient] = await Promise.all([
          Campaign.findById(conflict.campaign_id).select('name').lean(),
          Client.findById(conflict.client_id).select('company_name').lean()
        ]);
        const isDifferentShop = String(conflict.client_id) !== String(campaign.client_id);
        const shopLabel = conflictClient?.company_name || 'another shop/company';
        throw new AppError(
          409,
          isDifferentShop
            ? `Vehicle ${vehicle.vehicle_code} already has an active/paused assignment for ${shopLabel} (${conflict.assignment_code} - ${conflictCamp?.name || 'Campaign'}). Only one shop/company can advertise on a vehicle at a time until it expires or completes.`
            : `Vehicle ${vehicle.vehicle_code} already has an active/paused assignment (${conflict.assignment_code} - ${conflictCamp?.name || 'Campaign'}). Use "Add Spaces" on the existing assignment or close it first.`,
          { vehicle_id: String(vehicle._id), conflicting_assignment: conflict }
        );
      }

      const effectiveCity = city || partner.city || campaign.city || 'Lucknow';
      const resolvedPricing = await resolvePricingForVehicle({
        city: effectiveCity,
        vehicleCategory: vCategory,
        adSpaces: adSpaces && adSpaces.length > 0 ? adSpaces : DEFAULT_SPACES_BY_CATEGORY[vCategory],
        packageType,
        discountOverride: discountPercent,
        session
      });

      const finalDriverRate =
        partnerDailyRate !== undefined && partnerDailyRate !== null && partnerDailyRate !== ''
          ? Number(partnerDailyRate)
          : resolvedPricing.driver_payment_per_day;
      if (!Number.isFinite(finalDriverRate) || finalDriverRate < 0) {
        throw new AppError(400, 'Invalid driver daily payment rate');
      }

      const finalAdvRate =
        advertiserPricePerDay !== undefined && advertiserPricePerDay !== null && advertiserPricePerDay !== ''
          ? Number(advertiserPricePerDay)
          : resolvedPricing.advertiser_price_per_day;
      if (!Number.isFinite(finalAdvRate) || finalAdvRate < 0) {
        throw new AppError(400, 'Invalid advertiser daily price');
      }

      const totalAdvPrice = Number((finalAdvRate * totalValidDays).toFixed(2));
      vehicleRecords.push({
        vehicle,
        partner,
        effectiveCity,
        resolvedPricing,
        finalDriverRate,
        finalAdvRate,
        totalAdvPrice
      });
    }

    const asnCodes = await reserveCodes('vehicle_ad_assignments', 'ASN', vehicleRecords.length, 4, session);
    const createdAssignments = [];
    const createdIdsForRollback = [];

    try {
      const asnPayloads = vehicleRecords.map((rec, idx) => {
        const ruleSnapshot = JSON.stringify({
          partner_daily_rate: rec.finalDriverRate,
          advertiser_price_per_day: rec.finalAdvRate,
          earning_policy: earningPolicy,
          ad_spaces: rec.resolvedPricing.ad_spaces,
          captured_at: new Date().toISOString(),
          campaign_code: campaign.campaign_code,
          special_terms: specialTerms || null
        });

        return {
          assignment_code: asnCodes[idx],
          client_id: campaign.client_id,
          campaign_id: campaign._id,
          creative_id: creative._id,
          vehicle_id: rec.vehicle._id,
          partner_id: rec.vehicle.partner_id,
          vehicle_category: rec.resolvedPricing.vehicle_category,
          city: rec.effectiveCity,
          ad_spaces: rec.resolvedPricing.ad_spaces,
          status: 'ACTIVE',
          start_at: effectiveStart,
          planned_end_at: effectiveEnd,
          total_valid_days: totalValidDays,
          advertiser_price_per_day: rec.finalAdvRate,
          total_advertiser_price: rec.totalAdvPrice,
          package_type: rec.resolvedPricing.package_type,
          discount_percent: rec.resolvedPricing.discount_percent,
          space_pricing_snapshot: JSON.stringify(rec.resolvedPricing.breakdown),
          partner_daily_rate: rec.finalDriverRate,
          earning_policy: earningPolicy,
          earning_rule_snapshot: ruleSnapshot,
          special_terms: specialTerms || null,
          assigned_by: actor._id || actor.id
        };
      });

      const asnDocs = await VehicleAdAssignment.insertMany(asnPayloads, session ? { session } : {});
      for (const d of asnDocs) createdIdsForRollback.push(d._id);

      const historyPayloads = asnDocs.map((d) => ({
        assignment_id: d._id,
        vehicle_id: d.vehicle_id,
        old_status: null,
        new_status: 'ACTIVE',
        reason: `Campaign assigned (${(d.ad_spaces || []).join(', ')})`,
        changed_by: actor._id || actor.id,
        changed_by_name: actor.name
      }));
      await AdStatusHistory.insertMany(historyPayloads, session ? { session } : {});

      await Vehicle.updateMany(
        { _id: { $in: vehicleRecords.map((r) => r.vehicle._id) } },
        { $set: { physical_cover_status: 'PENDING_VERIFICATION' } },
        session ? { session } : {}
      );

      const todayStr = new Date().toISOString().slice(0, 10);
      if (effectiveStart.toISOString().slice(0, 10) <= todayStr) {
        for (const asnDoc of asnDocs) {
          await syncAssignmentEarnings(asnDoc._id, todayStr, actor, session);
        }
      }

      const notifPayloads = asnDocs.map((asnDoc, idx) => {
        const { vehicle, partner, finalDriverRate } = vehicleRecords[idx];
        return {
          user_id: partner.user_id,
          portal: 'PARTNER',
          channel: 'IN_APP',
          title: 'New Ad Assigned',
          message: `Campaign "${campaign.name}" (${client.company_name}) assigned to your vehicle ${vehicle.vehicle_code} (${(asnDoc.ad_spaces || []).join(', ')}) at ₹${finalDriverRate}/day.`,
          entity_type: 'vehicle_ad_assignments',
          entity_id: String(asnDoc._id)
        };
      });
      await Notification.insertMany(notifPayloads, session ? { session } : {});

      const auditPayloads = asnDocs.map((asnDoc) => {
        const out = serialize(asnDoc);
        createdAssignments.push(out);
        return {
          actor_user_id: actor._id || actor.id,
          actor_role: actor.role_code,
          actor_name: actor.name,
          action: 'ASSIGNMENT_CREATED',
          entity_type: 'vehicle_ad_assignments',
          entity_id: out.id,
          client_id: campaign.client_id,
          after_json: JSON.stringify(out)
        };
      });
      await AuditLog.insertMany(auditPayloads, session ? { session } : {});
    } catch (err) {
      // Compensating cleanup on standalone MongoDB when a parallel E11000 conflict occurs
      if (!session && createdIdsForRollback.length > 0) {
        await VehicleAdAssignment.deleteMany({ _id: { $in: createdIdsForRollback } });
        await AdStatusHistory.deleteMany({ assignment_id: { $in: createdIdsForRollback } });
        await PartnerEarning.deleteMany({ assignment_id: { $in: createdIdsForRollback } });
      }
      if (err?.code === 11000) {
        throw new AppError(409, 'Vehicle already has an active/paused assignment (unique constraint enforced).');
      }
      throw err;
    }

    if (campaign.status === 'DRAFT') {
      campaign.status = 'ACTIVE';
      await campaign.save(session ? { session } : {});
    }

    return createdAssignments;
  });
}

async function addSpacesToActiveAssignment({ assignmentId, adSpaces, actor }) {
  return withTransaction(async (session) => {
    const existing = await VehicleAdAssignment.findById(assignmentId).session(session || null);
    if (!existing) throw new AppError(404, 'Assignment not found');
    if (!['ACTIVE', 'PAUSED'].includes(existing.status)) {
      throw new AppError(400, `Cannot modify ad spaces on a ${existing.status} assignment`);
    }

    const beforeObj = serialize(existing);
    const resolved = await resolvePricingForVehicle({
      city: existing.city || 'Lucknow',
      vehicleCategory: existing.vehicle_category || 'E_RICKSHAW',
      adSpaces,
      packageType: existing.package_type || 'DAILY',
      discountOverride: existing.discount_percent,
      session
    });

    const totalDays = existing.total_valid_days || inclusiveDaysBetween(
      existing.start_at.toISOString().slice(0, 10),
      existing.planned_end_at.toISOString().slice(0, 10)
    );

    existing.ad_spaces = resolved.ad_spaces;
    existing.advertiser_price_per_day = resolved.advertiser_price_per_day;
    existing.total_valid_days = totalDays;
    existing.total_advertiser_price = Number((resolved.advertiser_price_per_day * totalDays).toFixed(2));
    existing.partner_daily_rate = resolved.driver_payment_per_day;
    existing.space_pricing_snapshot = JSON.stringify(resolved.breakdown);
    await existing.save(session ? { session } : {});

    await AdStatusHistory.create([{
      assignment_id: existing._id,
      vehicle_id: existing.vehicle_id,
      old_status: existing.status,
      new_status: existing.status,
      reason: `Updated ad spaces to: ${resolved.ad_spaces.join(', ')}`,
      changed_by: actor._id || actor.id,
      changed_by_name: actor.name
    }], session ? { session } : {});

    const updated = serialize(existing);
    await writeAuditLog({
      actor,
      action: 'ASSIGNMENT_SPACES_UPDATED',
      entityType: 'vehicle_ad_assignments',
      entityId: updated.id,
      clientId: existing.client_id,
      before: beforeObj,
      after: updated,
      session
    });

    return updated;
  });
}

async function updateAssignmentStatus({
  assignmentId,
  action,
  reason,
  actor,
  effectiveAt = null,
  replacement = null
}) {
  const normalizedAction = String(action || '').toUpperCase();
  const validActions = ['PAUSE', 'RESUME', 'STOP', 'COMPLETE', 'REPLACE'];
  if (!validActions.includes(normalizedAction)) {
    throw new AppError(400, `Invalid assignment action. Allowed: ${validActions.join(', ')}`);
  }

  if (['STOP', 'REPLACE'].includes(normalizedAction) && (!reason || !String(reason).trim())) {
    throw new AppError(400, `A reason is required when ${normalizedAction.toLowerCase()}ping an advertisement assignment`);
  }

  return withTransaction(async (session) => {
    const existing = await VehicleAdAssignment.findById(assignmentId).session(session || null);
    if (!existing) {
      throw new AppError(404, 'Assignment not found');
    }

    const [partner, vehicle, campaign] = await Promise.all([
      Partner.findById(existing.partner_id).session(session || null).lean(),
      Vehicle.findById(existing.vehicle_id).session(session || null).lean(),
      Campaign.findById(existing.campaign_id).session(session || null).lean()
    ]);

    const statusMap = {
      PAUSE: 'PAUSED',
      RESUME: 'ACTIVE',
      STOP: 'STOPPED',
      COMPLETE: 'COMPLETED',
      REPLACE: 'REPLACED'
    };
    const nextStatus = statusMap[normalizedAction];

    if (['STOPPED', 'COMPLETED', 'REPLACED', 'EXPIRED'].includes(existing.status)) {
      throw new AppError(400, `Assignment ${existing.assignment_code} is already closed (${existing.status})`);
    }
    if (normalizedAction === 'PAUSE' && existing.status !== 'ACTIVE') {
      throw new AppError(400, 'Only ACTIVE assignments can be paused');
    }
    if (normalizedAction === 'RESUME' && existing.status !== 'PAUSED') {
      throw new AppError(400, 'Only PAUSED assignments can be resumed');
    }

    const beforeObj = serialize(existing);
    const timestamp = effectiveAt ? new Date(effectiveAt) : new Date();
    const isClosing = ['STOP', 'COMPLETE', 'REPLACE'].includes(normalizedAction);

    if (existing.status === 'ACTIVE' && ['PAUSE', 'STOP', 'COMPLETE', 'REPLACE'].includes(normalizedAction)) {
      await syncAssignmentEarnings(existing._id, timestamp.toISOString().slice(0, 10), actor, session);
    }

    existing.status = nextStatus;
    if (isClosing) existing.actual_end_at = timestamp;
    if (reason && String(reason).trim()) existing.stop_reason = String(reason).trim();
    await existing.save(session ? { session } : {});

    await AdStatusHistory.create([{
      assignment_id: existing._id,
      vehicle_id: existing.vehicle_id,
      old_status: beforeObj.status,
      new_status: nextStatus,
      reason: reason ? String(reason).trim() : `Status changed to ${nextStatus}`,
      changed_by: actor._id || actor.id,
      changed_by_name: actor.name
    }], session ? { session } : {});

    if (isClosing) {
      await Vehicle.updateOne(
        { _id: existing.vehicle_id },
        { $set: { physical_cover_status: 'NONE' } },
        session ? { session } : {}
      );
    }

    const updated = serialize(existing);

    await writeAuditLog({
      actor,
      action: `ASSIGNMENT_${normalizedAction}`,
      entityType: 'vehicle_ad_assignments',
      entityId: updated.id,
      clientId: existing.client_id,
      before: beforeObj,
      after: updated,
      session
    });

    if (partner) {
      await createNotification({
        userId: partner.user_id,
        portal: 'PARTNER',
        title: `Ad ${nextStatus}`,
        message: `Your ad "${campaign?.name}" on ${vehicle?.vehicle_code} is now ${nextStatus}${reason ? `: ${reason}` : ''}.`,
        entityType: 'vehicle_ad_assignments',
        entityId: updated.id,
        session
      });
    }

    let newReplacementAssignment = null;
    if (normalizedAction === 'REPLACE' && replacement) {
      const {
        campaign_id,
        creative_id,
        start_at,
        planned_end_at,
        partner_daily_rate,
        earning_policy,
        special_terms
      } = replacement;

      const camp = await Campaign.findById(campaign_id).session(session || null);
      if (!camp) throw new AppError(404, 'Replacement campaign not found');
      const cr = await AdCreative.findOne({ _id: creative_id, campaign_id: camp._id }).session(session || null);
      if (!cr) throw new AppError(404, 'Replacement creative not found for campaign');

      const replStart = start_at ? new Date(start_at) : timestamp;
      const replEnd = planned_end_at ? new Date(planned_end_at) : new Date(`${camp.end_date}T23:59:59Z`);
      const replDays = inclusiveDaysBetween(replStart.toISOString().slice(0, 10), replEnd.toISOString().slice(0, 10));
      const vCat = vehicle?.vehicle_category || existing.vehicle_category || 'E_RICKSHAW';
      const replPricing = await resolvePricingForVehicle({
        city: existing.city || partner?.city || camp.city || 'Lucknow',
        vehicleCategory: vCat,
        adSpaces: replacement.ad_spaces || DEFAULT_SPACES_BY_CATEGORY[vCat],
        session
      });
      const rate = partner_daily_rate !== undefined && partner_daily_rate !== null
        ? Number(partner_daily_rate)
        : replPricing.driver_payment_per_day;
      const policy = earning_policy || 'ACTIVE_DAYS_ONLY';
      const newCode = await nextCode('vehicle_ad_assignments', 'ASN', 4, session);
      const snap = JSON.stringify({
        partner_daily_rate: rate,
        advertiser_price_per_day: replPricing.advertiser_price_per_day,
        ad_spaces: replPricing.ad_spaces,
        earning_policy: policy,
        captured_at: new Date().toISOString(),
        replaced_assignment_code: existing.assignment_code
      });

      const [newDoc] = await VehicleAdAssignment.create([{
        assignment_code: newCode,
        client_id: camp.client_id,
        campaign_id: camp._id,
        creative_id: cr._id,
        vehicle_id: existing.vehicle_id,
        partner_id: existing.partner_id,
        vehicle_category: vCat,
        city: existing.city || partner?.city || camp.city || 'Lucknow',
        ad_spaces: replPricing.ad_spaces,
        status: 'ACTIVE',
        start_at: replStart,
        planned_end_at: replEnd,
        total_valid_days: replDays,
        advertiser_price_per_day: replPricing.advertiser_price_per_day,
        total_advertiser_price: Number((replPricing.advertiser_price_per_day * replDays).toFixed(2)),
        space_pricing_snapshot: JSON.stringify(replPricing.breakdown),
        partner_daily_rate: rate,
        earning_policy: policy,
        earning_rule_snapshot: snap,
        special_terms: special_terms || null,
        assigned_by: actor._id || actor.id
      }], session ? { session } : {});

      await AdStatusHistory.create([{
        assignment_id: newDoc._id,
        vehicle_id: existing.vehicle_id,
        old_status: null,
        new_status: 'ACTIVE',
        reason: `Replacement for ${existing.assignment_code}`,
        changed_by: actor._id || actor.id,
        changed_by_name: actor.name
      }], session ? { session } : {});

      await Vehicle.updateOne(
        { _id: existing.vehicle_id },
        { $set: { physical_cover_status: 'PENDING_VERIFICATION' } },
        session ? { session } : {}
      );

      newReplacementAssignment = serialize(newDoc);
    }

    return {
      assignment: updated,
      replacement_assignment: newReplacementAssignment
    };
  });
}

module.exports = {
  resolvePricingForVehicle,
  expireOverdueAssignments,
  createAssignmentsBatch,
  addSpacesToActiveAssignment,
  updateAssignmentStatus
};
