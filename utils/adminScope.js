const { AppError } = require('../middleware/error');

const STATE_TO_CITIES = {
  'andhra pradesh': ['Visakhapatnam', 'Vijayawada', 'Guntur', 'Nellore', 'Tirupati', 'Kurnool'],
  'arunachal pradesh': ['Itanagar', 'Naharlagun', 'Pasighat', 'Tawang'],
  assam: ['Guwahati', 'Silchar', 'Dibrugarh', 'Jorhat', 'Tezpur'],
  bihar: ['Muzaffarpur', 'Patna', 'Samastipur', 'Darbhanga', 'Gaya', 'Bhagalpur', 'Purnia', 'Begusarai', 'Motihari'],
  chhattisgarh: ['Raipur', 'Bhilai', 'Bilaspur', 'Korba', 'Durg'],
  goa: ['Panaji', 'Margao', 'Vasco da Gama', 'Mapusa'],
  gujarat: ['Ahmedabad', 'Surat', 'Vadodara', 'Rajkot', 'Bhavnagar', 'Gandhinagar'],
  haryana: ['Gurugram', 'Faridabad', 'Panipat', 'Ambala', 'Karnal', 'Hisar', 'Rohtak'],
  'himachal pradesh': ['Shimla', 'Dharamshala', 'Solan', 'Mandi', 'Kullu'],
  jharkhand: ['Ranchi', 'Jamshedpur', 'Dhanbad', 'Bokaro', 'Deoghar', 'Hazaribagh'],
  karnataka: ['Bengaluru', 'Mysuru', 'Mangaluru', 'Hubballi', 'Belagavi'],
  kerala: ['Kochi', 'Thiruvananthapuram', 'Kozhikode', 'Thrissur', 'Kollam'],
  'madhya pradesh': ['Indore', 'Bhopal', 'Jabalpur', 'Gwalior', 'Ujjain', 'Sagar'],
  maharashtra: ['Mumbai', 'Pune', 'Nagpur', 'Nashik', 'Thane', 'Aurangabad'],
  manipur: ['Imphal', 'Thoubal', 'Bishnupur'],
  meghalaya: ['Shillong', 'Tura', 'Jowai'],
  mizoram: ['Aizawl', 'Lunglei', 'Champhai'],
  nagaland: ['Kohima', 'Dimapur', 'Mokokchung'],
  odisha: ['Bhubaneswar', 'Cuttack', 'Rourkela', 'Puri', 'Sambalpur'],
  punjab: ['Ludhiana', 'Amritsar', 'Jalandhar', 'Patiala', 'Bathinda', 'Mohali'],
  rajasthan: ['Jaipur', 'Jodhpur', 'Udaipur', 'Kota', 'Ajmer', 'Bikaner'],
  sikkim: ['Gangtok', 'Namchi', 'Gyalshing'],
  'tamil nadu': ['Chennai', 'Coimbatore', 'Madurai', 'Tiruchirappalli', 'Salem'],
  telangana: ['Hyderabad', 'Warangal', 'Nizamabad', 'Karimnagar', 'Khammam'],
  tripura: ['Agartala', 'Udaipur', 'Dharmanagar'],
  'uttar pradesh': ['Lucknow', 'Varanasi', 'Kanpur', 'Noida', 'Muzaffarnagar', 'Agra', 'Ghaziabad', 'Prayagraj', 'Meerut', 'Gorakhpur'],
  uttarakhand: ['Dehradun', 'Haridwar', 'Haldwani', 'Roorkee', 'Rishikesh'],
  'west bengal': ['Kolkata', 'Howrah', 'Siliguri', 'Durgapur', 'Asansol'],
  'andaman and nicobar islands': ['Port Blair'],
  chandigarh: ['Chandigarh'],
  'dadra and nagar haveli and daman and diu': ['Daman', 'Diu', 'Silvassa'],
  delhi: ['Delhi', 'New Delhi', 'South Delhi', 'North Delhi', 'East Delhi', 'West Delhi'],
  'jammu and kashmir': ['Srinagar', 'Jammu', 'Anantnag'],
  ladakh: ['Leh', 'Kargil'],
  lakshadweep: ['Kavaratti'],
  puducherry: ['Puducherry', 'Karaikal']
};

