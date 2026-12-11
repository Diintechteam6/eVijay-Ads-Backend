const { getSetting } = require('./codes');

function toIsoTimestamp(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  if (str.endsWith('Z') || /[+-]\d{2}:?\d{2}$/.test(str)) {
    return new Date(str).toISOString();
  }
  return new Date(`${str.replace(' ', 'T')}Z`).toISOString();
}

async function computeGpsFreshness(lastGpsAt, settingsCache = null, nowDate = new Date()) {
  const staleMinutes = settingsCache?.staleMinutes ?? Number(await getSetting('gps_stale_minutes', 5));
  const unavailableMinutes = settingsCache?.unavailableMinutes ?? Number(await getSetting('gps_unavailable_minutes', 60));

  if (!lastGpsAt) {
    return {
      status: 'UNAVAILABLE',
      is_live: false,
      age_minutes: null,
      last_gps_at: null,
      label: 'GPS Unavailable'
    };
  }

  const ts = lastGpsAt instanceof Date ? lastGpsAt : new Date(toIsoTimestamp(lastGpsAt));
  if (Number.isNaN(ts.getTime())) {
    return {
      status: 'UNAVAILABLE',
      is_live: false,
      age_minutes: null,
      last_gps_at: String(lastGpsAt),
      label: 'GPS Unavailable'
    };
  }

  const ageMinutes = Math.max(0, (nowDate.getTime() - ts.getTime()) / 60000);
  if (ageMinutes <= staleMinutes) {
    return {
      status: 'ONLINE',
      is_live: true,
      age_minutes: Number(ageMinutes.toFixed(1)),
      last_gps_at: ts.toISOString(),
      label: 'Live GPS'
    };
  }
  if (ageMinutes <= unavailableMinutes) {
    return {
      status: 'STALE',
      is_live: false,
      age_minutes: Number(ageMinutes.toFixed(1)),
      last_gps_at: ts.toISOString(),
      label: `Stale (${Math.round(ageMinutes)}m ago)`
    };
  }
  return {
    status: 'UNAVAILABLE',
    is_live: false,
    age_minutes: Number(ageMinutes.toFixed(1)),
    last_gps_at: ts.toISOString(),
    label: `Unavailable (${Math.round(ageMinutes)}m ago)`
  };
}

function detectRouteGaps(points, gapThresholdMinutes = 15) {
  const gaps = [];
  for (let i = 1; i < points.length; i++) {
    const prev = new Date(toIsoTimestamp(points[i - 1].recorded_at));
    const curr = new Date(toIsoTimestamp(points[i].recorded_at));
    const diffMin = (curr.getTime() - prev.getTime()) / 60000;
    if (diffMin > gapThresholdMinutes) {
      gaps.push({
        from_time: prev.toISOString(),
        to_time: curr.toISOString(),
        duration_minutes: Math.round(diffMin),
        from_area: points[i - 1].area_label || null,
        to_area: points[i].area_label || null
      });
    }
  }
  return gaps;
}

function applyClientGpsPolicy(point, detailLevel) {
  if (detailLevel === 'DISABLED') {
    return null;
  }
  const ptId = point.id || (point._id ? String(point._id) : undefined);
  if (detailLevel === 'AREA_ONLY') {
    return {
      id: ptId,
      latitude: Number(Number(point.latitude).toFixed(2)),
      longitude: Number(Number(point.longitude).toFixed(2)),
      accuracy: null,
      speed: null,
      is_moving: point.is_moving,
      area_label: point.area_label || 'Operating Zone',
      recorded_at: toIsoTimestamp(point.recorded_at),
      precision: 'AREA_ONLY'
    };
  }
  return {
    id: ptId,
    latitude: point.latitude,
    longitude: point.longitude,
    accuracy: point.accuracy,
    speed: point.speed,
    heading: point.heading,
    is_moving: point.is_moving,
    area_label: point.area_label,
    recorded_at: toIsoTimestamp(point.recorded_at),
    precision: 'PRECISE'
  };
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const aLat = Number(lat1);
  const aLng = Number(lng1);
  const bLat = Number(lat2);
  const bLng = Number(lng2);
  if (
    !Number.isFinite(aLat) ||
    !Number.isFinite(aLng) ||
    !Number.isFinite(bLat) ||
    !Number.isFinite(bLng) ||
    (aLat === 0 && aLng === 0) ||
    (bLat === 0 && bLng === 0)
  ) {
    return 0;
  }
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(bLat - aLat);
  const dLng = toRad(bLng - aLng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const a = sinLat * sinLat + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return 6371 * c;
}

function computeRouteDistanceKm(points = []) {
  if (!Array.isArray(points) || points.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    const step = haversineKm(
      points[i - 1].latitude,
      points[i - 1].longitude,
      points[i].latitude,
      points[i].longitude
    );
    // Filter out stationary sub-5m GPS drift and unrealistic teleport spikes
    if (step > 0.005 && step <= 50) {
      total += step;
    }
  }
  return Number(total.toFixed(2));
}

function formatIstDateKey(value) {
  const ts = value instanceof Date ? value : new Date(toIsoTimestamp(value));
  if (Number.isNaN(ts.getTime())) return null;
  const istMs = ts.getTime() + 5.5 * 3600000;
  return new Date(istMs).toISOString().slice(0, 10);
}

function getTodayRangeIST(nowDate = new Date()) {
  const dateKey = formatIstDateKey(nowDate) || new Date().toISOString().slice(0, 10);
  return {
    dateKey,
    start: new Date(`${dateKey}T00:00:00.000+05:30`),
    end: new Date(`${dateKey}T23:59:59.999+05:30`)
  };
}

function computeDailyDistanceBreakdown(points = []) {
  const byDay = new Map();
  for (const pt of points) {
    const key = formatIstDateKey(pt.recorded_at);
    if (!key) continue;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(pt);
  }
  return Array.from(byDay.entries())
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([date, dayPoints]) => ({
      date,
      distance_km: computeRouteDistanceKm(dayPoints),
      points_count: dayPoints.length
    }));
}

async function computeTodayDistanceByVehicle(GpsLocationLog, vehicleIds = []) {
  const ids = Array.from(new Set(vehicleIds.filter(Boolean).map(String)));
  const result = new Map();
  if (ids.length === 0) return result;

  const { start, end } = getTodayRangeIST();
  const logs = await GpsLocationLog.find({
    vehicle_id: { $in: ids },
    recorded_at: { $gte: start, $lte: end }
  })
    .select('vehicle_id latitude longitude recorded_at')
    .sort({ recorded_at: 1 })
    .lean();

  const grouped = new Map();
  for (const pt of logs) {
    const k = String(pt.vehicle_id);
    if (!grouped.has(k)) grouped.set(k, []);
    grouped.get(k).push(pt);
  }

  for (const [vid, pts] of grouped.entries()) {
    result.set(vid, {
      today_distance_km: computeRouteDistanceKm(pts),
      today_gps_points: pts.length
    });
  }
  return result;
}

module.exports = {
  computeGpsFreshness,
  detectRouteGaps,
  applyClientGpsPolicy,
  toIsoTimestamp,
  haversineKm,
  computeRouteDistanceKm,
  getTodayRangeIST,
  computeDailyDistanceBreakdown,
  computeTodayDistanceByVehicle
};
