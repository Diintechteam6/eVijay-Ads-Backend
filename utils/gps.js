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

module.exports = {
  computeGpsFreshness,
  detectRouteGaps,
  applyClientGpsPolicy,
  toIsoTimestamp
};