function escapeRegex(str) {
  return String(str || '').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildExactCityRegex(city) {
  return new RegExp(`^\\s*${escapeRegex(city)}\\s*$`, 'i');
}

function getStateCities(stateName) {
  const key = String(stateName || '').trim().toLowerCase();
  return STATE_TO_CITIES[key] || [];
}

function getAdminStateScope(req) {
  if (req.user?.role_code !== 'STATE_ADMIN') return null;
  const st = String(req.user?.assigned_state || '').trim();
  return st || null;
}

function getAdminCityScope(req) {
  if (req.user?.role_code === 'SUPER_ADMIN' || req.user?.role_code === 'STATE_ADMIN') return null;
  const city = String(req.user?.assigned_city || '').trim();
  return city || null;
}

function getAdminZoneScope(req) {
  if (req.user?.role_code !== 'AREA_MANAGER') return null;
  const zone = String(req.user?.assigned_zone || '').trim();
  return zone || null;
}

function textMatchesState(text, stateName) {
  const raw = String(text || '').trim().toLowerCase();
  const stateLower = String(stateName || '').trim().toLowerCase();
  if (!stateLower) return true;
  if (!raw) return false;
  if (raw.includes(stateLower)) return true;
  const cities = getStateCities(stateLower);
  return cities.some((ct) => raw.includes(ct.toLowerCase()));
}

function textMatchesCity(text, cityName) {
  const raw = String(text || '').trim().toLowerCase();
  const cityLower = String(cityName || '').trim().toLowerCase();
  if (!cityLower) return true;
  if (!raw) return false;
  if (raw === cityLower) return true;
  return raw.includes(cityLower);
}

function buildScopeCityFilter(req) {
  const stateScope = getAdminStateScope(req);
  if (stateScope) {
    const cities = getStateCities(stateScope);
    if (cities.length > 0) {
      return { city: { $in: cities.map((c) => buildExactCityRegex(c)) } };
    }
    return { city: new RegExp(escapeRegex(stateScope), 'i') };
  }
  const cityScope = getAdminCityScope(req);
  return cityScope ? { city: buildExactCityRegex(cityScope) } : {};
}

function buildZoneTokens(zoneStr) {
  return String(zoneStr || '')
    .split(/[,&/|]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function matchesZoneValue(value, zoneScope) {
  if (!zoneScope) return true;
  const target = String(value || '').toLowerCase();
  if (!target) return false;
  return buildZoneTokens(zoneScope).some((tok) => target.includes(tok) || tok.includes(target));
}

function assertRecordInAdminScope(req, targetCityText, entityLabel = 'record', targetZoneText = undefined) {
  const stateScope = getAdminStateScope(req);
  if (stateScope) {
    if (!textMatchesState(targetCityText, stateScope)) {
      throw new AppError(403, `State Admin access is restricted to ${stateScope} (${entityLabel} belongs to ${targetCityText || 'another state'})`);
    }
    return;
  }
  const cityScope = getAdminCityScope(req);
  if (cityScope && !textMatchesCity(targetCityText, cityScope)) {
    throw new AppError(403, `City Admin access is restricted to ${cityScope} (${entityLabel} belongs to ${targetCityText || 'another city'})`);
  }
  const zoneScope = getAdminZoneScope(req);
  if (zoneScope && targetZoneText !== undefined && !matchesZoneValue(targetZoneText, zoneScope)) {
    throw new AppError(403, `Area Manager access is restricted to ${zoneScope} (${entityLabel} belongs to ${targetZoneText || 'another area'})`);
  }
}

module.exports = {
  STATE_TO_CITIES,
  escapeRegex,
  buildExactCityRegex,
  getStateCities,
  getAdminStateScope,
  getAdminCityScope,
  getAdminZoneScope,
  textMatchesState,
  textMatchesCity,
  matchesZoneValue,
  buildScopeCityFilter,
  assertRecordInAdminScope
};
