/** 胖墩儿位置状态条：浏览器 GPS + 后端高德逆地理编码 + 手动兜底。 */
const LocationBar = {
  coords: null,
  address: null,
  ready: false,
  lastError: '',

  CACHE_KEY: 'pangduner_location',
  CACHE_TTL: 24 * 60 * 60 * 1000,

  async init(forceRefresh = false) {
    const bar = document.getElementById('locationBar');
    if (!bar) return;

    if (!forceRefresh) {
      const cached = this._readCache();
      if (cached) {
        this.coords = { lng: cached.lng, lat: cached.lat };
        await this._reverseGeocode();
        return;
      }
    }

    if (!window.isSecureContext) {
      this._showUnknown('浏览器未允许定位，请手动设置');
      this.lastError = 'insecure-context';
      return;
    }
    if (!navigator.geolocation) {
      this._showUnknown('这个浏览器不支持定位，请手动设置');
      this.lastError = 'no-geolocation';
      return;
    }

    this._showLoading('正在获取位置…');
    try {
      const pos = await this._getPosition();
      this.coords = {
        lng: pos.coords.longitude.toFixed(6),
        lat: pos.coords.latitude.toFixed(6),
      };
      this._writeCache(this.coords.lng, this.coords.lat);
      await this._reverseGeocode();
    } catch (e) {
      this.lastError = e.message;
      if (e.message === 'permission-denied') {
        this._showUnknown('定位权限未打开，请手动设置');
      } else if (e.message === 'position-unavailable') {
        this._showUnknown('暂时收不到定位信号，请重试或手动设置');
      } else if (e.message === 'timeout') {
        this._showUnknown('定位等太久了，请重试或手动设置');
      } else {
        this._showUnknown('定位没有成功，请重试或手动设置');
      }
    }
  },

  async _reverseGeocode() {
    if (!this.coords) return;
    this._showLoading('正在确认地名…');

    try {
      const res = await fetch(Chat.apiBase + '/api/location/reverse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(Chat.sessionToken ? { 'Authorization': 'Bearer ' + Chat.sessionToken } : {}),
        },
        body: JSON.stringify({ lng: this.coords.lng, lat: this.coords.lat }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.detail || '地图服务暂时不可用');
      }
      const data = await res.json();
      if (data.error) throw new Error(data.error);

      const city = Array.isArray(data.city) ? data.city.join('') : (data.city || '');
      const district = Array.isArray(data.district) ? data.district.join('') : (data.district || '');
      const address = data.address || '';
      if (!city && !district && !address) throw new Error('高德没有返回地名');

      this.address = { ...data, city, district };
      this.ready = true;
      this.lastError = '';
      this._showLocated(city + district || address || '已经定位');
    } catch (e) {
      console.warn('[胖墩儿] 逆地理编码失败:', e.message);
      this.lastError = 'reverse-geocode-failed';
      this._showUnknown('已获取坐标，但地图没查到地名');
    }
  },

  _showLoading(message) {
    const bar = document.getElementById('locationBar');
    if (!bar) return;
    bar.className = 'location-bar loading';
    document.getElementById('locationText').textContent = message;
    document.getElementById('locationSetBtn').classList.add('hidden');
  },

  _showLocated(message) {
    const bar = document.getElementById('locationBar');
    bar.className = 'location-bar';
    document.getElementById('locationText').textContent = message;
    document.getElementById('locationSetBtn').classList.add('hidden');
  },

  _showUnknown(message) {
    const bar = document.getElementById('locationBar');
    bar.className = 'location-bar unknown';
    document.getElementById('locationText').textContent = message;
    document.getElementById('locationSetBtn').classList.remove('hidden');
  },

  manualSet() {
    const modal = document.getElementById('locationModal');
    if (!modal) return;
    modal.classList.remove('hidden');
    const cityInput = document.getElementById('manualCity');
    if (this.address?.city) cityInput.value = this.address.city;
    document.body.style.overflow = 'hidden';
    setTimeout(() => cityInput.focus(), 0);
  },

  closeManualSet() {
    const modal = document.getElementById('locationModal');
    if (modal) modal.classList.add('hidden');
    document.body.style.overflow = '';
  },

  saveManualSet() {
    const cityInput = document.getElementById('manualCity');
    const districtInput = document.getElementById('manualDistrict');
    const city = cityInput.value.trim();
    const district = districtInput.value.trim();
    if (!city) {
      cityInput.focus();
      cityInput.setAttribute('aria-invalid', 'true');
      return;
    }
    cityInput.removeAttribute('aria-invalid');
    this.address = { city, district };
    this.ready = true;
    this._showLocated(city + district);
    this.closeManualSet();
  },

  async retry() {
    this.closeManualSet();
    this.ready = false;
    this.coords = null;
    try { localStorage.removeItem(this.CACHE_KEY); } catch (e) {}
    await this.init(true);
  },

  _getPosition() {
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, (err) => {
        if (err.code === err.PERMISSION_DENIED) reject(new Error('permission-denied'));
        else if (err.code === err.POSITION_UNAVAILABLE) reject(new Error('position-unavailable'));
        else if (err.code === err.TIMEOUT) reject(new Error('timeout'));
        else reject(new Error('location-failed'));
      }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
    });
  },

  _readCache() {
    try {
      const raw = localStorage.getItem(this.CACHE_KEY);
      if (!raw) return null;
      const data = JSON.parse(raw);
      if (!data.lng || !data.lat || Date.now() - data.ts > this.CACHE_TTL) {
        localStorage.removeItem(this.CACHE_KEY);
        return null;
      }
      return data;
    } catch (e) { return null; }
  },

  _writeCache(lng, lat) {
    try { localStorage.setItem(this.CACHE_KEY, JSON.stringify({ lng, lat, ts: Date.now() })); } catch (e) {}
  },
};

document.addEventListener('DOMContentLoaded', () => {
  const timer = setInterval(() => {
    if (typeof Chat !== 'undefined' && Chat.apiBase !== undefined) {
      clearInterval(timer);
      LocationBar.init();
    }
  }, 100);
  setTimeout(() => clearInterval(timer), 5000);
});
